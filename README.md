# VM Control Server

HTTP API for controlling Shopify dev processes on the VM via PM2.

## Setup

```bash
# Install PM2 globally
npm install -g pm2 pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 5

# Start this server
pm2 start server.js --name vm-control

# Save PM2 config
pm2 save
pm2 startup
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 4097 | Server port |
| `APP_DIR` | /app | Shopify app directory |
| `PM2_LOG_DIR` | ~/.pm2/logs | PM2 logs directory |

## API Endpoints

### Health

```
GET /health
```

### Shopify Dev Server

```
POST /shopify/start    # Start Shopify dev
POST /shopify/stop     # Stop Shopify dev
POST /shopify/restart  # Restart Shopify dev
GET  /shopify/status   # Get status
```

### Logs

```
GET /logs              # SSE stream (query: ?process=shopify-dev&lines=100)
GET /logs/recent       # Get recent logs as JSON
```

### Process Management

```
GET  /processes        # List all PM2 processes
POST /pm2              # Run PM2 command (whitelisted)
```

## SSE Log Format

```json
{
  "type": "log.line",
  "properties": {
    "timestamp": 1234567890,
    "level": "info|warn|error|debug",
    "message": "log line content",
    "source": "stdout|stderr"
  }
}
```
