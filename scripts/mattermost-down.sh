#!/usr/bin/env bash
# Stop the local Mattermost dev stack. Pass --wipe to also delete the named
# volumes (database + Mattermost data) for a fully fresh next start.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

if [[ "${1:-}" == "--wipe" ]]; then
  echo "==> docker compose down --volumes (wiping data)"
  docker compose --project-directory "$REPO_ROOT" down --volumes
else
  echo "==> docker compose down (data preserved; use --wipe to reset)"
  docker compose --project-directory "$REPO_ROOT" down
fi
