#!/bin/sh
set -e

case "${API_QUEUE_WORKER_ENABLED:-true}" in
    true|false) export API_QUEUE_WORKER_ENABLED="${API_QUEUE_WORKER_ENABLED:-true}" ;;
    *)
        echo 'Invalid API_QUEUE_WORKER_ENABLED: expected true or false' >&2
        exit 1
        ;;
esac

case "${API_STARTUP_MODE:-normal}" in
    normal)
        # Pin the default so Bun's .env loading cannot change the validated mode.
        export API_STARTUP_MODE=normal
        echo "🗄️  Running database migrations..."
        bun /app/apps/api/src/migrate.ts
        ;;
    health-only)
        export API_STARTUP_MODE=health-only
        ;;
    *)
        echo 'Invalid API_STARTUP_MODE: expected normal or health-only' >&2
        exit 1
        ;;
esac

echo "🚀  Starting API server..."
exec bun /app/apps/api/src/index.ts
