#!/usr/bin/env bash
# Idempotent provisioning for the stakeholders-tag Mattermost dev stack.
# Everything runs through `docker exec <container> mmctl --local ...`.
# Safe to re-run: existing users/team/bot are detected and skipped; a fresh
# bot access token is generated on every run and synced into the repo .env
# (mmctl can list tokens but never reveals their values, so reuse is
# impossible — regeneration is the only option).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
CONTAINER="stakeholders-tag-mattermost"
ENV_FILE="$REPO_ROOT/.env"

MM_URL="http://localhost:8065"
TEAM_NAME="main"
TEAM_DISPLAY="Main"
BOT_USERNAME="claude"
BOT_DISPLAY="Claude"
BOT_DESCRIPTION="Stakeholders Tag — AI teammate for Mattermost"
TOKEN_DESCRIPTION="bot-token"

ADMIN_EMAIL="admin@example.local"; ADMIN_USER="sysadmin"; ADMIN_PASS='Admin123456!'
ELDAR_EMAIL="eldar@example.local"; ELDAR_USER="eldar";    ELDAR_PASS='Eldar123456!'
MARTA_EMAIL="marta@example.local"; MARTA_USER="marta";    MARTA_PASS='Marta123456!'
SOFIA_EMAIL="sofia@example.local"; SOFIA_USER="sofia";    SOFIA_PASS='Sofia123456!'

mm() { docker exec "$CONTAINER" mmctl --local "$@"; }

