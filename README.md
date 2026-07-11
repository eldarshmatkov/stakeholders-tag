# Stakeholders Tag

**An AI teammate for teams that self-host.**

Tag `@claude` in any Mattermost channel and it reads the thread, does the work, and replies
in-thread. It remembers what your channel decides, runs scheduled routines, switches models on
request — and, when an admin allows it, becomes a real coding agent inside your own repos. All of
it runs on your infrastructure, powered by the flat-rate
[Claude Code](https://www.anthropic.com/claude-code) subscription you already have. No API keys,
no per-token bills, no bot vendor sitting between your chat and the model.

![License: MIT](https://img.shields.io/badge/license-MIT-blue)
![Node ≥ 22.18](https://img.shields.io/badge/node-%E2%89%A5%2022.18-brightgreen)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-success)
![No build step](https://img.shields.io/badge/build%20step-none-lightgrey)

*Independent open-source project — not affiliated with or endorsed by Anthropic or Mattermost.
See [Trademarks & affiliation](#trademarks--affiliation).*

## Why this exists

Anthropic's [Claude Tag](https://www.anthropic.com/news/introducing-claude-tag) put an AI teammate
into Slack. Teams on Mattermost — teams that picked self-hosted chat *on purpose* — deserve the
same working model, built the way they build everything else:

- **Your infra, end to end.** The daemon runs on your hardware and talks to your Mattermost
  server. The only thing that leaves the building is the model call itself.
- **Flat-rate, not metered.** Replies come from headless `claude -p` on the Claude Code
  subscription. A ChatGPT subscription works too, via the [opencode](https://opencode.ai) backend.
- **Security is the architecture, not a checklist.** The model gets no tools, no shell, no
  credentials. It emits intents as JSON; the daemon validates them against ground truth and enacts
  them itself. Prompt injection is bounded by design — see [The trust model](#the-trust-model).
- **Auditable in an afternoon.** ~3,600 lines of TypeScript with **zero npm dependencies**
  (runtime *and* dev) and no build step — Node ≥ 22.18 runs the `.ts` files directly. There is no
  supply chain to trust.
- **More than chat, when you choose.** Admin-gated
  [workspaces](#workspaces-turn-a-channel-into-a-coding-agent) bind a channel to one approved
  directory with an explicit tool grant — a coding agent your whole team drives from chat.

## What it feels like

```text
#platform-eng

  alice   @claude what did we decide about retry backoff last week?
  claude  Channel memory says you settled on exponential backoff capped at
          30s (decided 2026-06-30). Want me to summarize the thread where
          that was discussed?
          ─ 🤖 claude-opus-4-8 · claude

  alice   remember for this channel: deploy freeze Fridays after 3pm
  claude  Saved to channel memory.

  bob     @claude every weekday at 9:15 post a standup reminder here
  claude  Routine created: "standup reminder" (15 9 * * 1-5). Anyone in
          this channel can ask me to list, disable, or delete it.
```

A mention starts a thread session — after that, every reply in the thread reaches the bot without
re-mentioning. DMs always answer. Replies stream in via an edit-in-place "thinking…" placeholder,
and every reply's footer names the model that *actually* answered — an unavailable model is
declined out loud, never silently substituted.

## Quick start

Prerequisites: Docker, Node ≥ 22.18, and the [Claude Code
CLI](https://docs.anthropic.com/en/docs/claude-code) installed and signed in with your
subscription (`npm install -g @anthropic-ai/claude-code`, then run `claude` once to log in) —
the bot shells out to it for every reply. Using a non-default install path? Set `CLAUDE_BIN`.

```bash
# 1. Configure — the provision script in step 2 fills BOT_TOKEN in for you
cp .env.example .env

# 2. Start Mattermost (Docker) and provision team/users/bot — writes BOT_TOKEN into .env
scripts/mattermost-up.sh

# 3. Run the bot (zero deps, no build)
npm start
```

Log into http://localhost:8065, invite `@claude` to a channel, and tag it. Already running
Mattermost? Create a bot account, drop its token in `.env`, and skip step 2.

## Everything it does

**In conversation**

- **Thread = session** — one mention, then free-flowing follow-ups
- **DMs** always answer, no mention needed
- **Edit-in-place progress** — instant placeholder, edited into the final answer
- **Honest footer** — every reply names the model and backend that served it
- **Explicit errors** — every failure posts its reason; nothing fails silently
- **Reconnect catch-up** — after a WebSocket drop, recently active threads are re-checked for
  missed replies

**Memory & automation**

- **Channel memory** — "remember for this channel: …"; list, correct, remove via chat
- **Routines** — "every weekday at 9am post a standup reminder" → real cron-scheduled runs
- **Model switching** — per-thread or channel default, validated against an operator allowlist
- **Quiet mode** — "only respond when mentioned"; a mention always re-engages (exception: a thread with pending stakeholder questions stays answerable so replies can resolve it)
- **First-join intro** — on invite, reads recent history and suggests tasks it could take on
- **Cross-channel reads** — "what did #eng-updates say about the deploy window?" pulls context
  from another channel, but only if **both** the bot **and the requester** are members of it

**Stakeholders & project awareness**

- **Stakeholder roles** — admins assign team-scoped roles ("@marta is design"); the bot knows who
  owns which decisions
- **Decision questions** — a request that needs another role's call makes the bot **ask that
  role-holder in-thread** and wait; it proceeds only on their answer (attributed to their real
  account, never to whoever claims to speak for them) or the requester's explicit "proceed anyway"
- **Project relevance layer** — project = your Mattermost team: in-flight tasks (status, order,
  dependencies) and the decision log are shared across all the team's channels, so a request in
  one channel is weighed against work already running in another (SQLite via Node's built-in
  `node:sqlite` — still zero dependencies)

The full feature catalog and architecture live in [docs/DESIGN.md](docs/DESIGN.md).

## The trust model

Most chat bots hand the LLM the keys and hope for the best. Here the LLM is never given tools,
shell, or credentials by default (`claude -p --tools ""`). Each turn it returns JSON —
`{ "reply": …, "ops": [...] }` — and the daemon validates and enacts each op itself. Everything
the bot can affect lives in one of three tiers:

| Tier | What lives there | Who changes it | How it's enforced |
|---|---|---|---|
| **Chat ops** | memory, model switching, routines, quiet mode, cross-channel reads, project tasks, stakeholder Q&A | anyone, by talking to the bot | daemon validates every op against ground truth: model allowlist, cron syntax, live channel-membership lookups, the role registry (an "answer" only counts from the real account that holds the role) |
| **Workspaces & roles** | per-channel tool/directory grants; stakeholder role assignments | Mattermost **system admins** (chat or CLI) | the daemon re-fetches the triggering user's real roles over the API — never trusting who the model *says* asked — then caps workspace grants at an env-only operator ceiling |
| **`admin.json`** | where the bot runs, standing instructions | the operator, **CLI only** | deliberately not an op: no schema entry, no code path from channel content to this store |

The worst prompt injection in a channel can do is produce a bad reply or an op that gets rejected.
It cannot expand where the bot runs, rewrite its standing instructions, or reach a directory or
tool the operator never pre-approved. Full analysis in [docs/DESIGN.md](docs/DESIGN.md) and
[SECURITY.md](SECURITY.md).

## Operating it

An operator (not chat) controls where the bot runs and what it's standing-instructed to do:

```bash
npm run admin -- show                                            # pretty-print DATA_DIR/admin.json
npm run admin -- set-policy allowlist                            # scope the bot to allowed channels/teams
npm run admin -- allow-channel <channelId>
npm run admin -- set-global-instructions "<text>"                # org-wide system-prompt addendum
npm run admin -- set-channel-instructions <channelId> "<text>"   # per-channel, outranks channel memory
npm run admin -- audit                                           # channels + full memory/routines dump
npm run admin -- --help                                          # everything else
```

Locked-out channels get a one-time explicit notice instead of silence; DMs are always exempt.
`CHANNEL_POLICY` / `ALLOWED_CHANNELS` / `ALLOWED_TEAMS` / `GLOBAL_INSTRUCTIONS` env vars seed
`admin.json` on the very first run only — after that the CLI (or hand-editing the JSON) is the
sole source of truth.

## Workspaces: turn a channel into a coding agent

By default every channel runs the safe, tool-less mode. An operator can opt a channel into **real
Claude Code capabilities** — file access, `Bash`, MCP servers — bound to one specific,
pre-approved directory:

```bash
# 1. The operator declares the ceiling (env-only, restart required):
WORKSPACE_ROOTS=app-a:/srv/repos/app-a
WORKSPACE_ALLOWED_TOOLS=Read,Grep,Glob,Bash,Skill
WORKSPACE_ALLOWED_SKILLS=analytics,ship-feature   # optional: which repo skills are grantable

# 2. A Mattermost system admin binds a channel to it — in chat:
"@claude set this channel's workspace to app-a with tools Read and Bash"
#    …or via CLI (5th arg = per-channel skill allowlist; omit to allow all the root's skills):
npm run admin -- set-channel-workspace <channelId> app-a Read,Bash,Skill "" analytics
```

From then on the whole channel talks to a coding agent that lives in that repo — ask it to read
code, run tests, or investigate a bug, together, in-thread. The guardrails:

- **The ceiling is a hard wall.** Roots, tools, and the MCP catalog are env/file-only. No chat
  message — not even from a real admin — can bind a channel outside the pre-declared list.
- **The admin check is live.** Enactment re-fetches the triggering user's actual Mattermost roles
  (cache-bypassing, so a demotion takes effect immediately) and requires `system_admin`; the
  model's claims about who asked are never trusted.
- **Shrinking is safe.** If the operator later narrows the ceiling, affected channels silently
  revert to the tool-less default instead of erroring.
- **The host's own Claude config never leaks in.** Workspace calls run with
  `--setting-sources project --permission-mode dontAsk`: only the target repo's checked-in
  `.claude/` applies, and any tool outside the grant is denied without prompting or hanging.
- **Skills are gated per channel.** The `Skill` tool must be granted for a channel to use any skill
  at all; an optional per-channel skill allowlist (capped by `WORKSPACE_ALLOWED_SKILLS`) restricts
  *which* of the repo's skills that channel may invoke, and the host's bundled skills are disabled on
  every workspace call. So one repo can power a read-only `analytics`-only channel and a full
  `ship-feature` channel side by side. (Mechanism verified live — see `docs/DESIGN.md`.)

## Backends

| Backend | Command | Auth | Workspaces |
|---|---|---|---|
| `claude` (default) | `claude -p --output-format json` | Claude Code subscription (OAuth) | ✅ |
| `opencode` | `opencode run --format json` | ChatGPT subscription | ❌ declines explicitly |

Backend subprocesses are spawned with `BOT_TOKEN` **and every value loaded from `.env`** scrubbed
from their environment, so even a Bash-granted workspace can't read your secrets out of the process
environment. Variables you exported in your own shell before starting the daemon are left intact
(the CLI needs `HOME`/`PATH`), so keep provider secrets in `.env`, not your shell profile.

## FAQ

**Do I need an API key?** No. The `claude` backend uses the Claude Code subscription's own OAuth
login; the `opencode` backend uses a ChatGPT subscription.

**Where does my data live?** Durable state (memory, routines, thread state, admin config) is plain
JSON files under `DATA_DIR` on your machine, plus one SQLite database (`stakeholders.db`, via
Node's built-in `node:sqlite` — no npm dependency) for stakeholder roles, project tasks, and the
decision log. Conversations go from your Mattermost server to the
daemon to the model backend — nowhere else.

**Can it answer in a channel it wasn't invited to?** No. Mattermost only delivers events for the
bot's own channels, and cross-channel reads additionally require the *requester* to be a member of
the target channel — one open channel can't be leveraged to read a private one.

**How is this different from Claude Tag?** Same working model — thread sessions, memory, routines,
the model-emits-intent/daemon-enacts trust boundary — but self-hosted, for Mattermost, with
extensions Claude Tag doesn't have (workspaces, cross-channel reads). The feature-by-feature
mapping is in [docs/DESIGN.md](docs/DESIGN.md).

## Development

```bash
npm test            # unit tests (node --test, zero deps, colocated with sources)
npm run typecheck   # strict tsc --noEmit (fetches typescript + @types/node without saving them)
e2e/README.md       # E2E scenarios via playwright-cli against the Docker stack
```

There is no build step and no lint config. `tsconfig.json` (strict, `noEmit`) is enforced by
`npm run typecheck`, which installs `typescript` and `@types/node` with `--no-save` — the
committed dependency count stays at zero. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, code
style, and the hard constraints (zero dependencies is a feature, not an accident).

Security issues: see [SECURITY.md](SECURITY.md).

## License

MIT — see [LICENSE](LICENSE).

## Trademarks & affiliation

This is an independent, community-built project. It is **not affiliated with, endorsed by, or
supported by Anthropic PBC or Mattermost, Inc.** "Claude" and "Mattermost" are trademarks of their
respective owners. Running it requires your own Claude Code subscription (or a ChatGPT/OpenAI
subscription via the `opencode` backend); it does not redistribute or repackage either company's
software or credentials.

**You are responsible for complying with your model provider's terms of use.** Consumer
subscriptions (Claude, ChatGPT) are individual accounts with usage policies that may restrict
sharing an account's output with a team or driving it through automation. Review the terms that
apply to your plan before pointing this bot at a shared channel; nothing in this project changes
what your subscription permits.
