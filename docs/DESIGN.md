# Stakeholders Tag — Design

An independent reimplementation of the working model of Anthropic's **Claude Tag** (the `@Claude`
teammate for Slack, announced 2026-06: https://www.anthropic.com/news/introducing-claude-tag),
built for **Mattermost** and powered by headless CLI backends: `claude -p` on a Claude Code
subscription (the default) or `opencode run` with OpenAI OAuth or another supported provider.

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
| Named model presets (`@grok-hard` one-message switches) | Admin-gated `preset_set`/`preset_remove` ops + `yarn admin set-preset`; a LEADING `@<name>` in a message is a deterministic daemon parse (never an op) applying the preset's model/params to that one turn; params ride opencode's `--variant` + agent-config passthrough; footer names the preset | ➕ extension (see "Named model presets") |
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
| Owner/Admin scoping (org → workspace → channel) + custom instructions that outrank channel memory | `admin.json` (`src/admin.ts`), edited only via `yarn admin` (`src/admin-cli.ts`): `channelPolicy` (open/allowlist) + `allowedChannels`/`allowedTeams` gate where the bot operates; `globalInstructions` (everywhere) and `channelInstructions[channelId]` (outranks memory) are injected into every system prompt. DMs always exempt. First-run-only env-var bootstrap (`CHANNEL_POLICY`/`ALLOWED_CHANNELS`/`ALLOWED_TEAMS`/`GLOBAL_INSTRUCTIONS`), CLI-only thereafter | ✅ parity |
| Agent proxy / sandboxed tool execution (beyond chat) | Chat-driven, admin-gated **workspaces** (`src/workspace.ts`): a channel can be bound to one operator-approved directory with a granted backend-supported tool/MCP/skill subset, running the selected coding backend (not the tool-less path) for that channel. Gated by a live Mattermost `system_admin` role check (never model-asserted) + a hard operator ceiling (`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/`WORKSPACE_ALLOWED_SKILLS`/MCP catalog, env/file-only, restart-required). Per-channel skill allowlists narrow which repo skills a channel may invoke (see "Per-channel skills"; both backends — claude via `skillOverrides`, opencode via an agent-level `permission.skill` rule map). Both backends run workspaces — the opencode backend via project-config/worktree isolation (a stripped git worktree of the bound repo, `env.PWD` pinned to it), declining scoped-`Bash`/MCP grants (and `Skill` without an explicit skills allowlist) it can't express safely. A `Bash` grant on either backend is arbitrary shell as the daemon OS account, not filesystem isolation | ➕ extension beyond Claude Tag parity |
| — | Cross-channel reads: a `read_channel` op lets the bot pull recent context from another channel it already belongs to (never one it isn't a member of; DMs excluded) | ➕ extension beyond Claude Tag parity |
| — | Stakeholder roles + decision questions (`src/project.ts`): admins assign team-scoped roles (product/design/backend/…) via admin-gated ops or CLI; when a request involves decisions owned by *other* roles, the bot asks the role-holders in-thread (@mentions resolved from ground truth), records durable pending questions, and proceeds only when they answer or the requester explicitly overrides | ➕ extension beyond Claude Tag parity |
| — | Project relevance layer (`src/project.ts`, SQLite): project = Mattermost team; in-flight tasks (status, explicit ordering, dependencies) and the decision log (answered questions) are injected into every turn in the team's channels, so new requests are evaluated against work already in progress — across all of the team's channels, not per-channel | ➕ extension beyond Claude Tag parity |
| Claude "works in a session" per thread | Per-thread **CLI session resume** (`src/sessions.ts`): the first turn creates a persistent `claude` session (`--session-id <uuid>`), later turns `--resume` it and send only the posts the session hasn't seen; the Mattermost thread stays the source of truth (lost/GC'd sessions rebuild transparently from the full transcript). On opencode the ids are CLI-minted (`ses_…`, returned via `BackendResult.sessionId`) and resumed with `--session`. `SESSIONS_ENABLED=false` restores the stateless-per-turn mode | ✅ parity (both backends) |
| Files shared in the thread are read | Post **attachments** (`src/attachments.ts`): files on prompt-visible posts are downloaded to a per-thread dir and the model gets access to exactly those files — claude via a Read grant scoped to that dir, opencode by attaching them to the message (`-f`); text, images, and PDFs work (PDFs verified live on claude and on opencode with `openai/gpt-5.6-terra`); per-file size + per-turn count caps, every skipped file named explicitly in the transcript. `ATTACHMENTS_ENABLED=false` restores filename-only labels | ✅ parity (both backends) |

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
   │    opencode.ts  `opencode run --format json` as a daemon-defined agent (OpenAI OAuth)
   ├─ memory.ts      per-channel memory store (JSON files under DATA_DIR)
   ├─ state.ts       thread/channel state (joined, model override, quiet, intro)
   ├─ routines.ts    routine store + minimal 5-field cron scheduler
   ├─ workspace.ts   chat-settable, admin-gated per-channel tool/MCP grants + operator ceiling
   ├─ project.ts     stakeholder roles + tasks + pending questions/decisions (node:sqlite, DATA_DIR/stakeholders.db)
   ├─ sessions.ts    per-thread CLI session registry (sessionId, cwd, delta watermark; DATA_DIR/sessions.json)
   ├─ attachments.ts post attachments → per-thread local files (claude Reads them; opencode -f-attaches) (DATA_DIR/attachments/)
   └─ config.ts      env config
```

### The trust boundary (modeled on Claude Tag's proxy idea)

Outside an explicitly enabled workspace, the LLM is given **no general tools, credentials, or
shell access**. Attachment turns are the narrow file-delivery exception described below. Each
turn receives the thread transcript + channel memory and must return JSON matching a schema:

```json
{ "reply": "markdown…",
  "ops": [ {"op":"memory_add","text":"…"}, {"op":"set_thread_model","model":"haiku"},
           {"op":"routine_create","name":"…","schedule":"0 9 * * 1-5","instruction":"…"}, … ] }
```

The daemon validates every op (model allowlist, cron syntax, name lookups) and enacts only valid
ones — the same *model-emits-intent / trusted-boundary-enacts* split Claude Tag implements with its
agent proxy. In a tool-less channel, prompt injection is bounded to a bad reply or accepted
chat-level operations within their validation caps. A workspace deliberately widens this boundary
to its granted tools; `Bash` grants arbitrary shell as the daemon's OS account.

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
admins gate the setup, not each individual turn. A granted `Bash` tool is not confined to the
workspace root: it can execute arbitrary commands and read files or credentials accessible to the
daemon's OS account. The workspace ceiling controls which capability can be granted; it is not
filesystem isolation. On the claude backend those calls run with
`--setting-sources project` + `--permission-mode dontAsk`, so the bot host's own personal Claude
config never leaks in and anything outside the granted tools is denied without ever prompting or
hanging. The opencode backend runs workspaces too, via project-config/worktree isolation — a stripped git
worktree of the bound repo with `env.PWD` pinned to it — declining only the grants it can't express
safely (`Skill`/scoped-`Bash`/MCP); see "Backends".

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

**On the opencode backend** (verified live against opencode `1.17.18`, e2e scenarios 51–56 re-run
2026-07-13): the same two gates exist with an inverted enforcement direction. The `Skill` tool grant
enables opencode's `skill` tool, and the allowlist becomes an **agent-level `permission.skill` rule
map** in the per-call config: `{"*": "deny", <granted>: "allow"}`. Because the wildcard deny is the
default, this is a fail-closed **allowlist** — no catalog enumeration, no superset caveat: a skill
missed by any walk (alternate discovery dirs like `.agents/skills/`, a skill a Write-granted model
plants mid-session, opencode's built-in `customize-opencode`, host globals) is denied by default. A
denied skill is hidden from `<available_skills>` AND rejected on invocation with a clean tool error.
Three hard-won placement facts, all pinned in unit tests: the map must sit at **agent level**
(top-level `permission.skill` validates but is neutralized by a system-appended trailing
`skill/*/allow` rule — the compiled rule list is last-match-wins); the `"*": "deny"` key must be
**inserted first** (key order is rule order); and rule keys match the skill's frontmatter `name`
(identical to the dir name for well-formed skills — a mismatch stays denied, never widened). Two
deliberate deviations from claude: `Skill` with an **omitted** allowlist (= "all project skills" on
claude) DECLINES on opencode — "all" is inexpressible without also allowing built-ins past the
repo-scoped intent — and a granted name containing `*` declines because opencode treats rule keys
as patterns.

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
foreign keys on) — still zero package dependencies. SQLite is used here *deliberately* where JSON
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
gate. `yarn admin set-role/remove-role/list-roles` covers the same operations
operator-side.

**Every role carries an admin-supplied zone-of-responsibility description.** A role name alone
("design") forces the model to guess ownership; the description ("owns UI/UX, element placement,
interface copy") is what actually routes `ask_stakeholders`. It is stored per **(team, role)** —
not per holder, so it survives holder churn — in the `role_descriptions` table, and rendered into
the Stakeholder-roles prompt section as `- design: @marta — owns: …`. The assigning admin is the
source: when a role with no description on file is being assigned, the model is instructed to ask
the admin what the role owns *before* emitting the op, and the daemon **rejects** a first-time
`role_set` without a `description` (prompt guidance backed by enforcement, same pattern as every
other gate). Re-adding a holder to a described role needs no description; providing one updates
it. The text is admin-authored but model-relayed, so it gets the same neutralization as question
text (whitespace collapse, 500-char cap, `@channel` defang). The CLI mirrors the rule:
`set-role <team> <user> <role> <description…>` is required for a new role, and `list-roles`
prints descriptions.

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

### Attachments and the scoped Read grant (`src/attachments.ts`)

Attachments are the one deliberate, narrow relaxation of "the LLM gets no tools": when a
prompt-visible post carries files, the **daemon** (never the model) downloads them via
`GET /files/{id}` — reachable only for channels the bot already belongs to, i.e. exactly the posts
it already reads — into `DATA_DIR/attachments/<threadKey>/`, and the claude backend adds
`--tools Read --allowedTools "Read(//<that dir>/**)" --permission-mode dontAsk
--setting-sources project` so the model can open **only that thread's files** (text, images,
PDFs — verified live on claude; opencode PDF delivery is verified separately with
`openai/gpt-5.6-terra`). `--setting-sources project` is on EVERY tool-granting call,
not only workspace ones: without it the daemon host's personal `~/.claude/settings.json` applies,
and a host-level `permissions.allow: ["Read"]` would pre-approve every path under dontAsk (allow
rules union — the scoped rule only adds, never restricts); the attachment-only cwd is the empty
`DATA_DIR/claude-cwd`, so "project" resolves to no settings at all. Everything else stays denied;
a turn without attachments keeps the byte-identical tool-less argv. On-disk
names are daemon-derived (`<fileId><sanitized ext>`) so a hostile filename (`../../x`) can never
influence the path; the original name appears only as a transcript label
(`[attachment: name → /path]`). Per-file size (`ATTACHMENT_MAX_MB`, default 10; checked against
metadata pre-download, against Content-Length before buffering, and against actual bytes after)
and per-turn fresh-download count (`ATTACHMENT_MAX_FILES`, default 8, newest posts first) caps
bound cost — the count budget is shared across every context build of the SAME turn (a turn can
build up to three times: initial, resume-error rebuild, read_channel follow-up), so an in-turn
rebuild can never multiply the cap — and every capped/failed file gets an explicit transcript
note naming the reason, never a silent drop. Downloads are tmp+rename; a failed write removes its
own tmp, and `.tmp` leftovers from a crash are ignored when deciding whether a thread dir still
"has attachments". File
content is semi-trusted user data exactly like message text (the prompt says so); prompt injection
via a file lands in the same bounded op-validation ceiling as any channel message. Thread dirs age
out on the same 30-day idle TTL as sessions/thread state (each turn that touches the dir bumps its
mtime up front — before the awaited downloads — so the daily prune can never race a live fetch on
a long-idle thread). On the opencode backend the same downloaded files are delivered by a
different mechanism: the adapter attaches them to the message (`-f <path>`, prompt on stdin)
instead of granting a Read tool — the model receives file content directly, with no tool at all.
Resumed delta turns only attach files the session hasn't seen yet (an in-memory per-session set;
after a daemon restart the next turn re-attaches everything once — duplicated context, never lost
files), and the attachments hint text is backend-specific (`Backend.attachmentsHint`) so the
prompt never promises a Read tool opencode doesn't have.