# upsert_env KEY VALUE — create or replace KEY=VALUE in $ENV_FILE.
# Metachar-safe: the value travels via the environment into awk's ENVIRON
# (never interpolated into the awk program), so sed/regex metacharacters in
# tokens can't break the file.
upsert_env() {
  local key="$1" value="$2" tmp
  touch "$ENV_FILE"
  tmp="$(mktemp)"
  K="$key" V="$value" awk '
    BEGIN { k = ENVIRON["K"]; v = ENVIRON["V"]; done = 0 }
    substr($0, 1, length(k) + 1) == k "=" { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' "$ENV_FILE" > "$tmp"
  mv "$tmp" "$ENV_FILE"
}

# `mmctl user search` exits 1 when the user (email or username) is missing.
user_exists() { mm user search "$1" >/dev/null 2>&1; }

ensure_user() {
  local email="$1" username="$2" password="$3"; shift 3
  if user_exists "$email"; then
    echo "  - user '$username' already exists"
  else
    mm user create --email "$email" --username "$username" \
      --password "$password" --email-verified "$@" >/dev/null
    echo "  - user '$username' created"
  fi
}

echo "==> Provisioning Mattermost via mmctl --local (container: $CONTAINER)"

echo "==> Users"
ensure_user "$ADMIN_EMAIL" "$ADMIN_USER" "$ADMIN_PASS" --system-admin
ensure_user "$ELDAR_EMAIL" "$ELDAR_USER" "$ELDAR_PASS"
ensure_user "$MARTA_EMAIL" "$MARTA_USER" "$MARTA_PASS"
ensure_user "$SOFIA_EMAIL" "$SOFIA_USER" "$SOFIA_PASS"

echo "==> Team '$TEAM_NAME'"
# NB: `mmctl team search` exits 0 even on a miss and prints
# "Unable to find team" — to *stderr* — so grep the combined output.
if mm team search "$TEAM_NAME" 2>&1 | grep -qi 'unable to find'; then
  mm team create --name "$TEAM_NAME" --display-name "$TEAM_DISPLAY" >/dev/null
  echo "  - team created"
else
  echo "  - team already exists"
fi
# Open invite: `team modify --public` sets AllowOpenInvite; idempotent.
mm team modify "$TEAM_NAME" --public >/dev/null 2>&1 || true

echo "==> Bot '$BOT_USERNAME'"
if user_exists "$BOT_USERNAME"; then
  echo "  - bot already exists"
else
  # QUIRK (mmctl 11.x): `bot create` refuses to run in local mode ("This
  # command cannot be run in local mode") because a bot needs an owning
  # user. Work around it with a one-off authenticated mmctl session as
  # sysadmin inside the container; everything else stays --local.
  docker exec "$CONTAINER" mmctl auth login "$MM_URL" \
    --name local --username "$ADMIN_USER" --password "$ADMIN_PASS" >/dev/null
  docker exec "$CONTAINER" mmctl bot create "$BOT_USERNAME" \
    --display-name "$BOT_DISPLAY" --description "$BOT_DESCRIPTION" >/dev/null
  echo "  - bot created (owner: $ADMIN_USER, via authenticated mmctl)"
fi

echo "==> Team membership"
# Adding an existing member only prints a per-user notice; tolerate it.
mm team users add "$TEAM_NAME" \
  "$ADMIN_USER" "$ELDAR_USER" "$MARTA_USER" "$SOFIA_USER" "$BOT_USERNAME" 2>&1 \
  | sed 's/^/  /' || true

echo "==> Bot access token"
TOKEN_JSON="$(mm --json token generate "$BOT_USERNAME" "$TOKEN_DESCRIPTION")"
BOT_TOKEN="$(printf '%s\n' "$TOKEN_JSON" \
  | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
if [[ -z "$BOT_TOKEN" ]]; then
  echo "ERROR: could not parse token from mmctl output:" >&2
  printf '%s\n' "$TOKEN_JSON" >&2
  exit 1
fi
echo "  - generated fresh token ($TOKEN_DESCRIPTION)"

# Never clobber a non-dev .env. If MATTERMOST_URL already points somewhere other than the local
# dev stack, the operator almost certainly did not mean to run this demo provisioner against it —
# abort loudly rather than silently overwriting their BOT_TOKEN/MATTERMOST_URL with local dev
# values (mmctl cannot re-reveal a clobbered token). "explicit errors, never silence".
if [[ -f "$ENV_FILE" ]]; then
  EXISTING_URL="$(sed -n 's/^MATTERMOST_URL=//p' "$ENV_FILE" | tail -1)"
  if [[ -n "$EXISTING_URL" && "$EXISTING_URL" != "$MM_URL" ]]; then
    echo "ERROR: $ENV_FILE has MATTERMOST_URL=$EXISTING_URL, not the dev stack ($MM_URL)." >&2
    echo "       Refusing to overwrite BOT_TOKEN/MATTERMOST_URL on a non-dev .env." >&2
    echo "       Move that .env aside (or clear its MATTERMOST_URL) to provision the dev stack." >&2
    exit 1
  fi
fi

echo "==> Syncing $ENV_FILE"
# Always sync the connection facts; seed model/backend only when absent so a
# hand-tuned .env keeps its choices across re-provisions.
upsert_env BOT_TOKEN "$BOT_TOKEN"
upsert_env MATTERMOST_URL "$MM_URL"
grep -q '^CLAUDE_MODEL=' "$ENV_FILE" || upsert_env CLAUDE_MODEL claude-haiku-4-5-20251001
grep -q '^BACKEND=' "$ENV_FILE" || upsert_env BACKEND claude
echo "  - synced BOT_TOKEN + MATTERMOST_URL (CLAUDE_MODEL/BACKEND seeded only if absent)"

cat <<SUMMARY

============================================================
 Mattermost dev stack provisioned
============================================================
 URL:        $MM_URL
 Team:       $TEAM_NAME ("$TEAM_DISPLAY", open invite)

 System admin:  $ADMIN_USER / $ADMIN_PASS  ($ADMIN_EMAIL)
 Test user:     $ELDAR_USER / $ELDAR_PASS  ($ELDAR_EMAIL)
 Test user:     $MARTA_USER / $MARTA_PASS  ($MARTA_EMAIL)
 Test user:     $SOFIA_USER / $SOFIA_PASS  ($SOFIA_EMAIL)

 Bot:        @$BOT_USERNAME ("$BOT_DISPLAY")
 BOT_TOKEN:  $BOT_TOKEN
 (written to $ENV_FILE)
============================================================
SUMMARY
