@echo off
title GoTelem Studio - Open Source GoPro Telemetry
cd /d "%~dp0"
echo Starting GoTelem Studio on http://127.0.0.1:8765 ...
python start_gotelem.py
pause
