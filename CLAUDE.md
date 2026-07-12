# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**Stakeholders Tag** — a self-hosted Mattermost bot reimplementing the working model of Anthropic's Claude Tag (`@Claude` for Slack), powered by headless `claude -p` calls on a Claude Code subscription. `docs/DESIGN.md` is the authoritative feature-mapping and architecture doc — read it before structural changes.

## Commands

```bash
npm test                      # unit tests (node --test, zero deps)
node --test src/ops.test.ts   # run a single test file
node --test --test-name-pattern "cron" 'src/**/*.test.ts'   # filter by test name
npm run typecheck             # strict tsc --noEmit; pulls typescript + @types/node via --no-save (stays zero-dep)

npm start                     # run the bot daemon (equivalent: scripts/dev.sh)
npm run admin -- <command>    # operator CLI: admin.json (show, set-policy, allow-channel,
                              #   set-global-instructions, set-channel-workspace, audit, ...)
                              #   + stakeholder commands (set-role, remove-role, list-roles, list-tasks)

scripts/mattermost-up.sh      # Docker Mattermost stack + provision team/users/bot into .env
scripts/mattermost-down.sh    # add --wipe to delete volumes for a fresh stack
scripts/skill-worktree.sh     # build a skill-pruned git worktree for hard per-channel skill isolation
```

There is no build step and no lint script. Node **≥ 22.18** (or ≥ 23.6) runs `.ts` files directly via native, unflagged type stripping — earlier 22.x needs `--experimental-strip-types`, so the `engines` floor is `^22.18.0 || >=23.6.0`. `tsconfig.json` (strict, `noEmit`) is enforced by `npm run typecheck` (needs TypeScript ≥ 5.8 for `erasableSyntaxOnly`).

Re-running `mattermost-up.sh`/`provision.sh` regenerates `BOT_TOKEN` and rewrites `.env` — restart a running daemon afterward.

CI (`.github/workflows/ci.yml`) runs only unit tests (Node 22.18.0 + 24.x matrix) and typecheck. E2E is never in CI: it's manual playwright-cli/REST scenarios against the real Docker stack with the bot on Haiku — definitions and pass criteria in `e2e/README.md`, dated run records in `e2e/RESULTS.md` (scenario numbers collide across run sections; match by run heading). The full env-var surface is `loadConfig()` in `src/config.ts` — `.env.example` is not exhaustive (it omits `WORKSPACE_ALLOWED_SKILLS`, `NUDGE_AFTER_MINUTES`).

## Hard constraints (PRs violating these get rejected — see CONTRIBUTING.md)

