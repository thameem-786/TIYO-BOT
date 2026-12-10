#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$PROJECT_DIR/frontend"
if [[ ! -d node_modules ]]; then
  echo "Frontend packages are missing. Run ./setup-ubuntu.sh first." >&2
  exit 1
fi
npm run build
