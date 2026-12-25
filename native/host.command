#!/bin/sh
native_dir=$(dirname "$0")
exec "$native_dir/../.venv/bin/python" -I "$native_dir/host.py"
