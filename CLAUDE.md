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
npm run admin -- <command>    # operator CLI for DATA_DIR/admin.json (show, set-policy, allow-channel, set-global-instructions, ...)

scripts/mattermost-up.sh      # Docker Mattermost stack + provision bot; prints BOT_TOKEN
scripts/mattermost-down.sh
```

There is no build step and no lint script. Node **≥ 22.18** (or ≥ 23.6) runs `.ts` files directly via native, unflagged type stripping — earlier 22.x needs `--experimental-strip-types`, so the `engines` floor is `^22.18.0 || >=23.6.0`. `tsconfig.json` (strict, `noEmit`) is enforced by `npm run typecheck` (needs TypeScript ≥ 5.8 for `erasableSyntaxOnly`).

E2E scenarios are manual/playwright-cli driven against the real Docker stack — see `e2e/README.md` for the scenario table; results are recorded in `e2e/RESULTS.md`.

## Hard constraints (PRs violating these get rejected — see CONTRIBUTING.md)

- **Zero npm dependencies**, runtime *and* dev. Deliberate. Do not add any.
- **Erasable TypeScript syntax only** (`erasableSyntaxOnly: true`): no `enum`, no parameter-property shorthand, no namespaces — nothing that requires real JS emission beyond type stripping.
- **Relative imports must include the explicit `.ts` extension** (`import { x } from "./foo.ts"`).
- Unit tests are colocated: `src/foo.ts` → `src/foo.test.ts`.

## Architecture

Event flow: `ws.ts` (WebSocket client, reconnect w/ backoff) → `bot.ts` (orchestrator: respond-policy → build context → call backend → enact ops) → `prompt.ts` (system prompt + transcript + JSON output schema) → `backend/claude.ts` or `backend/opencode.ts` (subprocess adapters behind the `Backend` interface in `backend/types.ts`) → `ops.ts` (validate and enact the model's emitted ops).

**The trust boundary is the load-bearing design decision.** The LLM gets no tools, shell, or credentials by default (`claude -p --tools ""`); it returns JSON `{reply, ops[]}` and the daemon validates/enacts ops itself. There are three distinct trust tiers — do not blur them:

1. **Chat-settable ops** (`ops.ts`): memory, model switching, routines, quiet mode, `read_channel`. Model emits intent; daemon validates against ground truth (model allowlist, cron syntax, live channel-membership lookups) and enacts. Prompt injection can at worst produce a bad reply or a rejected op.
2. **`admin.json`** (`admin.ts` / `admin-cli.ts`): channel/team allowlisting and global/per-channel system-prompt instructions. **Deliberately NOT an op** — there is no `admin_*` op in the schema and no code path from channel content to this store. CLI/hand-edit only. The `CHANNEL_POLICY`/`ALLOWED_CHANNELS`/`ALLOWED_TEAMS`/`GLOBAL_INSTRUCTIONS` env vars only seed `admin.json` on first run; ignored once it exists.
3. **Workspaces** (`workspace.ts`): the one exception to "no tools" — a channel bound to one operator-approved directory with a granted tool/MCP subset runs real Claude Code. `workspace_set`/`workspace_clear` ARE ops, but enactment re-fetches the *real* triggering user's Mattermost roles over the API and requires live `system_admin` — never trust what the model's JSON claims. Everything is additionally capped by the operator ceiling (`WORKSPACE_ROOTS`/`WORKSPACE_ALLOWED_TOOLS`/MCP catalog file — env/file-only, restart-required), revalidated on every use: shrinking the ceiling silently reverts channels to tool-less, never errors. Workspace-enabled calls use `--setting-sources project --permission-mode dontAsk` so the host's personal Claude config never leaks in.

Other invariants worth knowing:

- **Stateless per turn**: every turn re-reads the thread from Mattermost (source of truth) and channel memory. Durable state is JSON files under `DATA_DIR` (thread/channel state, memory, routines, admin, workspaces).
- **Per-thread serialization**: work is keyed promise chains per thread — two triggers in one thread can never overlap or leak a live placeholder into the next transcript.
- **Explicit errors, never silence**: every failure path posts a reply naming the reason. An unavailable model is declined, never silently substituted — the reply footer always names `modelUsed` as reported by the backend. Don't add fallback/static responses; throw an explicit error instead.
- Backend subprocesses are spawned with `BOT_TOKEN` scrubbed from the environment. The opencode backend requires `provider/model` ids and does not support workspace-enabled channels (declines explicitly).
- Edited posts (`post_edited`) never trigger; other bots' posts are filtered out.
