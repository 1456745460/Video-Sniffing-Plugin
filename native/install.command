#!/bin/sh
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
exec python3 "$(dirname "$0")/install.py" "$@"
