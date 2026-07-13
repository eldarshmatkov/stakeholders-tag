# Backlog

Deferred work that is understood and intentionally not done yet — as opposed to the permanent
"out of scope" rows in `docs/DESIGN.md` (which are non-goals, not future work). Each item states
what's missing, why it was deferred, and the most promising path so a future implementer doesn't
re-derive the analysis.

---

## Per-channel skills on the opencode backend (scenarios 51–56)

**Status:** claude-only today; the opencode backend **declines** any workspace grant that includes
the `Skill` tool or a non-empty per-channel skills allowlist (`mapWorkspaceTools` in
`src/backend/opencode-workspace.ts`). Confirmed live: a channel bound with `Skill` in its tools
declines every opencode turn.

**What's missing.** The claude backend narrows *which* of a repo's skills a channel may invoke via
Claude Code's `skillOverrides` setting — the daemon computes the repo's full skill catalog
(`listWorkspaceSkills` in `src/workspace.ts`) and passes `skillOverrides: { <name>: "off" }` in
`--settings` for every catalog skill **not** in the channel's allowlist, plus
`disableBundledSkills: true` (see `buildClaudeArgv` / `computeSkillOverrides`). It's a hard
tool-layer gate — a disabled skill returns `<tool_use_error>Skill … is disabled …>` (verified live,
e2e scenarios 51–56). opencode has a skills concept (`opencode debug skill` lists them) but **no
verified per-call "disable these specific skills" knob** equivalent to `skillOverrides`. Silently
ignoring the allowlist would hand a channel *more* skills than the operator granted — a ceiling
escape — so the daemon fails closed and declines instead.

**Why deferred.** No blocker on the daemon side; the gap is entirely "opencode has no config-level
per-skill gate we can compute and pass." Investigating opencode's skill model (and getting it wrong)
is security-sensitive, and per-channel skills are a niche capability relative to the core workspace
feature, so it was scoped out of the first opencode-workspace cut.

**Most promising path.** opencode workspaces already run in a **stripped git worktree** of the bound
repo (`prepareWorktree`). Rather than a config knob, enforce skills by **physically pruning** the
non-granted skills out of that worktree before the call — keep only the allowlisted skills' files,
remove the rest — analogous to `scripts/skill-worktree.sh`, which already builds a skill-pruned
worktree for claude *hard* isolation. This composes cleanly with the existing worktree strip and
needs no opencode-specific config support. Open questions to resolve first:
  - How/where does opencode discover and load project skills (dir layout, precedence)? Confirm the
    physical-prune actually removes them from what opencode offers the model (verify with a forced
    invocation returning "unknown/disabled", the same bar as e2e scenario 54).
  - Does a pruned skill leave a dangling reference (a command that names it) that still resolves?
    Mirror `listWorkspaceSkills`'s superset/fail-open concern.
  - The `Skill`/skills decline in `mapWorkspaceTools` would relax to "prune + allow"; keep the
    fail-closed default for anything the prune can't verify.

Until then, per-channel skills remain a **`BACKEND=claude`-only** feature, and the opencode decline
(explicit, never a silent tool-less downgrade) is the correct interim behavior.