**Workspace interaction (fail-closed, claude only).** On the claude backend a workspace-bound
channel gets the attachments Read grant only when `Read` is already inside the channel's
operator-granted tool set: adding `Read` to `--tools` on a call whose ceiling never approved it
would be a ceiling bypass, and the bound repo's own project settings (loaded via
`--setting-sources project`) could then widen Read's scope beyond the attachments dir. In a
Read-less claude workspace channel attachments simply keep filename-only labels (`bot.ts`'s
`attachmentsAllowed`; `buildClaudeArgv` enforces the same rule as defense-in-depth). The gate is
per-backend (`Backend.attachmentsViaReadGrant`): opencode pushes files into the message (`-f`)
with no tool grant involved, so its workspace channels keep attachments regardless of the tool
set — a `[Write,Bash]` opencode channel still sees uploads.
The check runs against the SAME resolved-workspace snapshot the backend call uses (deliver() takes
one snapshot and hands it into the context build) — re-resolving from disk mid-turn raced
concurrent `workspace_set`/`workspace_clear` writes, letting the transcript promise readable files
while the argv dropped the grant.

**Verified-live permission-rule landmine**: in `--allowedTools` path rules, `Read(/abs/path/**)`
with a SINGLE leading slash is treated as *project-relative* and silently matches nothing (every
read denied); an absolute filesystem path needs the `//` prefix — `Read(//abs/path/**)`. Pinned by
a unit test on `buildClaudeArgv`. Related: the scoped rule is comma-joined into one
`--allowedTools` value and paren-delimited, so a DATA_DIR path containing `,`/`(`/`)` would
silently split into deny-everything garbage — `buildClaudeArgv` throws an explicit error for such
paths instead.

