# Security

## Trust boundary

Ordinary conversation calls run the selected LLM backend (`claude -p` or `opencode run`)
**tool-less**: no shell, network, or filesystem tools, and no credentials in the prompt. Two
explicit opt-ins widen that default: attachment turns may receive `Read` scoped to one thread's
download directory, and an admin-bound workspace may receive only its operator-approved tools,
MCP servers, and project skills. Each turn returns JSON (`reply` + a list of `ops`); the daemon
validates those operations before enacting them.

Prompt injection is bounded, not harmless. Outside a workspace it may produce a bad reply or
accepted chat-level state changes such as capped memory, routines, tasks, and stakeholder
questions; identity, membership, model, and size limits are enforced by the daemon. Inside a
workspace it can exercise the tools that the operator deliberately granted to every participant
in that channel. A `Bash` grant is arbitrary shell execution as the daemon's operating-system
account: it is not confined to the bound root and can read or modify files and credentials
accessible to that account. The daemon will not accept an op that expands the configured grant,
rewrites `admin.json`, or makes an admin-gated change without a fresh Mattermost `system_admin`
check. Those op checks do not sandbox a granted shell, which may directly alter any writable
configuration or data file the daemon account can reach.

Admin controls are a separate, more-trusted layer by design: channel/team allowlisting and
system-prompt instructions (`admin.json`) are **config/CLI-only** and are never LLM-settable —
there is no chat op that can touch them, and no code path lets channel content reach that store.
This is a deliberate security property of the design, not an oversight. See the "trust boundary"
section of [docs/DESIGN.md](docs/DESIGN.md) for the full write-up.

## Workspaces and skills

A channel can be opted into **real coding-backend capabilities** (a workspace grant), gated by a live
Mattermost `system_admin` check and a hard, env-only operator ceiling
(`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/`WORKSPACE_ALLOWED_SKILLS`/MCP catalog). Skills add two
gates on top: the `Skill` tool must be granted for a channel to invoke any skill at all, and a
per-channel skill allowlist (bounded by `WORKSPACE_ALLOWED_SKILLS`) restricts *which* skills —
enforced via Claude Code's `skillOverrides` on the claude backend and via an agent-level
`permission.skill` rule map (`{"*": "deny", <granted>: "allow"}`) on the opencode backend. Boundary
facts, verified live and worth knowing:

- **Host bundled skills are disabled on every workspace call** (`disableBundledSkills: true`).
  Before this, `--setting-sources project` did *not* exclude the daemon host's bundled skills
  (`/code-review`, `/debug`, …) — once `Skill` was granted they were invocable. If your daemon host
  carries additional non-bundled plugin skills you don't want exposed, run it under a HOME without
  them.
- **On claude, the skill allowlist is a denylist under the hood** (catalog − allowlist → "off"), so
  it is only as complete as the on-disk skill enumeration. It over-includes deliberately (symlinks,
  nested skills, namespaced commands). For hard, enumeration-independent isolation on an untrusted
  or unusually-laid-out repo, bind the channel to a **worktree that physically carries only the
  granted skills** (`scripts/skill-worktree.sh`) rather than relying on the allowlist. See the
  "Per-channel skills" section of [docs/DESIGN.md](docs/DESIGN.md).
- **On opencode, the allowlist is fail-closed by construction** (default-deny wildcard — anything
  not explicitly allowed is hidden and rejected, including skills found via alternate discovery
  dirs, planted mid-session, or built into opencode), but the rule map must sit at AGENT level and
  the `"*": "deny"` key must come first (top-level placement silently does not enforce — verified
  live). `Skill` without an explicit per-channel allowlist declines on opencode.

Backend subprocesses do not inherit `BOT_TOKEN` or variables that the daemon loaded from `.env`.
Variables already exported in the daemon's parent environment remain available because the CLI
needs values such as `HOME` and `PATH`. This scrub prevents direct exposure through the inherited
environment only; it is **not filesystem isolation** and does not make an on-disk `.env` secret
from a granted shell. A Bash-enabled turn can read `.env`, SSH keys, provider auth files, cloud
credentials, and any other file readable by the daemon's OS account, then include that data in a
command, model context, or reply.

Run the daemon under a dedicated service account with an intentionally minimal environment,
filesystem permissions, and credentials. Do not grant `Bash` in channels whose participants
should not have that account's effective file and shell access.

## Reporting a vulnerability

This is a personal project with no dedicated security email. To report an issue:

- **Sensitive reports** (e.g. something that could be exploited before a fix ships): please use
  [GitHub's private vulnerability reporting](https://github.com/eldarshmatkov/stakeholders-tag/security/advisories/new)
  for this repository, so it can be discussed and fixed privately before disclosure. Private
  vulnerability reporting is enabled for this repository.
- **Non-sensitive reports**: open a regular [GitHub issue](https://github.com/eldarshmatkov/stakeholders-tag/issues).

## Local dev-stack credentials

`docker-compose.yml` and `scripts/provision.sh` contain **hardcoded demo credentials** (database
password, Mattermost admin/user passwords, etc.). These exist purely to make the local Docker dev
stack (`scripts/mattermost-up.sh`) reproducible out of the box.

**These credentials are for local development only.** Do not expose the dev stack's ports beyond
`localhost`, and do not reuse any of these passwords elsewhere. Anyone who can reach the compose
stack's ports (`8065`, `5432`, etc.) has full access to that instance.
