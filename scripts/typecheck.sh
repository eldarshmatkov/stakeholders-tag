#!/usr/bin/env bash
# Run strict TypeScript checks without adding dependencies to the repository.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/stakeholders-tag-typecheck.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

printf '{"private":true}\n' > "$TMP/package.json"
yarn --cwd "$TMP" add --silent --non-interactive --ignore-scripts --no-lockfile typescript@5.8 @types/node@22
"$TMP/node_modules/.bin/tsc" --project "$ROOT/tsconfig.json" --noEmit --typeRoots "$TMP/node_modules/@types"
