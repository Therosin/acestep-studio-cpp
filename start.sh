#!/usr/bin/env bash
set -euo pipefail

ACESTEP_API_URL="${ACESTEP_API_URL:-http://localhost:8001}"
if ! curl --fail --silent --max-time 2 "$ACESTEP_API_URL/health" >/dev/null; then
  echo "The C++ compatibility API is not healthy at $ACESTEP_API_URL." >&2
  echo "Start it first or use ./start-all.sh with ACESTEP_API_BIN set." >&2
  exit 1
fi

(cd server && npm run dev) &
BACKEND_PID=$!
npm run dev &
FRONTEND_PID=$!
trap 'kill "$BACKEND_PID" "$FRONTEND_PID" 2>/dev/null || true' INT TERM EXIT
wait
