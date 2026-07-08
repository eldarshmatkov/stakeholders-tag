# Stakeholders Tag — Design

An independent reimplementation of the working model of Anthropic's **Claude Tag** (the `@Claude`
teammate for Slack, announced 2026-06: https://www.anthropic.com/news/introducing-claude-tag),
built for **Mattermost** and powered by the **Claude Code subscription** via headless `claude -p`
calls — no API key billing.

## Reference: what Claude Tag is

Claude Tag joins Slack as a team member. Anyone in a channel tags `@Claude` to delegate a task;
Claude reads the thread, works in a session, and replies in-thread. Key mechanics from Anthropic's
public docs:

- **Thread = session.** An `@Claude` mention starts a working session for that thread. Once
  mentioned, Claude reads every subsequent reply in that thread — no re-mention needed. Mid-thread
  mentions see up to ~50 messages from the thread start; other bots' messages are filtered out.
- **DMs always respond** — no mention needed.
- **Edits never trigger** a response and never change what Claude already saw.
- **Progress surface**: a "thinking…" indicator on pickup; longer work posts a message that Claude
  **edits in place**; a footer on each reply names the model and links the session.
- **Channel memory**: "remember for this channel: …", auto-saved decisions, list/correct/remove via
  chat. A curated note, not a transcript.
- **Model selection**: per-thread switching in plain language, channel default, footer names the
  model; an unavailable model is declined, never silently substituted.
- **Routines**: natural-language scheduled jobs ("every weekday at 9am post a status"), channel
  watches; anyone in the channel can list/edit/disable them.
- **Quieting**: per-thread "only respond when mentioned", per-channel mention-only mode; a mention
  always re-engages.
- **First-join intro**: on being invited to a channel, Claude reads recent history and suggests
  tasks it could take on.
- **Permissions**: Claude sees only channels it was added to; errors are explicit (never silent);
  work that exceeds limits is declined, not truncated.
- **Security architecture**: sessions run in ephemeral sandboxes holding **no credentials**; the
  model emits intents and a trusted boundary enacts them.

## Feature mapping

