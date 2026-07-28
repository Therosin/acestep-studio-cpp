#!/usr/bin/env bash
set -euo pipefail

if ! command -v node >/dev/null; then
  echo "Node.js 18 or newer is required." >&2
  exit 1
fi

npm install
(cd server && npm install)
mkdir -p server/data
if [[ ! -f server/.env ]]; then
  cp server/.env.example server/.env
fi

echo "Setup complete."
echo "Deploy the C++ compatibility API beside ace-lm and ace-synth, then run:"
echo "  ACESTEP_API_BIN=/path/to/acestep-cpp/acestep-api ./start-all.sh"
