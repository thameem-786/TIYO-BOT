#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

for command_name in python3 node npm; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "$command_name is required. Install Python 3 and Node.js/npm first." >&2
    exit 1
  fi
done
if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit((major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major >= 23 ? 0 : 1)'; then
  echo "Node.js 20.19+ or 22.12+ is required by the Vite build. Current: $(node --version)" >&2
  exit 1
fi

# Native local speech recognition avoids Python/CTranslate2 wheel compatibility
# issues and keeps microphone recordings on this computer.
need_apt=0
for tool in git cmake ffmpeg curl espeak-ng aplay; do
  command -v "$tool" >/dev/null 2>&1 || need_apt=1
done
if ! command -v c++ >/dev/null 2>&1 || ! command -v make >/dev/null 2>&1; then need_apt=1; fi
if ! python3 -c 'import venv' >/dev/null 2>&1; then need_apt=1; fi
if [[ "$need_apt" -eq 1 ]]; then
  if ! command -v sudo >/dev/null 2>&1; then
    echo "Install build-essential, cmake, git and ffmpeg with apt, then rerun this script." >&2
    exit 1
  fi
  sudo apt-get update
  sudo apt-get install -y build-essential cmake git curl ffmpeg espeak-ng alsa-utils python3-venv python3-dev
fi

if ! command -v espeak-ng >/dev/null 2>&1 || ! command -v aplay >/dev/null 2>&1; then
  echo "Installing local speech output engine and audio test utility..."
  sudo apt-get update
  sudo apt-get install -y espeak-ng alsa-utils
fi

python3 -m venv "$PROJECT_DIR/backend/.venv"
source "$PROJECT_DIR/backend/.venv/bin/activate"
python -m pip install --upgrade pip
python -m pip install -r "$PROJECT_DIR/backend/requirements.txt"
cp -n "$PROJECT_DIR/backend/.env.example" "$PROJECT_DIR/backend/.env" || true

WHISPER_DIR="$PROJECT_DIR/backend/whisper.cpp"
if [[ ! -d "$WHISPER_DIR/.git" ]]; then
  echo "Cloning the official whisper.cpp local speech engine..."
  git clone --depth 1 https://github.com/ggml-org/whisper.cpp.git "$WHISPER_DIR"
fi
if [[ ! -x "$WHISPER_DIR/build/bin/whisper-cli" ]]; then
  echo "Building whisper.cpp (CPU mode)..."
  cmake -S "$WHISPER_DIR" -B "$WHISPER_DIR/build" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$WHISPER_DIR/build" --config Release -j2
fi
if [[ ! -f "$WHISPER_DIR/models/ggml-base.bin" ]]; then
  echo "Downloading multilingual Whisper base model (English + Tamil)..."
  bash "$WHISPER_DIR/models/download-ggml-model.sh" base
fi

echo "Installing frontend packages from frontend/package.json..."
cd "$PROJECT_DIR/frontend"
npm install
npm run download:camera-models

echo "Setup complete. TIYO voice recognition uses whisper.cpp locally; no cloud speech API is used."