| Claude Tag (Slack) | Stakeholders Tag (Mattermost) | Status |
|---|---|---|
| `@Claude` mention starts thread session | `@claude` mention on a root or reply post starts a thread session | ✅ parity |
| Replies in joined threads without re-mention | Thread state persisted; every reply in a joined thread is handled | ✅ parity |
| DMs always respond | Channel type `D` posts always handled | ✅ parity |
| ~50-message thread window, bot posts filtered | Thread fetched via REST, capped at `THREAD_WINDOW` (50) from thread start, other bots filtered | ✅ parity |
| Edited messages never trigger | `post_edited` WS events ignored | ✅ parity |
| "Thinking…" + edit-in-place progress | Placeholder reply posted immediately, then **edited in place** with the final answer (plus typing indicator) | ✅ parity |
| Reply footer: model + session link | Footer line with the model that **actually served the request** (`modelUsed` from the backend) + backend on every reply — a substitution can never be silent | ✅ adapted (no claude.ai session page) |
| Channel memory (add/list/correct/remove via chat) | Per-channel memory file; LLM emits `memory_add`/`memory_remove` ops; memory injected into every prompt in that channel | ✅ parity |
| Public-channel memory shared workspace-wide | Per-channel only | ⚠️ deviation (simplicity) |
| Per-thread + channel-default model switching | `set_thread_model` / `set_channel_default_model` ops, validated against `ALLOWED_MODELS`; unknown model → explicit decline, no substitution | ✅ parity |
| Routines (NL cron schedules) | `routine_create` / `routine_set_enabled` / `routine_delete` ops → 5-field cron scheduler in-process; results posted to the channel; list via chat | ✅ parity (schedules only; no PR/channel watches) |
| Quieting (mention-only mode; self re-engage on mention) | `quiet_mode` op per channel; mention always answers | ✅ parity |
| First-join intro with suggested tasks | On `user_added` (bot) → reads recent channel history → posts intro; skipped when the channel already has memory or was already introduced | ✅ parity |
| Sees only channels it's added to | Mattermost only delivers WS events for the bot's channels; context is strictly this thread + this channel | ✅ parity |
| Explicit errors (model down, limits, blocked hosts) | Every failure path posts a reply naming the reason; timeouts kill the subprocess and report | ✅ parity |
| Ambient replies to unprompted channel messages | Not implemented (mention/DM/joined-thread only) | ⚠️ out of scope v1 |
| Ephemeral cloud sandbox, agent proxy, credential injection | `claude -p` runs **tool-less** (`--tools ""`), no network/file access granted, no credentials in the prompt; the daemon enacts validated ops | ✅ adapted (same trust boundary, local process) |
| Connectors / access bundles / GitHub App | Out of scope | ⚠️ out of scope v1 |
| Spend limits / billing | Uses the flat Claude Code subscription; `BOT_TIMEOUT_SEC` bounds runaway calls | ✅ adapted |
| Dynamic display name "Claude [task…]" | Static bot name; task shown in the thinking placeholder | ⚠️ adapted |
| Owner/Admin scoping (org → workspace → channel) + custom instructions that outrank channel memory | `admin.json` (`src/admin.ts`), edited only via `npm run admin --` (`src/admin-cli.ts`): `channelPolicy` (open/allowlist) + `allowedChannels`/`allowedTeams` gate where the bot operates; `globalInstructions` (everywhere) and `channelInstructions[channelId]` (outranks memory) are injected into every system prompt. DMs always exempt. First-run-only env-var bootstrap (`CHANNEL_POLICY`/`ALLOWED_CHANNELS`/`ALLOWED_TEAMS`/`GLOBAL_INSTRUCTIONS`), CLI-only thereafter | ✅ parity |
| Agent proxy / sandboxed tool execution (beyond chat) | Chat-driven, admin-gated **workspaces** (`src/workspace.ts`): a channel can be bound to one operator-approved directory with a granted tool/MCP subset, running real Claude Code (not the tool-less path) for that channel. Gated by a live Mattermost `system_admin` role check (never model-asserted) + a hard operator ceiling (`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/MCP catalog, env/file-only, restart-required) | ➕ extension beyond Claude Tag parity |
| — | Cross-channel reads: a `read_channel` op lets the bot pull recent context from another channel it already belongs to (never one it isn't a member of; DMs excluded) | ➕ extension beyond Claude Tag parity |

## Architecture

```
Mattermost (Docker, team edition + postgres)
   │  WebSocket /api/v4/websocket (posted, user_added events)
   ▼
bot daemon (Node ≥22, TypeScript, ZERO runtime deps)
   ├─ ws.ts          WebSocket client: auth challenge, reconnect w/ backoff
   ├─ mattermost.ts  REST client: threads, posts (create/patch), users, channels, typing
   ├─ bot.ts         orchestrator: respond-policy → context → backend → enact ops
   ├─ prompt.ts      system prompt, transcript formatting, JSON output schema
   ├─ backend/
   │    claude.ts    spawn `claude -p` (tool-less, --output-format json, --json-schema)
   │    opencode.ts  fallback: `opencode run --format json` (ChatGPT-subscription OAuth)
   ├─ memory.ts      per-channel memory store (JSON files under DATA_DIR)
   ├─ state.ts       thread/channel state (joined, model override, quiet, intro)
   ├─ routines.ts    routine store + minimal 5-field cron scheduler
   ├─ workspace.ts   chat-settable, admin-gated per-channel tool/MCP grants + operator ceiling
   └─ config.ts      env config
```

### The trust boundary (modeled on Claude Tag's proxy idea)

The LLM is **never given tools, credentials, or shell access**. Each turn it receives the thread
transcript + channel memory and must return JSON matching a schema:

```json
{ "reply": "markdown…",
  "ops": [ {"op":"memory_add","text":"…"}, {"op":"set_thread_model","model":"haiku"},
           {"op":"routine_create","name":"…","schedule":"0 9 * * 1-5","instruction":"…"}, … ] }
```

The daemon validates every op (model allowlist, cron syntax, name lookups) and enacts only valid
ones — the same *model-emits-intent / trusted-boundary-enacts* split Claude Tag implements with its
agent proxy. Prompt injection in a channel can at worst produce a bad reply or a rejected op.

**`admin.json` is a categorically different, fully-trusted layer — deliberately NOT an op.** Where
memory is a semi-trusted, chat-settable "curated note" (an LLM op, subject to the same prompt-
injection ceiling as any other op), channel allowlisting and system-prompt instructions
(`src/admin.ts`) come only from the operator's CLI (`src/admin-cli.ts`) or a hand edit of the JSON
file. There is no `admin_*` op in the schema, and no code path lets channel content reach this
store — the model never sees a way to expand where it runs or rewrite its own standing
instructions, no matter what a channel's transcript says. This mirrors Claude Tag's Owner/Admin
control plane being separate from what `@Claude` itself can do mid-conversation.

**Workspaces (`src/workspace.ts`) are a third, narrower category: chat-settable, but only through a
live authorization check, never a bare op.** `workspace_set`/`workspace_clear` ARE ops in the schema
(unlike `admin.json`) — but `ops.ts`'s enactment for both re-fetches the *real* triggering post's
author via `mm.getUserFresh(requesterId)` (cache-bypassing, so a role change such as a demotion is
visible without a daemon restart) and checks Mattermost's live `system_admin` role before doing
anything, exactly the same "never trust what the model's JSON claims, verify against ground truth"
move `resolveModel`'s allowlist check already makes for `set_thread_model`. On top of that, every
request — even from a genuine admin — is validated against an operator-declared ceiling
(`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/an MCP server catalog file, all env/file-only, same
trust tier as `ALLOWED_MODELS`): a channel can never be bound to a directory or granted a tool/MCP
server the operator did not pre-declare, no matter what the conversation asks for. The ceiling is
revalidated on every use (not just at grant time), so shrinking it later silently reverts affected
channels to the safe tool-less default instead of erroring. `read_channel` needs no admin check
(it's read-only) but requires TWO live authorizations, not one: the bot itself must belong to the
target channel (resolved only against its actual membership list, `getMyChannelsForTeam` — never a
raw `GET /channels/{id}` call, which Mattermost can satisfy for a public channel via a team-level
read permission even if the bot never joined it), *and* the requester (`ctx.requesterId`, the real
author of the triggering post) must themselves be a member of that same target channel
(`mm.isChannelMember`). The bot's own broader membership is never sufficient authorization on its
own — without the second check, anyone who can address the bot in one open channel could read the
transcript of any other channel the bot also happens to be in, including a private one they were
never added to (a confused-deputy leak this project's own adversarial security review caught).
DMs are excluded entirely, even by raw id, so a DM's content can never be pulled into an unrelated
channel's context. Once a channel has an active
workspace grant, tool-enabled runs apply to **any member's message there**, not just the admin's —
admins gate the setup, not each individual turn — and those calls run with `--setting-sources
project` + `--permission-mode dontAsk`, so the bot host's own personal Claude config never leaks in
and anything outside the granted tools is denied without ever prompting or hanging.

### Backends

1. **`claude`** (primary): `claude -p --output-format json --json-schema <schema> --tools ""
   --no-session-persistence --model $CLAUDE_MODEL --system-prompt <…>` — runs on the Claude Code
   **subscription** (OAuth token / keychain), no API-key billing. Cheap models (Haiku) for E2E.
   For a channel with an active workspace grant (`src/workspace.ts`), the same call instead adds
   `--tools <granted built-ins> --allowedTools <granted built-ins + one `mcp__<server>` per granted
   MCP server> --permission-mode dontAsk --mcp-config <catalog subset> --strict-mcp-config
   --setting-sources project` and runs with `cwd` set to the granted root. `--permission-mode
   dontAsk` is unconditional for a workspace call (even an MCP-only grant with no built-in tools),
   and each granted MCP server's tools are allowed via its `mcp__<server>` prefix — verified live
   (against `claude` CLI `2.1.201`) that `dontAsk` pre-approves exactly the granted tools and denies
   everything else without ever prompting or hanging, and that `--json-schema` structured output
   survives a multi-turn tool-use loop.
2. **`opencode`** (fallback): `opencode run --format json
   --model openai/gpt-5.5`, authenticated once via `opencode auth login --provider openai`
   (ChatGPT-subscription OAuth). Selected with `BACKEND=opencode`. Does not support workspace-enabled
   channels yet — a channel with a grant declines explicitly on this backend rather than silently
   running tool-less.

Both are subprocess adapters behind one `Backend` interface: `(system, prompt, model, timeoutSec)
→ {reply, ops[], modelUsed}` — the footer shows `modelUsed`, so what's displayed is always what
answered. The opencode backend requires `provider/model` ids; anything else (e.g. a bare Claude
model id from a thread override) throws an explicit error instead of substituting the configured
default. Children are spawned with `BOT_TOKEN` and every `.env`-sourced key scrubbed from the
environment (`src/config.ts`'s `dotenvKeys` tracks exactly which keys `.env` supplied), so a
Bash-granted workspace can't exfiltrate operator secrets held in `.env`; variables the operator
exported in their own shell are preserved, since the CLI needs `HOME`/`PATH`.

### Session model

Stateless per turn, like Claude Tag's rebuilt-fresh sandboxes: every turn re-reads the thread from
Mattermost (source of truth) and the channel memory. Durable state on disk (`DATA_DIR`): joined
threads (with a `lastActivity` timestamp; entries idle >30 days are pruned), model overrides,
quiet flags, memory entries, routines. Nothing else persists.

Work is **serialized per thread** (keyed promise chains): two triggers in the same thread can never
produce overlapping responses, duplicate placeholders, or a live placeholder leaking into the next
transcript.

### Reconnect catch-up

On a WebSocket reconnect (hello after a drop, not the first connect), the bot checks up to the 20
most-recently-active **joined** threads for qualifying human posts newer than the last event it
saw, and runs one response per such thread, triggered by the newest missed post. **Remaining gap:**
fresh `@claude` mentions in threads the bot had *not* joined before the outage produce no event and
no thread-state entry, so they are lost until someone posts in that thread again or re-mentions the
bot.

### Mattermost specifics

- Bot account + token provisioned via `mmctl --local` inside the container
  (`EnableBotAccountCreation`, `EnableUserAccessTokens`).
- Events: `posted` (post JSON in `data.post`, DM = `channel_type "D"`), `user_added` (intro),
  `post_edited` (ignored).
- Thread context: `GET /api/v4/posts/{rootId}/thread?perPage=N&direction=down` — verified on
  Mattermost 11.8.2: `direction=down` is start-anchored (root + oldest posts, exactly N total,
  `has_next` flags truncation), so the fetch itself is bounded to `THREAD_WINDOW`; `fromPost`
  pagination returns an empty list on this version, so we cap instead of paginating. Replies:
  `POST /api/v4/posts` with `root_id`; in-place edit: `PUT /api/v4/posts/{id}/patch`.
- Mattermost server image is amd64-only → compose pins `platform: linux/amd64` (Rosetta under
  colima on Apple Silicon).

## Testing

- **Unit** (`node --test`): cron parser, mention detection, op validation, transcript formatting,
  memory store.
- **E2E** (`e2e/`): drive the real Mattermost web UI with **playwright-cli** against the Docker
  stack, bot on **claude-haiku-4-5** (cheap): mention→reply, thread follow-up without mention, DM,
  memory add/list, model switch + footer check, quiet mode, first-join intro, error path.