### Backends

1. **`claude`** (default): `claude -p --output-format json --json-schema <schema> --tools ""
   --model $CLAUDE_MODEL --system-prompt <…>` — runs on the Claude Code
   **subscription** (OAuth token / keychain), no API-key billing. Cheap models (Haiku) for E2E.
   Plus exactly one of: `--session-id <uuid>` (new thread session) / `--resume <uuid>` (later
   turns) / `--no-session-persistence` (sessions disabled, and all intro/routine calls).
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
2. **`opencode`**: `OPENCODE_CONFIG=<per-call config> opencode run --format json --agent
   chat --model openai/gpt-5.6-terra [--variant <level>] [--session <ses_id>] [-f <attachment>]…` with the user
   prompt on stdin, authenticated once via `opencode auth login --provider openai` (OpenAI OAuth /
   ChatGPT plan). Selected with `BACKEND=opencode`. The daemon authors a fresh config file per
   call defining a primary agent whose `prompt` is the system prompt (out-of-band — resumed
   sessions never accumulate it as conversation content) and whose `tools` map is `{"*": false}`,
   with top-level `permission` denies as defense-in-depth. Every tool-less call runs in an
   isolated cwd (`DATA_DIR/opencode-cwd`, a real git repo so opencode's project-config walk-up
   stops there). **Workspace (tool-using) channels run in a stripped, isolated git worktree of
   the bound repo** — see "opencode workspaces via project-config/worktree isolation" below. Only grants
   opencode can't express safely (scoped `Bash`, MCP, `Skill` without an explicit skills
   allowlist, a root that isn't a git-repo toplevel) decline — at `workspace_set` time
   (`Backend.validateWorkspaceGrant`, so a fresh unrunnable grant is never persisted — closing the
   set-time wedge; post-bind drift can still wedge a channel, CLI-recoverable via
   `clear-channel-workspace`) and again at call time.

   **The system prompt is interpolation-neutralized before it enters the config**: opencode
   expands `{file:/path}` and `{env:VAR}` tokens inside an agent `prompt` (verified live), and the
   system prompt carries chat-settable memory/task/question text, so `neutralizeConfigInterpolation`
   breaks those token shapes (`{file:` → `{ file:`) — otherwise a `memory_add` of
   `{file:~/.ssh/id_rsa}` would exfiltrate a host file into a reply. Ordinary JSON braces in the
   schema examples are untouched.

   **opencode workspaces via project-config/worktree isolation** (`src/backend/opencode-workspace.ts`):
   opencode discovers and DEEP-MERGES a project `opencode.json` / `.opencode/` (and auto-loads
   `.opencode/plugin/*.ts`) by walking up from the run cwd to the nearest git root, and project
   config **outranks** the daemon's `OPENCODE_CONFIG` (verified live 1.17.18 — neither `--pure` nor
   `XDG_CONFIG_HOME` disables it). The claude backend's ceiling lives on the argv
   (`--tools`/`--allowedTools`, which project settings can't widen); opencode has no argv-level
   equivalent. So each opencode workspace call runs in a **stripped git worktree** of the bound repo
   (`DATA_DIR/opencode-worktrees/<hash>`, detached at HEAD, reused per repo): its own `.git` stops
   opencode's config walk-up (verified even nested inside another git repo), and
   `opencode.json`/`opencode.jsonc`/`.opencode`/`AGENTS.md` are removed and re-verified before every
   spawn — so no committed-or-planted config re-enables tools and no plugin auto-executes. Tracked
   strip entries are first marked `skip-worktree`, so a repo that COMMITS `AGENTS.md`/`opencode.json`
   never shows the strip as a `deleted:` the model's own `git add -A && git commit` would stage
   (merging that would silently remove real files). The daemon's own Git bookkeeping treats the
   repository's Git config as untrusted too: every helper removes `BOT_TOKEN`, `.env`-sourced keys,
   and ambient `GIT_*`; ignores global/system config; disables hooks, fsmonitor, recursive
   submodules, and auto-maintenance; then discovers and neutralizes every configured
   clean/smudge/process filter at command scope. Filter discovery or override failure declines the
   operation instead of spawning Git unsafely. A CLEAN reused worktree is re-detached at the
   repo's current HEAD whenever it is strictly behind OR a prior turn's own `git checkout` left it
   parked on a branch — the branch ref keeps those commits reachable, and without the re-detach
   every later turn on the repo silently answers from that branch instead of the repo tip (found
   live: a "test count on main" question answered from an unmerged feature branch created two
   turns earlier). Only a detached HEAD carrying commits no ref knows stays put — it is the sole
   pointer to that work, and moving it would orphan them; uncommitted model work is likewise never
   clobbered. When the re-detach displaces a branch, the turn's prompt gets a daemon-authored
   `[workspace note: …]` naming it — a resumed session whose context says "I am on feature/x"
   would otherwise silently edit the repo-tip tree, splitting the work across divergent lines. One operational footgun is surfaced as a WARNING on the `workspace_set` confirmation
   (never a decline): a bound repo whose remote URL is a RELATIVE path (`../origin.git`) — git
   resolves those against the process cwd, so pushes succeed from the repo itself but fail from
   the isolation worktree (`findRelativeRemotes`; read-only channels are unaffected, hence warn
   not block). This isolation prevents project configuration from overriding the daemon's
   per-call tool policy and provides a deterministic working tree; it is **not an OS filesystem
   sandbox**. If `Bash` is granted, the model can leave the worktree and access anything the
   daemon's OS account can access. The bound root must be the
   repo **toplevel** (a subdir root would check out — and expose — the entire repository; claude
   confines the same grant to the subdir, so subdir roots are claude-only). A second
   axis matters: opencode resolves TOOL file operations from the **`PWD` env var**, not `getcwd()`
   (verified live — a bound channel's `git checkout -b`/commit escaped to the daemon's own repo
   before this was found), so every spawn pins `env.PWD` to the worktree (`buildOpencodeEnv`,
   unit-pinned). Commits share the repo's ref store, so the auto-close activity peek still detects
   them — including a default detached-HEAD `git commit`, via the `git worktree list` HEAD axis of
   the snapshot (`src/git.ts`). Per-channel skills ARE supported: `Skill` + an explicit skills
   allowlist become the `skill` tool plus an agent-level `permission.skill` rule map (see
   "Per-channel skills" for the placement landmines). Grants opencode can't express safely (scoped
   `Bash(git *)`, MCP, `Skill` WITHOUT an explicit allowlist, a granted skill name containing `*`,
   a non-toplevel root) DECLINE explicitly — rejected at `workspace_set` time by the backend
   preflight and re-checked at call time, never a silent tool-less run.

   **Verified-live opencode landmines** (against opencode CLI `1.17.18`; same discipline as the
   claude list): (a) two concurrent processes on one data dir fail with exit 1 `database is
   locked` (single SQLite store) — the adapter serializes ALL calls through one queue; (b)
   `--session <id>` resume from a different cwd than the session's creating cwd HANGS instead of
   erroring — tool-less calls run under the one isolated cwd, workspace calls under the repo's
   deterministic worktree path (recorded as the session cwd, so a DATA_DIR move invalidates the
   record and rebuilds instead of hanging), and the subprocess timeout bounds any surprise; (c)
   `-f` is an array flag that swallows a positional message following it — the
   prompt rides stdin (also avoiding ARG_MAX for full transcripts); (d) a missing session errors
   cleanly (`Error: Session not found`, exit 1) and is classified as `SessionResumeError`; (e)
   redirecting `OPENCODE_DATA_DIR`/`XDG_DATA_HOME` relocates `auth.json` too, so OAuth credentials
   must be logged in under the same data dir the daemon uses (config resolves it absolute); (f)
   there is no create-with-chosen-id flag — session ids are CLI-minted and read back from the
   event stream (every LDJSON event carries `sessionID`), returned via `BackendResult.sessionId`;
   (g) the default (agent-less) `opencode run` executes bash/read tools without prompting, and a
   project `opencode.json` in cwd overrides the per-call config — the daemon-authored
   `tools: {"*": false}` agent config PLUS the isolated git-repo cwd are together what hold the
   tool-less trust boundary, verified live (no tool definitions offered, no tool events); a
   Bash-granted workspace turn is arbitrary shell as the daemon OS account — including the ability
   to read accessible host files and credentials — so both sibling-injection surfaces are re-guarded
   FAIL-CLOSED every spawn — the `opencode-cwd` `.git` walk-up barrier is re-asserted/recreated
   (`ensureToolLessBarrier`; a bare `.git` FILE doesn't count, so validity is
   `rev-parse --is-inside-work-tree`) and the pinned `HOME`/`XDG_CONFIG_HOME` (`DATA_DIR/opencode-home`,
   where opencode auto-executes `$HOME/.opencode/plugin`) is wiped AND re-verified empty
   (`wipeHomeIso` throws on any residue, so a plugin made un-deletable via `chflags`/`chmod` can't
   survive the wipe and auto-execute); (h) a
   TOP-LEVEL `permission.skill` map validates but does NOT enforce — the compiled permission list
   is evaluated last-match-wins and a system-appended trailing `skill/*/allow` rule lands after
   top-level config rules (a wildcard-denied skill ran anyway) — only AGENT-level placement
   enforces, and within the map the `"*": "deny"` key must be inserted FIRST (key order is rule
   order); (i) skills are discovered from `.opencode/skills/`, `.claude/skills/`, AND
   `.agents/skills/` (project, walking up to the git root — the worktree `.git` stops it) plus
   HOME/XDG globals (neutralized by the wiped-HOME pin) plus a BUILT-IN `customize-opencode`
   skill, and are keyed by frontmatter `name`, not directory name.

