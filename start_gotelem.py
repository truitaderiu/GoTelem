"""One-click launcher for GoTelem Studio — starts the local server and opens your browser."""

from __future__ import annotations

import argparse
import threading
import time
import webbrowser
from pathlib import Path

from gotelem.server import run_server


def main() -> None:
    parser = argparse.ArgumentParser(description="GoTelem Studio — Open Source GoPro Telemetry Overlay")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="Port (default: 8765)")
    parser.add_argument("--no-browser", action="store_true", help="Do not auto-open the web browser")
    args = parser.parse_args()

    root_dir = Path(__file__).resolve().parent
    browser_host = "localhost" if args.host in ("127.0.0.1", "0.0.0.0") else args.host
    url = f"http://{browser_host}:{args.port}"

    if not args.no_browser:
        def _open():
            time.sleep(0.8)
            webbrowser.open(url)
        threading.Thread(target=_open, daemon=True).start()

    run_server(root_dir, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
