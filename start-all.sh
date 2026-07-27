#!/usr/bin/env bash
set -euo pipefail

ACESTEP_API_URL="${ACESTEP_API_URL:-http://localhost:8001}"
ACESTEP_API_BIN="${ACESTEP_API_BIN:-../acestep-cpp-api/dist/acestep-api}"

if [[ ! -d node_modules || ! -d server/node_modules ]]; then
  echo "Dependencies are missing. Run ./setup.sh first." >&2
  exit 1
fi

mkdir -p logs
API_PID=""
if ! curl --fail --silent --max-time 2 "$ACESTEP_API_URL/health" >/dev/null; then
  if [[ ! -x "$ACESTEP_API_BIN" ]]; then
    echo "The C++ compatibility API is unavailable at $ACESTEP_API_URL." >&2
    echo "Set ACESTEP_API_BIN to the acestep-api binary deployed beside ace-lm and ace-synth." >&2
    exit 1
  fi
  (
    cd "$(dirname "$ACESTEP_API_BIN")"
    "./$(basename "$ACESTEP_API_BIN")"
  ) > logs/api.log 2>&1 &
  API_PID=$!
fi

for _ in $(seq 1 30); do
  if curl --fail --silent --max-time 2 "$ACESTEP_API_URL/health" >/dev/null; then
    break
  fi
  sleep 1
done
if ! curl --fail --silent --max-time 2 "$ACESTEP_API_URL/health" >/dev/null; then
  echo "The C++ compatibility API did not become healthy. See logs/api.log." >&2
  [[ -n "$API_PID" ]] && kill "$API_PID" 2>/dev/null || true
  exit 1
fi

(cd server && npm run dev) > logs/backend.log 2>&1 &
BACKEND_PID=$!
npm run dev > logs/frontend.log 2>&1 &
FRONTEND_PID=$!

[[ -n "$API_PID" ]] && echo "$API_PID" > logs/api.pid
echo "$BACKEND_PID" > logs/backend.pid
echo "$FRONTEND_PID" > logs/frontend.pid

echo "ACE-Step API: $ACESTEP_API_URL"
echo "Studio server: http://localhost:3001"
echo "Studio frontend: http://localhost:3000"
echo "Use ./stop-all.sh to stop processes started by this script."