Both are subprocess adapters behind one `Backend` interface (`src/backend/types.ts`):
`complete({system, prompt, model, timeoutSec, workspace?, session?, attachmentsDir?}) → {reply,
ops[], modelUsed, sessionId?}` — the footer shows `modelUsed`, so what's displayed is always what
answered. The opencode backend requires `provider/model` ids; anything else (e.g. a bare Claude
model id from a thread override) throws an explicit error instead of substituting the configured
default. Children are spawned with `BOT_TOKEN` and every `.env`-sourced key scrubbed from the
inherited environment (`src/config.ts`'s `dotenvKeys` tracks exactly which keys `.env` supplied);
variables the operator exported in their own shell are preserved, since the CLI needs
`HOME`/`PATH`. This prevents direct inherited-variable exposure only. It is not filesystem
isolation: a Bash-granted workspace can read `.env` itself, backend auth stores, SSH keys, or any
other credential file accessible to the daemon's OS account.

### Named model presets (`src/presets.ts`)

An admin binds a short name to a model and/or a `CallParams` bundle (`variant`, `reasoningEffort`,
`textVerbosity` — enum-locked; `temperature`, `top_p` — finite [0,1]); anyone can then invoke it
for a SINGLE message by starting the message with `@<name>` (optionally after the bot's own
mention). Registry: `DATA_DIR/presets.json` (WorkspaceStore pattern — fresh read per use, atomic
rewrite, malformed rows dropped; daemon and `yarn admin set-preset`/`remove-preset`/`list-presets`
both write). Capped at `MAX_PRESETS` (20) with 500-char, collapse/cap/defanged descriptions —
the same injection bounds as role descriptions, since every row renders into every system prompt's
"Model presets" section.

Trust shape, in the established tiers:

- **Binding is admin-gated** (`preset_set`/`preset_remove` in ops.ts): live `getUserFresh` +
  `system_admin` re-check of the real requester, exactly like `workspace_set`/`role_set`; the
  stored model is the RESOLVED `ALLOWED_MODELS` id, and params are rejected outright on a backend
  whose `Backend.supportsCallParams` is false (claude). Reserved names (`chat`, opencode's
  built-in agents) and the bot's own username never bind. A name colliding with a real Mattermost
  username binds with a visible warning (advisory lookup, never authorization).
- **Referencing is a daemon parse, never an op**: `findPresetReference` (bot.ts) matches only a
  LEADING `@<name>` token — a mid-sentence "as @grok-hard said…" can never hijack the turn — and
  `resolvePresetForUse` re-validates the row at use time (allowlist membership, param shape,
  backend support). Any failure patches the placeholder with an explicit `❌ @name: reason` and
  makes ZERO backend calls — never a silent fallback to the default model (the F1 no-substitution
  invariant). Nothing is written to thread state; the next message reverts. `@chat` is built in:
  the configured default model, params-less — a one-message escape from a thread override.
  Scope note: only names in the LIVE registry (∪ `@chat`) are references at all — a REMOVED
  preset's leading token is an ordinary mention token again and the turn runs normally (a leading
  `@name` may be a human teammate; unknown names must never decline). The ❌ "no preset named"
  reason covers the narrow parse→resolve race, not removed-then-referenced names; the footer's
  model line is the observability for that case (verified live, e2e 135).
