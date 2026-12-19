#!/bin/bash
# One-click macOS (Apple Silicon M1/M2/M3/M4 & Intel) launcher for GoTelem Studio
cd "$(dirname "$0")"
echo "Starting GoTelem Studio on http://localhost:8765 ..."
python3 start_gotelem.py "$@"
