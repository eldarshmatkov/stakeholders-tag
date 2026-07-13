# Backlog

Deferred work that is understood and intentionally not done yet — as opposed to the permanent
"out of scope" rows in `docs/DESIGN.md` (which are non-goals, not future work). Each item states
what's missing, why it was deferred, and the most promising path so a future implementer doesn't
re-derive the analysis.

---

## ~~Per-channel skills on the opencode backend (scenarios 51–56)~~ — RESOLVED 2026-07-13

**Shipped**, but NOT via the physical-prune path this entry originally sketched: opencode
(≤ the pinned 1.17.18) turned out to have a native per-skill gate — a `permission.skill` rule map.
`mapWorkspaceTools` now accepts `Skill` + a NON-EMPTY skills allowlist and emits the `skill` tool
plus an **agent-level** `{"*": "deny", <granted>: "allow"}` map; a denied skill is hidden from
`<available_skills>` and cleanly rejected on invocation. Because the wildcard deny is the default,
it's a fail-closed **allowlist** (no catalog enumeration, no superset caveat — the inverse of
claude's `skillOverrides` denylist). `Skill` WITHOUT an explicit allowlist, and granted names
containing `*`, still decline. Design + landmines (top-level placement silently doesn't enforce;
key order is rule order): `docs/DESIGN.md` "Per-channel skills"; live proof: `e2e/RESULTS.md`
run 2026-07-13 part 3 (scenarios 51–56 re-run on opencode + OpenAI).

One residual idea kept from the original entry: for hard, config-independent isolation on an
untrusted repo, binding the channel to a physically skill-pruned worktree
(`scripts/skill-worktree.sh`) still works on both backends.

**Possible future refinement:** support the omitted-allowlist ("all project skills") shape on
opencode by enumerating frontmatter `name`s from the worktree's skill dirs into explicit allows —
today that shape declines (fail-closed) because `{"*": "allow"}` would also expose opencode's
built-in skills.