- **Enactment re-validates a third time at the spawn layer**: the opencode builders re-check every
  value (an unvalidated variant like `-f` would be yargs-parsed as a flag; `Infinity`
  JSON-serializes to `null`) and the preset name must be `normalizePresetName`-shaped because it
  becomes BOTH the per-call config's sole agent key and the `--agent` argv value — one local
  computes both, since drift between them would run opencode's default full-tool `build` agent.
  `variant` rides `--variant`; `temperature`/`top_p`/`reasoningEffort`/`textVerbosity` are
  agent-level config passthrough (agent config overrides per-model provider options — opencode
  docs). `ClaudeBackend.complete` throws on any non-empty params as the hand-edited-store
  backstop. The reply footer appends `· @<preset>[ · variant:<v>]` so every parameter-affected
  turn is observable in-channel.

The default opencode agent (and built-in preset name) is `chat`; a preset turn runs as its own
agent name for that call. Resumed sessions accept per-invocation flag changes on BOTH backends:
claude `--model`/`--tools`/`--system-prompt` (verified live), and opencode `--agent`/`--variant`/
agent-config params — a session created under agent `chat` resumed cleanly as `grok-hard` and
back, keeping full context across the round trip (verified live 1.17.18, e2e 136, 2026-07-16), so
preset turns stay on the thread's session. Provider-layer asymmetry worth knowing when binding
params (verified live, e2e 138): a `reasoningEffort` level the model doesn't support fails
EXPLICITLY (provider 400 → the daemon's ❌ reply), but a `--variant` NAME outside the model's
variant catalog is SILENTLY IGNORED by opencode (exit 0, default effort, footer still names the
requested variant) — operators who need loud failure should bind `reasoningEffort`, not `variant`.

### Session model: thread = resumable CLI session, thread transcript = source of truth

Each thread keeps one persistent backend CLI session (`src/sessions.ts`, both backends,
`SESSIONS_ENABLED=true` by default). The registry `DATA_DIR/sessions.json` maps thread rootId →
`{sessionId, cwd, watermark}`; the conversation itself lives in the CLI's own storage on the
daemon host — claude: jsonl under `~/.claude/projects/<cwd-slug>/<sessionId>.jsonl`; opencode: its
SQLite store under `~/.local/share/opencode/` or `OPENCODE_DATA_DIR` (an operator privacy point:
channel content persists there. On claude, `SESSIONS_ENABLED=false` avoids it entirely
(`--no-session-persistence`) and its own `cleanupPeriodDays` GC ages jsonl out. On opencode there
is no such flag — even stateless calls write an orphan session into the store — so only wiping the
store (or opencode's own retention) clears it). The registry is backend-neutral (`sessionId` is an
opaque string); the id lifecycle differs per backend as described below.

- **First turn in a thread**: full transcript (same shape as the stateless mode) into a NEW
  session — claude: via `--session-id <daemon-minted uuid>`; opencode: the CLI mints its own
  `ses_…` id, which the adapter reads back off the event stream and returns via
  `BackendResult.sessionId` (bot.ts persists the reported id over the daemon-minted one).
- **Later turns**: `--resume <uuid>` (claude) / `--session <ses_id>` (opencode) + only the posts
  past the stored watermark (`create_at`
  high-water mark + the post ids tied at that exact ms, so a same-millisecond post is neither
  dropped nor duplicated). The bot's own posts are excluded from deltas — its replies are already
  the session's assistant turns — with ONE exception: post ids queued in the record's
  `pendingReplay` (see the read_channel bullet below) are force-included once. After all
  force-inclusions (the trigger post, replays) the delta is re-sorted chronologically — a
  queued-behind turn's trigger can be OLDER than other delta posts, and appending it unsorted
  presented it as the latest message. The system prompt is re-sent fresh every call
  (memory/instructions may have changed; flags are per-invocation on resume — verified live,
  including a model switch mid-session and granting Read on a session created tool-less). On
  opencode the fresh system prompt travels as the per-call agent config's `prompt`, never inside
  the user message — prepending it there would accumulate a copy into the session's conversation
  history on every resumed turn.
- **Edited/deleted posts stay stale in the session — deliberately.** The reference semantics are
  Claude Tag's own: *"edits never change what Claude already saw"*. Session mode is the CANON for
  this behavior; the stateless mode's full re-read happening to pick up edits was the deviation,
  not the norm. Real edit detection (tracking `edit_at`, re-including edited posts, signaling
  deletions) would be a parity-breaking feature, not a fix, and is deliberately out of scope.
- **The thread stays the source of truth.** Any session-shaped failure — the CLI GC'd the jsonl,
  `DATA_DIR` moved, an id collision (claude: "No conversation found with session ID …" / "Session
  ID … is already in use", classified as `SessionResumeError` whether they arrive as exit-1 stderr
  OR as an `is_error` JSON envelope on exit 0; opencode: "Session not found", exit 1) — triggers
  exactly ONE rebuild: full transcript into a fresh session, same turn, invisible to the user.
  Losing session state costs one rebuild, never a failed turn and never lost thread data.
- **Sessions are cwd-scoped** (verified live: claude's `--resume` only finds sessions created
  under the same cwd slug; opencode's `--session` from a foreign cwd HANGS rather than erroring),
  so the record stores the effective cwd (`DATA_DIR/claude-cwd` / `DATA_DIR/opencode-cwd`, or the
  workspace root for a workspace-bound channel) and a cwd change — e.g. a workspace rebind —
  invalidates the record up front rather than wasting a doomed spawn.
- The watermark is persisted immediately after the backend call succeeds (before op enactment and
  the placeholder patch) — at that point the delta already lives inside the session file. The
  flip side is the **undelivered-reply invalidation rule**: if anything AFTER that persist fails
  (op enactment, the read_channel follow-up, the placeholder patch), the session now holds an
  assistant turn the user never received, and the daemon's ❌ post is bot-authored — excluded from
  every future delta — so the model could never learn its answer was lost ("as I said above…"
  about a reply nobody saw). deliver() therefore DELETES the record in its catch; the next turn
  rebuilds the full context from the thread, which honestly lacks the reply. One rule covers every
  IN-PROCESS failure of this shape. Residual, accepted gap: an uncatchable daemon death
  (SIGKILL/OOM/power loss) inside the persist→sink window skips the catch, so the surviving
  record resumes a session holding an assistant turn nobody received — bounded to that one crash
  turn, and symmetric for a crash between a read_channel sink and its replay mark (the delivered
  answer is then never replayed; the replay write itself is best-effort by design, since after a
  successful delivery a bookkeeping failure must not re-declare the turn failed).
- The `read_channel` one-hop follow-up is deliberately a **stateless one-off call, never a resume**:
  resuming would bake the fetched channel's transcript into this thread's durable session context,
  where later turns could surface it to participants who were never membership-checked against
  that channel (only the original requester is — see the trust-boundary section). Since a session
  turn's prompt was only a delta, the follow-up rebuilds the full transcript for standalone
  context. The seam this opens — the session's assistant turn is only the pre-fetch "checking…"
  reply, while the REAL answer was posted by the stateless follow-up — is reconciled by **replay**:
  after a successful delivery the delivered post's id is stored on the record (`pendingReplay`),
  and the next delta force-includes that post (the bot's own public reply, labeled "(you)") so the
  session catches up with what the thread actually saw. Privacy holds: only the bot's delivered
  reply is replayed, never the fetched channel's transcript. Intros and routines have no thread
  continuity and stay stateless, as does everything when `SESSIONS_ENABLED=false` — that mode
  re-reads the full thread every turn, exactly the old behavior. On claude, stateless means
  `--no-session-persistence` (nothing accumulates on disk); opencode has no such flag, so a
  stateless call leaves an orphan session in opencode's own store — the daemon never resumes an id
  it didn't record, so this is a storage residue (bounded by opencode's retention), not a
  correctness or context-leak issue.
- Delta caveat: a delta fetch is bounded to the newest `THREAD_WINDOW` posts (the server's
  `fromPost` pagination is broken — see "Mattermost specifics"), so if a thread accumulates more
  than that between two bot turns, the overflow never reaches the session. This mirrors the
  full-transcript mode's existing window cap; both are the same documented trade-off.
- Registry entries idle >30 days are pruned (same TTL as thread state; the CLI's own GC runs on
  the same default), and every record is shape-validated at load — a malformed record (older
  build, partial write) is dropped there, never allowed to throw inside the delta build on every
  turn where nothing would ever clear it.

Every turn still re-reads the thread from Mattermost and the channel memory — the session is a
context-continuity and cost optimization, not a second source of truth. Durable state on disk
(`DATA_DIR`): joined threads (with a `lastActivity` timestamp; entries idle >30 days are pruned),
model overrides, quiet flags, memory entries, routines, session registry (all JSON), per-thread
attachment files, plus the stakeholder layer's roles, tasks, and pending questions/decisions in
`stakeholders.db` (SQLite — see the stakeholder-layer section). Nothing else persists.

Work is **serialized per thread** (keyed promise chains): two triggers in the same thread can never
produce overlapping responses, duplicate placeholders, or a live placeholder leaking into the next
transcript — and, with sessions, never two concurrent writers of one CLI session file.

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
  `POST /api/v4/posts` with `root_id`; in-place edit: `PUT /api/v4/posts/{id}/patch`. Session
  delta turns fetch with `direction=up` (root + newest N) instead, since only posts past the
  watermark matter there.
- Attachments: post metadata carries `metadata.files[]` (`id`, `name`, `size`, `mime_type`,
  `extension`); `GET /api/v4/files/{id}` returns the raw bytes with the bot token — only for
  channels the bot is a member of, i.e. exactly the posts it already receives.
- Mattermost server image is amd64-only → compose pins `platform: linux/amd64` (Rosetta under
  colima on Apple Silicon).

## Testing

- **Unit** (`node --test`): cron parser, mention detection, op validation, transcript formatting,
  memory store, project store (roles/tasks/questions in a temp SQLite db), stakeholder-op
  validation against the fake Mattermost client (admin gate, role-holder attribution, caps),
  session store + watermark helpers, attachment download/caps/sanitization, session/attachment
  argv building (`buildClaudeArgv` incl. the byte-identical default path), and the full
  create→delta-resume→lost-session-rebuild flow through `deliver()` with fakes.
- **E2E** (`e2e/`): drive the real Mattermost web UI with **playwright-cli** against the Docker
  stack, bot on **claude-haiku-4-5** (cheap): mention→reply, thread follow-up without mention, DM,
  memory add/list, model switch + footer check, quiet mode, first-join intro, error path,
  stakeholder flows (role assignment by admin vs non-admin, ask→answer→auto-resume, override,
  cross-channel task relevance, injection attempts on roles/answers), session continuity
  (follow-up remembers earlier turns without re-reading; delete the session jsonl mid-thread →
  next turn still answers via the rebuild), attachments (upload text/image → bot reads content;
  oversized file → explicit note). Additionally, the backend session+attachment path was verified
  live against `claude` 2.1.207 outside Mattermost (create with a Read grant → resume recalls the
  file's content → missing-session resume classifies as `SessionResumeError`), and PDF delivery was
  verified through opencode `1.17.18` on `openai/gpt-5.6-terra`.
