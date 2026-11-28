#!/bin/bash
# One-click macOS (Apple Silicon M1/M2/M3/M4 & Intel) launcher for GoTelem Studio
cd "$(dirname "$0")"
python3 start_gotelem.py "$@"
