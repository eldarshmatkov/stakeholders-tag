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
| Agent proxy / sandboxed tool execution (beyond chat) | Chat-driven, admin-gated **workspaces** (`src/workspace.ts`): a channel can be bound to one operator-approved directory with a granted tool/MCP subset, running real Claude Code (not the tool-less path) for that channel. Gated by a live Mattermost `system_admin` role check (never model-asserted) + a hard operator ceiling (`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/`WORKSPACE_ALLOWED_SKILLS`/MCP catalog, env/file-only, restart-required). Per-channel skill allowlists narrow which repo skills a channel may invoke (see "Per-channel skills") | ➕ extension beyond Claude Tag parity |
| — | Cross-channel reads: a `read_channel` op lets the bot pull recent context from another channel it already belongs to (never one it isn't a member of; DMs excluded) | ➕ extension beyond Claude Tag parity |
| — | Stakeholder roles + decision questions (`src/project.ts`): admins assign team-scoped roles (product/design/backend/…) via admin-gated ops or CLI; when a request involves decisions owned by *other* roles, the bot asks the role-holders in-thread (@mentions resolved from ground truth), records durable pending questions, and proceeds only when they answer or the requester explicitly overrides | ➕ extension beyond Claude Tag parity |
| — | Project relevance layer (`src/project.ts`, SQLite): project = Mattermost team; in-flight tasks (status, explicit ordering, dependencies) and the decision log (answered questions) are injected into every turn in the team's channels, so new requests are evaluated against work already in progress — across all of the team's channels, not per-channel | ➕ extension beyond Claude Tag parity |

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
   ├─ project.ts     stakeholder roles + tasks + pending questions/decisions (node:sqlite, DATA_DIR/stakeholders.db)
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

### Per-channel skills (`workspace_set` `skills` allowlist)

A workspace-bound channel can be restricted to a subset of the bound root's Claude Code **skills**
(`.claude/skills/<name>/SKILL.md` and `.claude/commands/<name>.md`), so channel A can be given only
`analytics` while channel B on the *same* root gets `deploy` + `ship-feature`. Two gates stack:

1. **The `Skill` tool** (tool ceiling / grant): if `Skill` is not among the granted tools, no skill
   is invocable at all — the hard on/off gate. Verified live: with `Skill` absent the model never
   calls a skill (no hang).
2. **A skill allowlist** (`skills` on the grant, capped by `WORKSPACE_ALLOWED_SKILLS`): the backend
   turns every project skill *not* on the effective allowlist "off" via Claude Code's
   `skillOverrides` setting, passed through `--settings`. `"off"` hides the skill and rejects it
   cleanly on invocation. `WORKSPACE_ALLOWED_SKILLS` is an **authoritative ceiling**: a grant that
   *omits* `skills` defaults to exactly the operator-allowed set (fail-closed — never "all repo
   skills"), and an explicit `skills` must be a subset of it. The special value `WORKSPACE_ALLOWED_SKILLS=*`
   is the allow-all escape hatch (no overrides). The daemon also always sets
   `disableBundledSkills: true` for workspace calls.

   *Enumeration caveat.* Enforcement is a denylist computed as *catalog − allowlist → off*, so the
   catalog (`listWorkspaceSkills`, which walks `.claude/skills/**` and `.claude/commands/**`,
   following symlinks and emitting leaf + `/`- and `:`-qualified names) must be a **superset** of
   what the CLI loads — any loadable skill it misses would stay invocable (fail-open). It over-includes
   deliberately for that reason. For hard, enumeration-independent isolation on an untrusted or
   unusually-laid-out repo, prefer binding the channel to a **worktree that physically carries only
   the granted skills** (`scripts/skill-worktree.sh`) over the allowlist.

**Why `skillOverrides`, not a CLI allow/deny flag** (verified live against `claude` 2.1.207, the
kind of empirical check this project insists on): the CLI has **no per-skill-name allow/deny flag** —
`--allowedTools "Skill(name)"` ignores the parenthesized name (granting `Skill` enables *every*
skill), and `--disallowedTools "Skill(name)"` **hangs** the CLI when that skill is requested (same
failure class as the `Bash(git *)`-to-`--tools` hang already documented). The official per-skill
mechanism is the settings-level `skillOverrides` map, which `--settings` accepts as inline JSON in
headless `-p` mode and which blocks cleanly without hanging.

**Host-skill caveat.** `--setting-sources project` does *not* by itself exclude the daemon host's
**bundled** skills (`/code-review`, `/debug`, `/loop`, …) — before this change they remained
invocable once `Skill` was granted (a real leak; the old "de facto skill gate" comment was wrong).
`disableBundledSkills: true` now removes them on every workspace call. Personal/user skills are
excluded by `--setting-sources project`. Run the daemon under a HOME whose plugins you're willing to
expose if you ever add non-bundled host plugin skills. Two ways to scope skills per channel: the
`skills` allowlist above (one repo, different subsets), or binding channels to different roots — e.g.
git worktrees of one repo carrying different `.claude/skills/` (`scripts/skill-worktree.sh`).

### Stakeholder layer: roles, decision questions, and the project relevance layer (`src/project.ts`)

The stakeholder layer turns the bot from "an assistant you mention" into a coordination layer for
a team's decision-making. It is backed by the one non-JSON store in the project:
`DATA_DIR/stakeholders.db`, opened with Node's built-in `node:sqlite` (`DatabaseSync`, WAL mode,
foreign keys on) — still zero npm dependencies. SQLite is used here *deliberately* where JSON
files were used elsewhere: this store is written by both the daemon (ops) and the operator CLI,
potentially concurrently, and WAL gives real cross-process transactions where
`atomicWriteJson` cannot. Existing JSON stores are untouched. Node ≥ 22.13 ships `DatabaseSync`
unflagged (our engines floor is higher); it prints one `ExperimentalWarning` to stderr on boot,
which is accepted and documented.

**Project = Mattermost team.** Mattermost's only shared grouping above a channel is the team
(sidebar "categories" are per-user UI state, invisible to other users and to the bot), so the
relevance layer is keyed by `team_id`: every open/private channel of a team shares one project's
roles, tasks, and decisions. DMs and group messages (`team_id ""`) have no project context, and
project ops decline explicitly there.

**Roles are team-scoped and admin-gated (tier-3 pattern, like `workspace_set`).**
`role_set`/`role_add`-style assignment ("@marta is design") IS an op — but enactment re-fetches
the *real* triggering user via `mm.getUserFresh(requesterId)` and requires live `system_admin`,
never trusting the model's JSON about who asked. The target username is resolved live via
`GET /users/username/{username}` (fresh, never cached), so a chat message can never invent a
holder the server doesn't know. Roles determine *who the bot consults before acting on decisions
it doesn't own* — precisely the thing prompt injection would want to reshape, hence the admin
gate. `npm run admin -- set-role/remove-role/list-roles` covers the same operations
operator-side.

**Decision questions are in-thread, durable, and ground-truth-attributed.** When a request
involves decisions owned by other roles, the model emits
`ask_stakeholders {questions:[{role,question}]}`. The daemon validates each item against ground
truth: thread context exists, a live human requester exists, the role has holders in this team's
registry, and at least one holder is a **live member of this channel** (`isChannelMember` — the
same never-trust-the-model move as `read_channel`). Valid questions are recorded as durable
`pending` rows, and the daemon appends a deterministic "⏳ Waiting on" block to the reply with
@usernames resolved from the registry — never from the model's text. Caps (≤ 5 pending per
thread, ≤ 3 per role per thread) bound injection-driven spam.

**Waiting is durable state, never a paused process.** Per-thread serialization (`queue.ts`) means
a turn can never block awaiting future posts (the answers would queue behind it — deadlock). But
the stateless-per-turn design resolves the flow for free: a role-holder's reply in the (already
joined) thread is an ordinary new trigger; the turn re-reads the transcript, sees the pending
questions injected into its prompt, and the model emits `record_answer {questionId, answer}` —
enacted **only if the triggering post's real author currently holds the question's role** (the
model cannot fake an answer on someone's behalf; a non-holder's "answer" is a rejected op).
The turn that records the last pending answer simply proceeds with the original task in the same
reply — auto-resume is emergent, not machinery. The original requester (and only them, verified
by `requesterId === asked_by`) can say "proceed anyway": `questions_override {questionId,
assumption}` marks the question overridden with the stated assumption on record.
Pending questions in a thread bypass quiet mode for that thread (a bot-initiated request for
input must be answerable); they do not bypass admin channel policy. A daemon-side sweep (no
backend call) posts at most one reminder per question after `NUDGE_AFTER_MINUTES` (default 240,
`0` disables).

**Tasks are tier-1 chat ops with daemon validation.** `task_create {title, detail?, dependsOn?}`
and `task_update {id, status?, detail?, position?}` follow the `routine_create` pattern: any
channel member's turn may emit them; the daemon rejects duplicate titles (case-insensitive,
among active tasks), unknown dependency ids, and unknown statuses
(`todo | in_progress | blocked | done | cancelled`). `dependsOn` may only reference tasks that
already exist and is immutable afterward — the dependency graph is acyclic *by construction*, no
cycle detection needed. Ordering is an explicit integer `position` = rank among open tasks
(create appends; re-positioning renumbers every open task 1..n in one transaction, so "move to
position 1" always really moves it; closed tasks have no rank and decline re-positioning). Open
tasks are capped at 50 per team (the task-list counterpart of the question caps), and prompts
render at most the first 30 with an explicit "+K more" line, so injected replies can never bloat
every prompt in the team. Ops in one reply are enacted **sequentially, in emitted order** — several
ops await network ground-truth checks between validation and write, and concurrent enactment would
let a batch race past the caps and duplicate-title checks. Every turn in a team channel gets the active task list (ordered, with deps), this
thread's pending questions, a count of pending questions elsewhere in the project, and the recent
decision log (answered/overridden questions, with who answered) injected into the system prompt —
so a new request in `#payments` is weighed against in-flight work from `#auth`, and decisions
made once are not re-litigated per channel. Recorded answers are deliberately attributed to
individuals (unlike channel memory, which forbids attribution): "who decided" is the point of a
decision log. That deviation is scoped to this layer and stated here.

### Backends

1. **`claude`** (primary): `claude -p --output-format json --json-schema <schema> --tools ""
   --no-session-persistence --model $CLAUDE_MODEL --system-prompt <…>` — runs on the Claude Code
   **subscription** (OAuth token / keychain), no API-key billing. Cheap models (Haiku) for E2E.
   For a channel with an active workspace grant (`src/workspace.ts`), the same call instead adds
   `--tools <granted built-ins> --allowedTools <granted built-ins + one `mcp__<server>` per granted
   MCP server> --permission-mode dontAsk --mcp-config <catalog subset> --strict-mcp-config
   --setting-sources project --settings <{disableBundledSkills, skillOverrides}>` and runs with
   `cwd` set to the granted root. The `--settings` JSON always disables the host's bundled skills and,
   when the grant carries a `skills` allowlist, turns every other project skill "off" (see
   "Per-channel skills"). `--permission-mode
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
quiet flags, memory entries, routines (all JSON), plus the stakeholder layer's roles, tasks, and
pending questions/decisions in `stakeholders.db` (SQLite — see the stakeholder-layer section).
Nothing else persists.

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
  memory store, project store (roles/tasks/questions in a temp SQLite db), stakeholder-op
  validation against the fake Mattermost client (admin gate, role-holder attribution, caps).
- **E2E** (`e2e/`): drive the real Mattermost web UI with **playwright-cli** against the Docker
  stack, bot on **claude-haiku-4-5** (cheap): mention→reply, thread follow-up without mention, DM,
  memory add/list, model switch + footer check, quiet mode, first-join intro, error path,
  stakeholder flows (role assignment by admin vs non-admin, ask→answer→auto-resume, override,
  cross-channel task relevance, injection attempts on roles/answers).
