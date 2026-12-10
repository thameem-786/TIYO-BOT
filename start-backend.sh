#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$PROJECT_DIR/backend/.venv/bin/activate"
cd "$PROJECT_DIR/backend"
python app.py
