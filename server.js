const http = require("http");
const { spawn, exec } = require("child_process");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 4097;
const APP_DIR = process.env.APP_DIR || "/app";
const PM2_LOG_DIR = process.env.PM2_LOG_DIR || `${process.env.HOME}/.pm2/logs`;

// Active SSE connections for cleanup
const sseConnections = new Set();

// Helper to run shell commands
function runCommand(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd: APP_DIR }, (err, stdout, stderr) => {
      if (err) reject({ error: err.message, stderr });
      else resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

// Helper to send JSON response
function json(res, data, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

// Helper to detect log level
function detectLevel(line) {
  const lower = line.toLowerCase();
  if (lower.includes("error") || lower.includes("fail") || lower.includes("exception")) return "error";
  if (lower.includes("warn")) return "warn";
  if (lower.includes("debug") || lower.includes("verbose")) return "debug";
  return "info";
}

// Route handlers
const routes = {
  // Health check
  "GET /health": async (req, res) => {
    json(res, { status: "ok", timestamp: Date.now() });
  },

  // List PM2 processes
  "GET /processes": async (req, res) => {
    try {
      const result = await runCommand("pm2 jlist");
      const processes = JSON.parse(result.stdout || "[]");
      json(res, {
        processes: processes.map((p) => ({
          name: p.name,
          pid: p.pid,
          status: p.pm2_env?.status,
          memory: p.monit?.memory,
          cpu: p.monit?.cpu,
          uptime: p.pm2_env?.pm_uptime,
          restarts: p.pm2_env?.restart_time,
        })),
      });
    } catch (err) {
      json(res, { error: "Failed to list processes", details: err.stderr || err.error }, 500);
    }
  },

  // Start Shopify dev server
  "POST /shopify/start": async (req, res) => {
    try {
      // Check if already running
      const list = await runCommand("pm2 jlist");
      const processes = JSON.parse(list.stdout || "[]");
      const existing = processes.find((p) => p.name === "shopify-dev");

      if (existing && existing.pm2_env?.status === "online") {
        return json(res, { status: "already_running", pid: existing.pid });
      }

      // Start or restart
      if (existing) {
        await runCommand("pm2 restart shopify-dev");
      } else {
        await runCommand(`pm2 start "npx shopify app dev" --name shopify-dev --cwd ${APP_DIR}`);
      }

      json(res, { status: "started" });
    } catch (err) {
      json(res, { error: "Failed to start Shopify dev", details: err.stderr || err.error }, 500);
    }
  },

  // Stop Shopify dev server
  "POST /shopify/stop": async (req, res) => {
    try {
      await runCommand("pm2 stop shopify-dev");
      json(res, { status: "stopped" });
    } catch (err) {
      json(res, { error: "Failed to stop Shopify dev", details: err.stderr || err.error }, 500);
    }
  },

  // Restart Shopify dev server
  "POST /shopify/restart": async (req, res) => {
    try {
      await runCommand("pm2 restart shopify-dev");
      json(res, { status: "restarted" });
    } catch (err) {
      json(res, { error: "Failed to restart Shopify dev", details: err.stderr || err.error }, 500);
    }
  },

  // Get Shopify dev status
  "GET /shopify/status": async (req, res) => {
    try {
      const result = await runCommand("pm2 jlist");
      const processes = JSON.parse(result.stdout || "[]");
      const shopify = processes.find((p) => p.name === "shopify-dev");

      if (!shopify) {
        return json(res, { status: "not_found" });
      }

      json(res, {
        status: shopify.pm2_env?.status,
        pid: shopify.pid,
        memory: shopify.monit?.memory,
        cpu: shopify.monit?.cpu,
        uptime: shopify.pm2_env?.pm_uptime,
        restarts: shopify.pm2_env?.restart_time,
      });
    } catch (err) {
      json(res, { error: "Failed to get status", details: err.stderr || err.error }, 500);
    }
  },

  // Stream logs via SSE
  "GET /logs": async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const process = url.searchParams.get("process") || "shopify-dev";
    const lines = parseInt(url.searchParams.get("lines") || "100", 10);

    const logFile = path.join(PM2_LOG_DIR, `${process}-out.log`);
    const errFile = path.join(PM2_LOG_DIR, `${process}-error.log`);

    // Check if log file exists
    if (!fs.existsSync(logFile)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Log file not found", path: logFile }));
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    sseConnections.add(res);

    // Helper to send SSE event
    const sendEvent = (line, source = "stdout") => {
      const event = {
        type: "log.line",
        properties: {
          timestamp: Date.now(),
          level: detectLevel(line),
          message: line,
          source,
        },
      };
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    // Tail stdout log
    const tailOut = spawn("tail", ["-f", "-n", String(lines), logFile]);
    tailOut.stdout.on("data", (data) => {
      data
        .toString()
        .split("\n")
        .filter(Boolean)
        .forEach((line) => sendEvent(line, "stdout"));
    });

    // Tail stderr log if exists
    let tailErr = null;
    if (fs.existsSync(errFile)) {
      tailErr = spawn("tail", ["-f", "-n", "0", errFile]);
      tailErr.stdout.on("data", (data) => {
        data
          .toString()
          .split("\n")
          .filter(Boolean)
          .forEach((line) => sendEvent(line, "stderr"));
      });
    }

    // Cleanup on disconnect
    req.on("close", () => {
      sseConnections.delete(res);
      tailOut.kill();
      if (tailErr) tailErr.kill();
    });
  },

  // Get recent logs (non-streaming)
  "GET /logs/recent": async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const process = url.searchParams.get("process") || "shopify-dev";
    const lines = url.searchParams.get("lines") || "100";

    try {
      const result = await runCommand(`pm2 logs ${process} --lines ${lines} --nostream --raw 2>&1 || true`);
      const logLines = (result.stdout || "")
        .split("\n")
        .filter(Boolean)
        .map((line) => ({
          timestamp: Date.now(),
          level: detectLevel(line),
          message: line,
        }));
      json(res, { logs: logLines });
    } catch (err) {
      json(res, { error: "Failed to get logs", details: err.stderr || err.error }, 500);
    }
  },

  // Run arbitrary PM2 command (for flexibility)
  "POST /pm2": async (req, res, body) => {
    const { command } = body || {};
    if (!command) {
      return json(res, { error: "command required" }, 400);
    }

    // Whitelist safe commands
    const allowed = ["list", "jlist", "status", "logs", "flush", "save"];
    const cmd = command.split(" ")[0];
    if (!allowed.includes(cmd)) {
      return json(res, { error: `Command not allowed: ${cmd}` }, 403);
    }

    try {
      const result = await runCommand(`pm2 ${command}`);
      json(res, result);
    } catch (err) {
      json(res, { error: "Command failed", details: err.stderr || err.error }, 500);
    }
  },
};

// Parse JSON body
async function parseBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// Main server
const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const routeKey = `${req.method} ${url.pathname}`;
  const handler = routes[routeKey];

  if (!handler) {
    return json(res, { error: "Not found", path: url.pathname }, 404);
  }

  try {
    const body = req.method === "POST" ? await parseBody(req) : null;
    await handler(req, res, body);
  } catch (err) {
    console.error(`[${routeKey}] Error:`, err);
    json(res, { error: "Internal error" }, 500);
  }
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("Shutting down...");
  sseConnections.forEach((res) => res.end());
  server.close(() => process.exit(0));
});

server.listen(PORT, () => {
  console.log(`VM Control Server running on :${PORT}`);
  console.log(`App directory: ${APP_DIR}`);
  console.log(`PM2 log directory: ${PM2_LOG_DIR}`);
});
