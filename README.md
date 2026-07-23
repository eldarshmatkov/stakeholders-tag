# Stakeholders Tag

**The AI teammate that turns Mattermost conversations into coordinated work.**

Mention `@claude` in a channel. It reads the thread and its attachments, remembers what the team
decided, notices related work elsewhere in the project, and brings the right stakeholder into the
conversation when a decision is not its decision to make. In an admin-approved workspace, it can
also open the repo, investigate, edit code, run tests, and commit the result.

Your Mattermost, bot runtime, permissions, and durable data stay under your control. Model calls
can use the Claude Code subscription you already have—no API key and no per-token bot bill—or a
ChatGPT subscription through the [opencode](https://opencode.ai) backend.

![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Node ≥ 22.18](https://img.shields.io/badge/node-%E2%89%A5%2022.18-brightgreen)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-success)
![No build step](https://img.shields.io/badge/build%20step-none-lightgrey)

*Independent open-source project—not affiliated with or endorsed by Anthropic or Mattermost.
See [Trademarks & affiliation](#trademarks--affiliation).*

## Work already lives in chat. Now it can move forward there.

Teams do not usually get stuck because nobody can generate another answer. They get stuck because
the answer is buried in an old thread, a decision belongs to someone who was never asked, or “done”
means different things to the person doing the work and the person accountable for it.

Stakeholders Tag is built for that gap. It combines an AI working session with the things a real
team needs around it:

- **Context that survives the thread**—channel memory, project tasks, decisions, screenshots,
  PDFs, and authorized cross-channel reads.
- **Ownership that stays human**—the bot knows each stakeholder's zone of responsibility and asks
  them instead of guessing on their behalf.
- **Work that can become real**—approved channels can give the selected coding backend explicit
  access to a repository, tools, and selected project skills (plus MCP servers on the claude
  backend).
- **Completion that means something**—the model cannot close somebody else's task. When code lands,
  the daemon asks the task owner to confirm it.

It follows the working model of Anthropic's
[Claude Tag](https://www.anthropic.com/news/introducing-claude-tag), adapted for Mattermost and
extended into stakeholder coordination and shared coding workspaces.

## See it in a real team

### Turn a launch thread into a decision path

```text
#payments-launch

  nina    @claude we're still aiming for Thursday. Read [launch-checklist.pdf],
          compare it with the open project work, and tell us what can block us.

  claude  The rollout task is ready, but two things can still block Thursday:
          • task #14 still depends on the production migration window
          • the checklist has no rollback threshold, which is owned by reliability

          I'm waiting on reliability before recommending a go/no-go.

          ⏳ Waiting on
          @sam (reliability): What error-rate threshold should trigger rollback?

  sam     Roll back above 2% payment errors for five consecutive minutes.

  claude  Recorded. With that threshold in place, Thursday is still viable;
          task #14 is the remaining blocker.
```

The PDF is read in the thread. Open tasks and earlier decisions come from the team-wide project
context. The question is routed using an admin-defined responsibility—not a role the model made up.
Only the actual role holder's reply counts as the answer.

### Hand a bug to the channel, not to a private coding session

```text
#checkout-backend       workspace: checkout-api · Read, Grep, Bash

  dana    @claude customers are occasionally charged twice after a timeout.
          Trace it, fix it, and add a regression test.

  claude  The retry path creates a new idempotency key after the first request
          times out. I kept the original key across retries, added coverage for
          the timeout case, and ran the payment tests. All 86 pass.

          I committed the fix on fix/retry-idempotency. Task #21 remains in
          progress until you confirm it.

  claude  New commits landed for task #21 (owner @dana).
          Reply `confirm-close` to close it, or `keep-open`.

  dana    confirm-close
  claude  ✅ Task #21 closed.
```

The whole team can see the request, investigation, and result. The workspace exists only because
an admin bound this channel to an operator-approved directory and tool set. The completion prompt
comes from the daemon after it sees new commits; the model cannot manufacture it or close the task.

### Make the small, repeated work disappear

```text
#platform

  alice   @claude remember for this channel: production deploys stop Fridays at 15:00 UTC
  claude  Saved to channel memory.

  bob     @claude every weekday at 09:15, ask for overnight incidents and today's risky changes
  claude  Routine created: "morning risk check" (15 9 * * 1-5).

  alice   @claude what did #security decide about service-account rotation?
  claude  #security agreed on 30-day rotation, with a 7-day overlap during rollout.
          That channel is visible because both you and I are members.
```

A mention starts one continuous thread session. After that, teammates can reply normally without
mentioning the bot again. DMs always answer. A “thinking…” reply appears immediately and is edited
in place when the work finishes; the footer always names the model that actually answered.

## What you can hand it

You do not need to learn commands. Ask for work in ordinary language:

```text
@claude summarize the decision in this thread and remember the final constraint
@claude compare this architecture PDF with what we decided last month
@claude what is blocking the mobile release across the project?
@claude ask design and security for the decisions we still need
@claude turn this request into a task after the API migration
@claude every Monday at 10, post the open risks and owners
@claude what did #ops say about the maintenance window?
@claude use the repo to reproduce this failure, fix it, run the tests, and commit it
@claude switch this thread to sonnet
@claude only respond when mentioned in this channel
```

The useful difference is that these requests are connected. A document can reveal a decision;
that decision can be routed to its owner; their answer becomes project context; the resulting work
can be tracked, implemented in a workspace, and closed only by the person who owns it.

## Why teams choose it

### It behaves like a teammate, not a stateless chat box

Each Mattermost thread maps to a resumable CLI session. Follow-ups send only what is new, while the
Mattermost thread remains the source of truth. If the CLI session is lost, the bot rebuilds it from
the thread automatically. Channel memory preserves durable facts and decisions without turning the
entire transcript into permanent memory.

### It respects the org chart where it matters

Admins assign team-scoped roles such as product, design, reliability, or backend, together with a
plain-language description of what each role owns. When work crosses one of those boundaries, the
bot pauses the dependent part and asks the right person. Questions, answers, overrides, tasks, and
dependencies are durable across every channel in the Mattermost team.

### It can work in a repo under an explicit operator grant

Workspaces are opt-in. An operator first declares the directories and capabilities that may ever
be granted; a real Mattermost system admin can then bind one channel to one of those roots. A
channel may be read-only, limited to one project skill, or allowed to run tests and make changes.
Tool grants are capability controls, not an OS sandbox: in particular, granting `Bash` permits
arbitrary shell commands as the daemon's operating-system account.

### It fails out loud

An unavailable model is never silently replaced. A skipped attachment is named. An unauthorized
cross-channel read or workspace change is declined. Backend errors are posted to the thread instead
of being turned into a canned answer or disappearing.

## Quick start

You need:

- Docker
- Node.js ≥ 22.18 (or ≥ 23.6)
- the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code), installed and signed in
  with an active subscription

Using the `opencode` backend instead? The Claude CLI and subscription are not needed: install the
[opencode CLI](https://opencode.ai), authenticate once with `opencode auth login --provider openai`,
and set `BACKEND=opencode` in `.env` — see [Backends](#backends).

Then:

```bash
# Configure the daemon. The provisioning script fills BOT_TOKEN in the next step.
cp .env.example .env

# Start a local Mattermost stack and provision a team, users, and the bot.
scripts/mattermost-up.sh

# Start Stakeholders Tag. There are no packages to install and no build step.
yarn start
```

Open [http://localhost:8065](http://localhost:8065), invite `@claude` to a channel, and mention it.

Already running Mattermost? Create a bot account, put its token in `.env`, and skip the Docker
provisioning step. If the Claude CLI is installed somewhere outside `PATH`, set `CLAUDE_BIN`.

> Re-running `scripts/mattermost-up.sh` regenerates `BOT_TOKEN` and rewrites `.env`. Restart the
> daemon afterward.

## Capabilities at a glance

| Need | What Stakeholders Tag does |
|---|---|
| Continue a conversation | One mention joins the thread; later replies resume the same CLI session without another mention |
| Work with real artifacts | Downloads thread attachments and delivers only that thread's size-capped files through the selected backend's attachment mechanism; images and PDFs are supported (opencode PDF support is model-dependent and verified on the default `openai/gpt-5.6-terra`) |
| Preserve decisions | Adds, lists, corrects, and removes curated channel memory through conversation |
| Coordinate across a project | Shares ordered tasks, dependencies, stakeholder questions, and recorded decisions across all channels in a Mattermost team |
| Reach the right owner | Routes questions using admin-defined stakeholder roles and zones of responsibility; identities are verified by the daemon |
| Automate recurring work | Turns natural-language schedules into channel routines and lets channel members list, disable, or remove them |
| Bring in another channel | Reads a channel only when both the requester and the bot are members; DMs cannot be pulled into channel context |
| Choose the right model | Supports per-thread and per-channel model selection against an operator allowlist, plus admin-bound named presets (start a message with `@grok-hard`) for one-message model/parameter switches; every reply reports the model used |
| Control attention | Supports channel quiet mode while keeping mentions and pending stakeholder answers responsive |
| Work in code | Runs the selected coding backend in a channel bound to one approved root with an explicit backend-supported tool, skill, and optional MCP grant |
| Keep completion accountable | Tracks project work and requires the task owner—not the model—to confirm terminal status |
| Recover cleanly | Reconnects with backoff, checks recently active threads for missed posts, and reports every failure explicitly |

The complete behavior map and implementation notes live in [docs/DESIGN.md](docs/DESIGN.md).

## Security is part of the product

By default, the model receives the conversation but no shell or credentials. When attachments are
enabled, it may also receive that thread's downloaded files through a backend-specific scoped
Read grant or message attachment. It returns a structured response containing a reply and proposed
operations. The daemon—not the model—validates and performs those operations against Mattermost
and its own durable state.

That boundary creates three distinct trust levels:

| Level | Examples | Who controls it |
|---|---|---|
| Conversation operations | Channel memory, routines, model choice, project tasks, stakeholder questions, authorized channel reads | The model proposes; the daemon validates limits, identities, membership, and current state before acting |
| Admin-gated grants | Stakeholder role assignments and per-channel workspaces | A verified Mattermost `system_admin`, still bounded by the operator's configured ceiling |
| Operator control plane | Where the bot may run and its standing global/channel instructions | CLI or file access only; there is no conversation operation that can rewrite it |

A prompt injection may still produce a bad model reply, but the daemon will not accept operations
that invent a stakeholder identity, expand the configured grant, or rewrite operator instructions.
A granted shell is a separate, stronger boundary and may directly alter files the daemon account
can access. See [SECURITY.md](SECURITY.md) and [docs/DESIGN.md](docs/DESIGN.md) for the full threat
model.

Backend processes are also started without `BOT_TOKEN` or variables the daemon loaded from `.env`;
variables already exported by the daemon's parent process remain available. This scrub prevents
direct inherited-environment exposure only—it is not filesystem isolation. A workspace granted
`Bash` can run arbitrary shell commands as the daemon's OS account and read any files or
credentials that account can access, including `.env` itself if file permissions and paths allow
it. Run the daemon under a dedicated account with a minimal environment and filesystem access.
See [Backends](#backends) for how the opencode backend authenticates.

## Workspaces

Safe, tool-less conversation is the default. To turn a channel into a coding workspace, the
operator defines the maximum possible grant in `.env`:

```dotenv
WORKSPACE_ROOTS=checkout:/srv/repos/checkout
WORKSPACE_ALLOWED_TOOLS=Read,Grep,Glob,Bash,Skill
WORKSPACE_ALLOWED_SKILLS=analytics,ship-feature
```

A Mattermost system admin can then bind a channel in conversation:

```text
@claude set this channel's workspace to checkout with Read, Grep, Bash,
and only the ship-feature skill
```

Or the operator can do it directly:

```bash
yarn admin set-channel-workspace <channelId> checkout Read,Grep,Bash,Skill "" ship-feature
```

Important guardrails:

- A workspace binding cannot name a root, tool, MCP server, or skill outside the operator ceiling.
- `Bash` is not confined to the bound root. It is arbitrary shell access as the daemon's OS
  account and can read files and credentials accessible to that account; the workspace root and
  environment scrub are not a filesystem sandbox.
- Admin identity is fetched fresh from Mattermost when the change is enacted; the model's claim
  about who asked is irrelevant.
- User-level Claude settings and personal skills are excluded, and bundled skills are disabled.
  Non-bundled host plugin skills are a documented caveat; use a dedicated HOME or the pruned
  worktree workflow when hard skill isolation is required.
- On the claude backend, attachments are readable in a workspace only when its existing grant
  already includes `Read` (opencode pushes files onto the message with `-f`, so its workspace
  channels always receive them).
- Narrowing the operator ceiling makes an incompatible channel revert to the safe, tool-less mode.
- New commits can trigger a task-closing proposal, but only the task owner can confirm it.

For strict physical skill isolation, `scripts/skill-worktree.sh` creates a pruned git worktree that
contains only the skills intended for that channel.

## Operating it

The operator CLI controls where the bot runs and what standing instructions it receives:

```bash
yarn admin show
yarn admin set-policy allowlist
yarn admin allow-channel <channelId>
yarn admin set-global-instructions "<text>"
yarn admin set-channel-instructions <channelId> "<text>"
yarn admin audit
yarn admin --help
```

Locked-out channels receive one explicit notice instead of silence; DMs are exempt. The
`CHANNEL_POLICY`, `ALLOWED_CHANNELS`, `ALLOWED_TEAMS`, and `GLOBAL_INSTRUCTIONS` environment
variables seed `admin.json` only on first run. After that, the CLI or a direct file edit is the
source of truth.

Durable state is stored under `DATA_DIR`:

- JSON for thread state, channel memory, routines, sessions, workspace grants, model presets, and admin config
- `stakeholders.db` for team roles, project tasks, questions, and decisions
- per-thread downloaded files under `attachments/`

The backend CLIs also store resumable session transcripts on the daemon host: `claude` under
`~/.claude/projects/`, `opencode` in its SQLite store under `~/.local/share/opencode/` (or
`OPENCODE_DATA_DIR`). On opencode this persistence is not optional: the CLI has no stateless
mode, so even with sessions disabled (`SESSIONS_ENABLED=false`) every call leaves a never-resumed
session in its store. Keep `DATA_DIR` and the daemon account's home directory on storage that
matches your retention requirements.

### Named model presets

Admins can bind short names to a model and/or call parameters; anyone can then invoke one for a
single message by starting it with `@<name>`:

```bash
yarn admin set-preset grok-hard xai/grok-4.5 variant=high grok with hard reasoning
yarn admin set-preset grok-ins xai/grok-4.5 variant=minimal grok, instant answers
yarn admin list-presets
yarn admin remove-preset grok-ins
```

The same binding works in chat through the `preset_set`/`preset_remove` ops, gated on the
requester being a real Mattermost system admin — verified live by the daemon, exactly like
workspace and role changes. A message starting with `@grok-hard …` runs that one turn on the
preset's model and parameters and reverts on the next message; the reply footer names the preset
(and any variant), so a switched turn is always observable. `@chat` is built in and always maps
to the configured default model. Call parameters — reasoning-effort `variant`/`reasoningEffort`
(`none`–`xhigh`, `max`), `textVerbosity`, `temperature`, `top_p` — are supported on the opencode
backend; on claude a preset can pin a model only. A preset whose model has left `ALLOWED_MODELS`
declines explicitly: the turn is never silently served by a different configuration. Presets live
in `DATA_DIR/presets.json`; CLI and chat edits apply live. One provider-layer nuance (verified
live): a `reasoningEffort` level the model doesn't support fails loudly, while a `variant` name
outside the model's variant catalog is silently ignored by the opencode CLI — prefer
`reasoningEffort` when you need a hard guarantee.

## Backends

| Backend | Authentication | Sessions and attachments | Coding workspaces |
|---|---|---|---|
| `claude` (default) | Claude Code subscription OAuth | Yes | Yes |
| `opencode` | OpenAI OAuth (`opencode auth login --provider openai`) or any opencode-supported provider | Yes | Yes — via isolated git worktrees |

The `opencode` backend requires the [opencode CLI](https://opencode.ai) installed on the daemon
host (set `OPENCODE_BIN` if it is outside `PATH`). The adapter is verified against opencode CLI
1.17.18; other versions are untested, and the isolation and permission handling described below
depend on version-specific CLI behavior. It also requires `git` on the daemon host: the daemon
maintains the isolated git-repo directory that tool-less calls run in and the per-repo worktrees
that workspace calls run in. Without git the daemon still starts (with a logged warning), but
every opencode call is declined with an explicit error because the config isolation cannot be
established, and every workspace bind is refused.

The backend expects a `provider/model` identifier (e.g. `openai/gpt-5.6-terra`, the default) — set `ALLOWED_MODELS`
to matching ids. Model availability is never faked or substituted: if the configured backend
cannot serve the request, the bot reports the error. Attachments are delivered by attaching the
thread's files to the message (`-f`) rather than through a scoped Read grant, so what the model
can read depends on the model itself: images worked on every model tested, and PDFs are verified
on the default `openai/gpt-5.6-terra`; `openai/gpt-5.4-mini` declines PDFs (verified live).
If PDF workflows matter, pick `OPENCODE_MODEL` and the `ALLOWED_MODELS` entries accordingly; an
unsupported attachment is declined with an explicit reply, never silently dropped.

Every tool-less opencode call runs as a daemon-defined agent with all tools disabled, and calls
are serialized (the opencode CLI's shared SQLite store rejects concurrent processes). If you set
`OPENCODE_DATA_DIR`, note it relocates `auth.json` too — log in under that same data dir.
Credentials are supplied through `opencode auth login` (they live in opencode's `auth.json`) or a
variable exported in the daemon's own shell. `.env`-loaded variables are scrubbed from the
subprocess's inherited environment, so a provider API key placed there does not authenticate the
opencode CLI. That scrub does not stop a Bash-granted workspace from reading an accessible `.env`
file directly.

Workspace (tool-using) channels run on opencode via **project-config/worktree isolation**: opencode
discovers and merges a project `opencode.json`/`.opencode/` (and auto-runs
`.opencode/plugin/*.ts`) from the run directory, and that project config **outranks** the
daemon's per-call config — so each workspace call runs inside a dedicated **git worktree** of the
bound repo that is stripped of every config/plugin file and re-verified before every spawn, with
the subprocess `HOME` and `PWD` pinned to it. This isolates project configuration and the default
working tree; it is not an OS filesystem sandbox. A granted `Bash` tool can `cd` out and read or
modify anything accessible to the daemon's OS account—the same inherent power a Bash-granted
claude workspace has. That strip includes the bound repo's own `AGENTS.md`: repo-authored opencode
instructions and config never apply to workspace turns — use per-channel instructions
(`yarn admin set-channel-instructions`) for standing guidance instead. A reused worktree is
fast-forwarded to the repo's latest commit whenever it is clean and strictly behind, and commits
the model makes are visible in the repo's shared ref store. A few grant shapes opencode cannot
express safely — scoped tool patterns like `Bash(git *)`, MCP servers, `Skill` without an
explicit skills allowlist, or a root that is not a git-repo toplevel — are **declined explicitly**
when the grant is requested (and re-checked per call), never silently narrowed; use the claude
backend for those.

## FAQ

### Do I need an API key?

No. The default backend uses the Claude Code CLI's subscription login. The `opencode`
backend can use OpenAI OAuth (a ChatGPT subscription) via `opencode auth login --provider openai`.

### Does self-hosted mean conversation content never reaches a model provider?

No. Mattermost, the daemon, permissions, and durable state are self-hosted, but the selected model
backend must receive the prompt and any attachment content it is asked to read. Stakeholders Tag
removes the extra hosted bot vendor and keeps the control plane on your infrastructure; it does
not make the model itself local.

### Can it read a private channel just because the bot is a member?

No. A cross-channel read requires both the bot and the real requester to be members of the target
channel. DMs and group messages are excluded entirely.

### What happens when the model is wrong about permissions or identity?

Its proposed operation is rejected. The daemon resolves live users, roles, memberships, task
owners, allowlists, and workspace ceilings itself. Security decisions do not trust model-authored
claims.

### How is this different from Claude Tag?

It brings the thread-session, memory, routines, attachments, and trusted-operation model to
Mattermost as a self-hosted project. It also adds team-wide stakeholder routing, a durable project
task and decision layer, approved coding workspaces, and owner-confirmed task closing. The
feature-by-feature comparison is in [docs/DESIGN.md](docs/DESIGN.md).

## Development

```bash
yarn test            # node:test unit suite, colocated with source files
yarn typecheck       # strict tsc --noEmit
```

There is no build step and no lint script. Node runs the TypeScript files directly with erasable
syntax, and the repository deliberately has zero runtime and development dependencies. Manual E2E
scenarios against the real Docker stack are documented in [e2e/README.md](e2e/README.md), with
dated results in [e2e/RESULTS.md](e2e/RESULTS.md).

Before contributing, read [CONTRIBUTING.md](CONTRIBUTING.md). The zero-dependency rule, strict
TypeScript checks, explicit `.ts` imports, and explicit error behavior are project constraints—not
cleanup items.

Security issues: see [SECURITY.md](SECURITY.md).

## License

MIT—see [LICENSE](LICENSE).

## Trademarks & affiliation

This is an independent, community-built project. It is **not affiliated with, endorsed by, or
supported by Anthropic PBC or Mattermost, Inc.** “Claude” and “Mattermost” are trademarks of their
respective owners. Running it requires your own Claude Code subscription (or a ChatGPT/OpenAI
subscription through the `opencode` backend); it does not redistribute or repackage either
company's software or credentials.

**You are responsible for complying with your model provider's terms of use.** Consumer
subscriptions are individual accounts with usage policies that may restrict sharing output with a
team or driving the account through automation. Review the terms that apply to your plan before
pointing the bot at a shared channel; this project does not change what your subscription permits.
