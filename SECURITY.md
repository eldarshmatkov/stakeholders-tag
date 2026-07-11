# Security

## Trust boundary

The LLM backend (`claude -p`, or the `opencode` fallback) is run **tool-less** — no shell, no
network, no filesystem access, no credentials in its prompt. Each turn it returns JSON (`reply` +
a list of `ops`); the daemon validates every op against a schema (model allowlist, cron syntax,
name lookups) and only then enacts it. The model can propose; it cannot act directly. Prompt
injection from channel content can at worst produce a bad reply or a rejected op.

Admin controls are a separate, more-trusted layer by design: channel/team allowlisting and
system-prompt instructions (`admin.json`) are **config/CLI-only** and are never LLM-settable —
there is no chat op that can touch them, and no code path lets channel content reach that store.
This is a deliberate security property of the design, not an oversight. See the "trust boundary"
section of [docs/DESIGN.md](docs/DESIGN.md) for the full write-up.

## Workspaces and skills

A channel can be opted into **real Claude Code capabilities** (a workspace grant), gated by a live
Mattermost `system_admin` check and a hard, env-only operator ceiling
(`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/`WORKSPACE_ALLOWED_SKILLS`/MCP catalog). Skills add two
gates on top: the `Skill` tool must be granted for a channel to invoke any skill at all, and a
per-channel skill allowlist (bounded by `WORKSPACE_ALLOWED_SKILLS`, enforced via Claude Code's
`skillOverrides`) restricts *which* skills. Two boundary facts, verified live and worth knowing:

- **Host bundled skills are disabled on every workspace call** (`disableBundledSkills: true`).
  Before this, `--setting-sources project` did *not* exclude the daemon host's bundled skills
  (`/code-review`, `/debug`, …) — once `Skill` was granted they were invocable. If your daemon host
  carries additional non-bundled plugin skills you don't want exposed, run it under a HOME without
  them.
- **The skill allowlist is a denylist under the hood** (catalog − allowlist → "off"), so it is only
  as complete as the on-disk skill enumeration. It over-includes deliberately (symlinks, nested
  skills, namespaced commands). For hard, enumeration-independent isolation on an untrusted or
  unusually-laid-out repo, bind the channel to a **worktree that physically carries only the granted
  skills** (`scripts/skill-worktree.sh`) rather than relying on the allowlist. See the "Per-channel
  skills" section of [docs/DESIGN.md](docs/DESIGN.md).

## Reporting a vulnerability

This is a personal project with no dedicated security email. To report an issue:

- **Sensitive reports** (e.g. something that could be exploited before a fix ships): please use
  [GitHub's private vulnerability reporting](https://github.com/eldarshmatkov/stakeholders-tag/security/advisories/new)
  for this repository, so it can be discussed and fixed privately before disclosure. (This requires
  the maintainer to have enabled "Private vulnerability reporting" in the repository's Security
  settings.)
- **Non-sensitive reports**: open a regular [GitHub issue](https://github.com/eldarshmatkov/stakeholders-tag/issues).

## Local dev-stack credentials

`docker-compose.yml` and `scripts/provision.sh` contain **hardcoded demo credentials** (database
password, Mattermost admin/user passwords, etc.). These exist purely to make the local Docker dev
stack (`scripts/mattermost-up.sh`) reproducible out of the box.

**These credentials are for local development only.** Do not expose the dev stack's ports beyond
`localhost`, and do not reuse any of these passwords elsewhere. Anyone who can reach the compose
stack's ports (`8065`, `5432`, etc.) has full access to that instance.
