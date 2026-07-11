#!/usr/bin/env bash
# Create a skill-scoped git worktree of a repo for per-channel skill granularity.
#
# The Claude CLI has no per-skill-name gate (allow-by-name is ignored; deny-by-name hangs — both
# verified live). The robust way to give different channels different skill SETS from one repo is to
# bind each channel to a different ROOT that carries only the desired `.claude/skills/`. This script
# makes such a root: a git worktree on its own branch with the skills you DON'T want pruned away.
#
# Usage:
#   scripts/skill-worktree.sh <repo-dir> <worktree-dir> <branch> <keep-skill>[,<keep-skill>...]
# Example (analytics-only view of ~/code/app for the #metrics channel):
#   scripts/skill-worktree.sh ~/code/app ~/roots/app-analytics claude/skills-analytics analytics
#
# Then, as the operator:
#   WORKSPACE_ROOTS="app-analytics:$HOME/roots/app-analytics,app-dev:$HOME/roots/app-dev,..."
#   WORKSPACE_ALLOWED_TOOLS="Read,Write,Edit,Bash,Glob,Grep,Skill"   # include Skill to allow skills
# and in chat (system admin): bind the channel to that root, granting Skill for skill-enabled channels.
#
# NOTE: once the Skill tool is granted, the daemon HOST's plugin skills (~/.claude/plugins) also
# remain invocable — this worktree only scopes the REPO's own skills. Run the daemon under a HOME
# with no plugin skills you don't want exposed. See docs/DESIGN.md "Per-channel skills" + SECURITY.md.
set -euo pipefail

if [[ $# -lt 4 ]]; then
  sed -n '2,20p' "$0"; exit 1
fi

REPO="$1"; WORKTREE="$2"; BRANCH="$3"; KEEP_CSV="$4"
REPO="$(cd "$REPO" && pwd -P)"
# Canonicalize WORKTREE to an absolute PHYSICAL path before comparing it to `git worktree list
# --porcelain`, which prints absolute, symlink-resolved paths. Without this, a relative (or
# trailing-slash, or symlinked) invocation misses the reuse check: on a rerun `git worktree add`
# aborts under `set -e` ("already checked out"), and on the FIRST relative run git places the
# worktree relative to $REPO while SKILLS_DIR resolves relative to the caller's cwd — so pruning is
# silently skipped and ALL skills stay in what is meant to be a scoped root. The dir may not exist
# yet, so resolve its parent and re-append the basename.
WORKTREE="${WORKTREE%/}"
mkdir -p "$(dirname "$WORKTREE")"
WORKTREE="$(cd "$(dirname "$WORKTREE")" && pwd -P)/$(basename "$WORKTREE")"

if [[ ! -d "$REPO/.git" ]] && ! git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  echo "ERROR: $REPO is not a git repository" >&2; exit 1
fi

# Create (or reuse) the worktree on its own branch.
if git -C "$REPO" worktree list --porcelain | grep -qx "worktree $WORKTREE"; then
  echo "==> worktree already exists at $WORKTREE (reusing)"
else
  git -C "$REPO" worktree add -B "$BRANCH" "$WORKTREE" >/dev/null
  echo "==> created worktree $WORKTREE on branch $BRANCH"
fi

SKILLS_DIR="$WORKTREE/.claude/skills"
if [[ ! -d "$SKILLS_DIR" ]]; then
  echo "==> no .claude/skills/ in the repo — nothing to prune (channel will have no repo skills)"
  exit 0
fi

# Prune every skill not in the keep-list. Split KEEP_CSV on commas.
IFS=',' read -ra KEEP <<< "$KEEP_CSV"
kept=(); pruned=()
for d in "$SKILLS_DIR"/*/; do
  [[ -d "$d" ]] || continue
  name="$(basename "$d")"
  keep=0
  for k in "${KEEP[@]}"; do [[ "$name" == "${k// /}" ]] && keep=1; done
  if [[ $keep -eq 1 ]]; then kept+=("$name"); else rm -rf "$d"; pruned+=("$name"); fi
done

echo "==> kept skills:   ${kept[*]:-(none)}"
echo "==> pruned skills: ${pruned[*]:-(none)}"
echo "==> done. Bind a channel to a root pointing at: $WORKTREE"
