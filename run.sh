#!/usr/bin/env sh
# Linux / macOS launcher. Equivalent to: python3 server.py
cd "$(dirname "$0")" || exit 1
exec python3 server.py "$@"
