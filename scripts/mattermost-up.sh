#!/usr/bin/env bash
# Bring up the local Mattermost dev stack and provision users/team/bot.
# Safe to invoke from any working directory.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"

echo "==> docker compose up -d (project: stakeholders-tag)"
docker compose --project-directory "$REPO_ROOT" up -d

PING_URL="http://localhost:8065/api/v4/system/ping"
TIMEOUT_SEC=180

printf '==> Waiting for Mattermost at %s ' "$PING_URL"
deadline=$(( SECONDS + TIMEOUT_SEC ))
until curl -fsS "$PING_URL" >/dev/null 2>&1; do
  if (( SECONDS >= deadline )); then
    printf '\nERROR: Mattermost did not answer %s within %ss\n' "$PING_URL" "$TIMEOUT_SEC" >&2
    docker compose --project-directory "$REPO_ROOT" ps >&2 || true
    exit 1
  fi
  printf '.'
  sleep 2
done
printf ' up.\n'

"$SCRIPT_DIR/provision.sh"