- **Zero npm dependencies**, runtime *and* dev. Deliberate. Do not add any (the database need is covered by Node's built-in `node:sqlite`).
- **Erasable TypeScript syntax only** (`erasableSyntaxOnly: true`): no `enum`, no parameter-property shorthand, no namespaces — nothing that requires real JS emission beyond type stripping.
- **Relative imports must include the explicit `.ts` extension** (`import { x } from "./foo.ts"`).
- Unit tests are colocated: `src/foo.ts` → `src/foo.test.ts`.

## Architecture

Event flow: `ws.ts` (WebSocket client, reconnect w/ backoff + hello watchdog) → `bot.ts` (orchestrator: respond-policy → build context (full or session-delta; download attachments) → call backend (create/resume the thread's CLI session) → enact ops → patch placeholder) → `prompt.ts` (system prompt + transcript + the `{reply, ops[]}` JSON output schema) → `backend/claude.ts` or `backend/opencode.ts` (subprocess adapters behind the `Backend` interface in `backend/types.ts`) → `ops.ts` (validate and enact the model's emitted ops) → `project.ts` (stakeholder layer store), with `sessions.ts` (per-thread session registry) and `attachments.ts` (per-thread downloaded files for the scoped Read grant) feeding the context build.

**The trust boundary is the load-bearing design decision.** The LLM gets no tools, shell, or credentials by default (`claude -p --tools ""`); it returns JSON `{reply, ops[]}` and the daemon validates/enacts ops itself. There are three distinct trust tiers — do not blur them:

1. **Chat-settable ops** (`ops.ts`): memory, model switching, routines, quiet mode, `read_channel`, project tasks (`task_create`/`task_update`), and stakeholder Q&A (`ask_stakeholders`/`record_answer`/`questions_override`). Model emits intent; daemon validates against ground truth (model allowlist, cron syntax, live channel-membership lookups, the role registry) and enacts. Prompt injection is bounded: at worst a bad reply, a rejected op, or capped durable-state spam (`MAX_PENDING_PER_THREAD`/`MAX_ACTIVE_TASKS` etc. — constants in `project.ts`, enforced in `ops.ts`; model-authored question text is length-capped and `@channel`/`@all`/`@here`-defanged before entering daemon-authored posts).
2. **`admin.json`** (`admin.ts` / `admin-cli.ts`): channel/team allowlisting and global/per-channel system-prompt instructions. **Deliberately NOT an op** — there is no `admin_*` op in the schema and no code path from channel content to this store. CLI/hand-edit only (edits apply live: the store is re-read from disk on every `get()`). The `CHANNEL_POLICY`/`ALLOWED_CHANNELS`/`ALLOWED_TEAMS`/`GLOBAL_INSTRUCTIONS` env vars only seed `admin.json` on first run; ignored once it exists.
3. **Admin-gated ops — workspaces and stakeholder roles**: `workspace_set`/`workspace_clear`/`role_set`/`role_remove` ARE ops, but enactment re-fetches the *real* triggering user's Mattermost roles via the cache-bypassing `getUserFresh` (never the lifetime-cached `getUser`) and requires live `system_admin` — never trust what the model's JSON claims. Workspaces (`workspace.ts`) are the one exception to "no tools": a channel bound to one operator-approved directory with a granted tool/MCP/skill subset runs real Claude Code. Everything is capped by the operator ceiling — `WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/`WORKSPACE_ALLOWED_SKILLS` (env-only, restart-required) plus `WORKSPACE_MCP_CATALOG_FILE` (re-read live on every use) — and revalidated on every call: shrinking the ceiling silently reverts channels to tool-less, never errors. `ceilingFromConfig` in `workspace.ts` is the single ceiling definition shared by daemon and CLI — add new ceiling fields there only. Workspace-enabled calls use `--setting-sources project --permission-mode dontAsk` plus `--settings` JSON (`disableBundledSkills: true` + `skillOverrides: {name: "off"}` for every catalog skill not granted) so the host's personal Claude config and skills never leak in.

### Stakeholder layer (`project.ts`)

Project = Mattermost team (keyed by `team_id`): admin-assigned stakeholder roles, an ordered task list, and durable decision questions (ask → pending → answered/overridden) shared across all the team's channels. Each role carries an admin-supplied **zone-of-responsibility description** (per team+role in `role_descriptions`, holder-independent) that routes `ask_stakeholders`; a first-time `role_set` without one is REJECTED by the daemon — the model is instructed to ask the assigning admin what the role owns first (CLI `set-role` enforces the same; description text gets the question-text neutralization: collapse/cap/defang). Stored in `DATA_DIR/stakeholders.db` via `node:sqlite` (WAL) — **the one deliberate non-JSON store**, because the daemon and admin CLI write concurrently. The layer is entirely absent in DMs/group messages (`team_id === ""`): no prompt sections, and every project op declines explicitly — both halves must stay in sync. Attribution is always ground truth: `record_answer` only counts from the real account holding the role; `questions_override` ("proceed anyway") only from each question's own asker. The "⏳ Waiting on" block and the once-ever-per-question nudge (`NUDGE_AFTER_MINUTES`, 0 disables; atomic `claimNudge` before posting) are daemon-authored from the durable store, never from model text.

### Other invariants worth knowing

- **Thread = resumable CLI session; the thread transcript stays the source of truth** (`sessions.ts`, claude backend only, `SESSIONS_ENABLED=true` default): first turn creates a session (`--session-id <daemon uuid>`, full transcript), later turns `--resume` it sending only posts past the stored watermark (`lastSentCreateAt` + same-ms id ties; bot's own posts excluded — they're the session's assistant turns). Any `SessionResumeError` (CLI lost the jsonl / id collision) triggers exactly ONE full-transcript rebuild in a fresh uuid, same turn. Records are cwd-scoped (resume only works under the creating cwd — a workspace rebind invalidates), pruned after 30 idle days, and the watermark persists immediately after the backend call (before ops/sink) so a later same-turn failure can't resend the delta; resumed turns MERGE watermarks (`mergeWatermarks` — later wins, ties union) so an empty-delta turn can never regress the mark. The `read_channel` follow-up is deliberately a stateless one-off (full rebuilt transcript, no `--resume`) so another channel's fetched content never becomes durable session context. Intros/routines and the opencode backend stay stateless (`--no-session-persistence`); `SESSIONS_ENABLED=false` restores stateless-per-turn everywhere. The system prompt is re-sent fresh on every call either way. Privacy: session jsonl (thread content) lives under the daemon host's `~/.claude/projects/`.
- **Attachments** (`attachments.ts`, claude backend only, `ATTACHMENTS_ENABLED=true` default): the daemon downloads prompt-visible posts' files to `DATA_DIR/attachments/<threadKey>/` (names daemon-derived from the file id — user filenames never touch the path; the dir is always `resolve`d absolute because the Read rule and labels resolve against the SUBPROCESS cwd) and the backend grants `--tools Read --allowedTools "Read(//<dir>/**)" --permission-mode dontAsk` scoped to exactly that dir; images and PDFs work. Delta turns without new files keep the grant while the thread dir holds earlier downloads (`existingAttachmentsDir`, which also bumps the prune-clock mtime). Caps (`ATTACHMENT_MAX_MB` per file, `ATTACHMENT_MAX_FILES` fresh downloads per turn) produce explicit per-file transcript notes, never silent drops. **Workspace channels get the grant only when the workspace grant already includes bare `Read`** (else the repo's project settings could widen it — fail closed, filename-only labels; enforced in `bot.ts` AND `buildClaudeArgv`). A turn with no readable attachment keeps the byte-identical tool-less argv.
- **Stateless fallback invariant**: every turn still re-reads the thread from Mattermost (source of truth) and channel memory; sessions are a continuity/cost optimization, never a second source of truth. Durable state under `DATA_DIR`: `state.json`, `routines.json`, `admin.json`, `workspaces.json`, `sessions.json`, `memory/<channelId>.json` (all JSON via atomic tmp+rename), `attachments/<threadKey>/` files, plus `stakeholders.db`.
- **Per-thread serialization**: work is keyed promise chains (`queue.ts`, key = thread rootId) — two triggers in one thread can never overlap or leak a live placeholder into the next transcript. Thread state is read *inside* the queued task, not at enqueue time.
- **One respond-policy predicate**: `Bot.wouldTrigger` (DM ‖ mention ‖ (joined ∧ (¬quiet ∨ pending stakeholder questions))) is shared by live posts and reconnect catch-up so they can never diverge. Quiet mode is deliberately overridden by pending stakeholder questions so answers can wake the bot.
- **Explicit errors, never silence**: every failure path posts a reply naming the reason. An unavailable model is declined, never silently substituted — the reply footer always names `modelUsed`. Don't add fallback/static responses; throw an explicit error instead.
- **`requesterId` is never model-supplied**: it's the triggering post's real author from the Mattermost event, and `''` for routine/intro deliveries — that emptiness is load-bearing (it makes `read_channel`, task/question ops, and all admin-gated ops fail closed for automated runs).
- **`read_channel` is doubly authorized and one-hop**: the target resolves only against the bot's own membership list (never raw `GET /channels/{id}`), the *requester* must also be a member (confused-deputy guard), and a successful read triggers exactly one follow-up backend call — further `read_channel` and byte-identical ops are dropped.
- Backend subprocesses are spawned with `BOT_TOKEN` **and every `.env`-sourced key** scrubbed from the environment (`dotenvKeys` in `config.ts`); shell-exported vars survive; a backend needing a scrubbed var re-injects it via `opts.env` after the scrub. The opencode backend requires `provider/model` ids, has no workspace support (declines explicitly), and prepends the system prompt into the user prompt.
- Edited posts (`post_edited`) never trigger; other bots' posts are filtered out.
- **Adding an op takes four synchronized edits**: the `Op` union + `RESPONSE_SCHEMA` + the `### Available ops` prose (all in `prompt.ts`) and an `enactOne` case (`ops.ts`) — plus `bot.ts` if it needs post-enactment behavior. `enactOps` is deliberately sequential (validation reads and store writes straddle awaits; parallelizing creates check-then-act races against the injection caps).

## Verified-live CLI landmines (do not "simplify" these — they hang, not error)

Against `claude` CLI 2.1.207 (documented in `docs/DESIGN.md` / `e2e/RESULTS.md`):

- Scoped patterns in `--tools` (e.g. `Bash(git *)`) hang the CLI. `buildClaudeArgv` (pure, exported from `backend/claude.ts` precisely so flag changes stay unit-testable) strips `(...)` for `--tools` while `--allowedTools` gets the full scoped strings — never pass the same list to both.
- There is no working per-skill CLI flag: `--allowedTools "Skill(x)"` ignores the name and `--disallowedTools "Skill(x)"` hangs. Per-channel skill gating must go through `skillOverrides` in `--settings`. That enforcement is a fail-open denylist (catalog − allowlist → "off"); `scripts/skill-worktree.sh` builds a physically pruned worktree when hard isolation is needed.
- `--permission-mode dontAsk` is unconditional on workspace calls — making it conditional on `tools.length > 0` was a real bug (MCP-only grants hung); a regression test in `claude.test.ts` pins it. Attachment-only calls (scoped Read grant) also always get dontAsk.
- Permission path rules: `Read(/abs/path/**)` with a SINGLE leading slash is project-relative and silently denies everything; an absolute path needs the `//` prefix (`Read(//abs/path/**)`). Pinned in `claude.test.ts`.
- Sessions (all verified live): `--resume <id>` finds sessions ONLY under the same cwd slug; reusing a `--session-id` is a hard error ("already in use") so every create mints a fresh UUID; a missing session errors cleanly ("No conversation found with session ID"), exit 1 — both messages are classified as `SessionResumeError` in `backend/claude.ts`. Flags (`--model`, `--tools`, `--system-prompt`) apply per invocation on resume — a session created tool-less on haiku can resume on sonnet with a Read grant and keep its context.
- Workspace `skills` is tri-state: `undefined` = operator ceiling applies, `[]` = explicitly no skills. The admin CLI distinguishes "5th arg absent" from "5th arg empty" for this reason.
