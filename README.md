# ACE-Step Studio C++

ACE-Step Studio C++ is a fork of ACE-Step Studio being migrated from the
Python/safetensors ACE-Step 1.5 backend to
[`acestep-cpp-api`](https://github.com/Therosin/acestep-cpp-api) and the
official `acestep.cpp` GGUF runtime.

The React application and its Express server remain responsible for Studio
features such as generation controls, the local song library, playlists,
reference tracks, playback, and editing. The compatibility API owns the
ACE-Step 1.5 HTTP/Gradio contract and delegates inference to `ace-lm` and
`ace-synth`.

```text
Browser -> Studio Express server -> acestep-cpp-api -> ace-lm / ace-synth
```

Training, LoRA management, Python pipeline lifecycle, safetensor downloads,
and the former Tools section are outside this fork's supported scope.

## Requirements

- Node.js 18 or newer
- An `acestep-api` binary built from `acestep-cpp-api`
- The official `acestep.cpp` runtime and compatible GGUF models

Deploy `acestep-api` beside the runtime's `ace-lm` and `ace-synth` binaries.
Configure that API's model directory and other runtime settings as described
in the API repository.

Studio expects the compatibility API at `http://localhost:8001` by default.
Set `ACESTEP_API_URL` in `server/.env` to use another address.

## Setup

Windows:

```bat
setup.bat
```

Linux or macOS:

```bash
./setup.sh
```

The scripts install the frontend and Express server dependencies and create
`server/.env` from `server/.env.example` when needed. They do not install
Python, download models, or install the C++ runtime.

## Start

If the compatibility API is already running:

```bat
start.bat
```

```bash
./start.sh
```

To let the combined launcher start the deployed API too:

```bat
set ACESTEP_API_EXE=S:\path\to\acestep-cpp\acestep-api.exe
start-all.bat
```

```bash
ACESTEP_API_BIN=/path/to/acestep-cpp/acestep-api ./start-all.sh
```

The launchers wait for the API health endpoint before starting Studio:

- Compatibility API: `http://localhost:8001`
- Studio Express server: `http://localhost:3001`
- Studio frontend: `http://localhost:3000`

The combined launchers also accept an already-running API through
`ACESTEP_API_URL`.

## Development

Run the two Studio processes separately:

```bash
npm run dev
```

```bash
cd server
npm run dev
```

Validate both TypeScript applications:

```bash
npm run build
cd server
npm run build
```

The frontend build alone does not prove generation compatibility. Changes to
generation, model selection, uploads, or Gradio integration should also be
tested through the full Studio -> compatibility API -> C++ runtime path.

## Current migration boundary

Model inventory and process-wide DiT/LM defaults come from the compatibility
API. Studio keeps the upstream ACE-Step 1.5 named Gradio calls for generation
and helper operations, while unsupported Python-only controls must be removed
or rejected explicitly.

The two repositories are intentionally independent; this repository does not
vendor the compatibility API or the C++ runtime.
