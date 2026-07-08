#!/usr/bin/env bash
# Run the bot daemon from anywhere (equivalent to `npm start` in the repo root).
set -euo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec npm start
