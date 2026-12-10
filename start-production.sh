#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ ! -d "$PROJECT_DIR/frontend/node_modules" ]]; then
  echo "Dependencies are missing. Run ./setup-ubuntu.sh first." >&2
  exit 1
fi
"$PROJECT_DIR/build-frontend.sh"
source "$PROJECT_DIR/backend/.venv/bin/activate"
cd "$PROJECT_DIR/backend"
exec python app.py
