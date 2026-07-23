// opencode backend: `opencode run --format json` with a daemon-authored config.
//
// Invocation (empirically verified against opencode CLI 1.17.18):
//   OPENCODE_CONFIG=<per-call config json> opencode run --format json \
//     --agent chat --model <provider/model> [--variant <level>] [--session <ses_id>] [-f <file>]...
// with the user prompt written to stdin. The per-call config defines a primary
// agent whose `prompt` is our system prompt (out-of-band — it never becomes
// conversation content, so resumed sessions don't accumulate it) and whose
// `tools` map is `{"*": false}` (no tool is offered to the model). A resolved
// `@preset` turn (presets.ts) may rename the agent for that ONE call, add
// `--variant`, and spread validated params into the agent config — the agent
// name in the argv and the config's sole agent key always move together.
//
// TRUST BOUNDARY — read before changing:
//   - The tool-less guarantee lives ENTIRELY in this per-call config's
//     `tools: {"*": false}`. The default (config-less) `opencode run` executes
//     bash/read tools headlessly. Never spawn opencode without OPENCODE_CONFIG.
//   - opencode DISCOVERS and MERGES a project `opencode.json` / `.opencode/` /
//     `AGENTS.md` / `.opencode/plugin/*.ts` by walking up from the run cwd to the
//     nearest git root, and PROJECT config OUTRANKS OPENCODE_CONFIG (verified live
//     1.17.18 — `--pure` and XDG_CONFIG_HOME do NOT disable this). So running in a
//     directory whose repo ships (or whose Write-granted model plants) an
//     opencode.json can re-enable denied tools and run arbitrary plugin code —
//     defeating the ceiling. Two consequences:
//       (a) defaultCwd is an isolated git repo (a real `.git` STOPS the walk-up,
//           verified) so no ancestor project config leaks into tool-less calls;
//       (b) WORKSPACE (tool-using) channels run in a stripped, isolated git WORKTREE
//           of the bound repo (backend/opencode-workspace.ts) — the worktree's own
//           `.git` stops the walk-up and the config/plugin files are removed, so the
//           per-call config is authoritative and no plugin auto-executes.
//   - opencode resolves TOOL file operations from the `PWD` ENV VAR, not getcwd()
//     (verified live 1.17.18): spawn({cwd}) chdir's the child but leaves PWD
//     inherited from the daemon (its repo root), so a workspace's write/bash/git
//     tools would operate on the DAEMON'S OWN repo unless PWD is set. Every spawn
//     therefore sets env.PWD to the run cwd (worktree for workspaces, defaultCwd
//     otherwise). Config DISCOVERY still follows the spawn cwd, so both must match.
//   - opencode INTERPOLATES `{file:/path}` and `{env:VAR}` tokens inside an agent
//     `prompt` (verified live). The system prompt carries chat-settable memory /
//     task / question text, so it is neutralized (neutralizeConfigInterpolation)
//     before it enters the config, or a `memory_add` of `{file:~/.ssh/id_rsa}`
//     would exfiltrate host files into a reply.
//
// Verified-live landmines (1.17.18) — do not "simplify" these:
//   - Two concurrent processes on one data dir fail with exit 1 "database is
//     locked" (single SQLite store, unlike claude's per-session jsonl files) —
//     ALL opencode calls are serialized through one KeyedQueue below.
//   - `--session <id>` resume from a different cwd than the session's creating
//     cwd HANGS (no error, no output). All calls run under defaultCwd, so this
//     stays constant; runCli's timeout bounds any surprise.
//   - `-f` is an array flag: a positional message AFTER it is swallowed as a
//     filename ("File not found: <your prompt>"). The prompt rides stdin
//     (verified working, incl. combined with -f), which also avoids ARG_MAX.
//   - A missing/foreign session id errors cleanly: exit 1, stderr
//     "Error: Session not found" (ANSI-colored) — classified below.
//   - Redirecting OPENCODE_DATA_DIR/XDG_DATA_HOME relocates auth.json too:
//     credentials must be logged in under the SAME data dir the daemon uses.
//   - There is no create-with-chosen-id flag (ids are CLI-minted `ses_...`):
//     a create call runs WITHOUT --session and the id is read back from the
//     event stream (every event carries `sessionID`), returned to bot.ts via
//     BackendResult.sessionId. SessionSpec.createId is deliberately unused.

import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { dotenvKeys } from "../config.ts";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { BackendError, SessionResumeError, sanitizeOps } from "./types.ts";
import type { Backend, BackendResult, SessionSpec, WorkspaceInvocation } from "./types.ts";
import { runCli } from "./subprocess.ts";
import { KeyedQueue } from "../queue.ts";
import { isWriteLeftover } from "../attachments.ts";
import { ATTACHED_FILES_HINT } from "../prompt.ts";
import {
  buildWorkspaceConfigJson,
  callParamsAgentEntries,
  findRelativeRemotes,
  mapWorkspaceTools,
  prepareWorktree,
  runGit,
  stripConfigEntries,
  validateWorkspaceRoot,
  worktreeKey,
} from "./opencode-workspace.ts";
import { EFFORT_LEVELS, describeCallParams, hasAnyParam, normalizePresetName } from "../presets.ts";
import type { CallParams } from "../presets.ts";
import { errMessage } from "../log.ts";
import type { Logger } from "../log.ts";
import { defangGroupMentions } from "../project.ts";

/** The default primary agent every call runs as; defined fresh in each per-call config file.
 * Also the built-in `@chat` preset name (presets.ts) — a preset turn overrides it per call. */
export const OPENCODE_AGENT = "chat";

/** Total bytes of attachment files we will push via `-f` in a single call. The daemon caps
 * FRESH downloads per turn (ATTACHMENT_MAX_*), but a full rebuild re-attaches the whole thread
 * dir; beyond this ceiling we fail EXPLICITLY (never a silent drop) rather than emit a request the
 * provider rejects with an opaque error. Generous — a normal thread never approaches it. */
export const MAX_ATTACH_TOTAL_BYTES = 64 * 1024 * 1024;

/** Per-call configs contain the full system prompt; workspace/cwd state can contain private repo
 * material. Do not rely on the daemon's ambient umask: it is operator-controlled and may be 0022.
 * chmod is deliberate because mkdir's mode only applies when it creates the final directory —
 * existing directories from an older release must be tightened on reuse too. */
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSync(dir, PRIVATE_DIR_MODE);
}

/**
 * Neutralize opencode's `{file:/path}` / `{env:VAR}` prompt interpolation by breaking the token's
 * opening brace with a space (`{file:` -> `{ file:`). Pure/exported for tests. Verified live
 * (1.17.18): the spaced form is not interpolated, and ordinary JSON braces (`{reply, ops[]}`,
 * `{"reply": string}`) never match the `{word:` shape, so the system prompt's schema examples are
 * untouched. Applied to anything placed in an opencode config `prompt` field.
 */
export function neutralizeConfigInterpolation(text: string): string {
  return text.replace(/\{(?=\s*[A-Za-z][\w-]*\s*:)/g, "{ ");
}

/**
 * Find the last balanced JSON object in `text` that parses and looks like our
 * schema ({reply: string}). Scans candidate `{` positions from the end.
 */
export function findLastJsonObject(text: string): { reply: string; ops?: unknown } | null {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
  let attempts = 0;
  for (let s = starts.length - 1; s >= 0 && attempts < 100; s--) {
    const start = starts[s];
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = start; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          attempts++;
          try {
            const parsed = JSON.parse(text.slice(start, j + 1)) as { reply?: unknown; ops?: unknown };
            if (typeof parsed === "object" && parsed !== null && typeof parsed.reply === "string") {
              return parsed as { reply: string; ops?: unknown };
            }
          } catch {
            /* not valid JSON — try an earlier start */
          }
          break;
        }
      }
    }
  }
  return null;
}

/** Pull text content out of one line-delimited JSON event, defensively. */
function extractEventText(evt: Record<string, unknown>, parts: Map<string, string>, appended: string[]): void {
  const part = evt.part;
  if (typeof part === "object" && part !== null) {
    const p = part as { id?: unknown; type?: unknown; text?: unknown };
    if (typeof p.text === "string") {
      // Snapshot semantics: keyed by part id so cumulative updates replace, not append.
      const key = typeof p.id === "string" ? p.id : "-";
      parts.set(key, p.text);
      return;
    }
  }
  if (typeof evt.text === "string") appended.push(evt.text);
  else if (typeof evt.content === "string") appended.push(evt.content);
}

/** Accumulate model text from opencode stdout (LDJSON events or plain text). */
export function accumulateOpencodeText(stdout: string): string {
  const parts = new Map<string, string>();
  const appended: string[] = [];
  let sawJsonLine = false;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const evt = JSON.parse(trimmed) as unknown;
        sawJsonLine = true;
        if (typeof evt === "object" && evt !== null && !Array.isArray(evt)) {
          extractEventText(evt as Record<string, unknown>, parts, appended);
        }
        continue;
      } catch {
        /* not a JSON line — treat as plain text below */
      }
    }
    if (!sawJsonLine) appended.push(line);
  }
  const collected = [...parts.values(), ...appended].join("\n").trim();
  return collected !== "" ? collected : stdout.trim();
}

/** The CLI-minted `ses_...` id from the first LDJSON event that carries one (they all do —
 * verified live). `undefined` when the output held no parseable event with a sessionID. */
export function extractSessionId(stdout: string): string | undefined {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as { sessionID?: unknown };
      if (typeof evt === "object" && evt !== null && typeof evt.sessionID === "string" && evt.sessionID !== "") {
        return evt.sessionID;
      }
    } catch {
      /* not a JSON line */
    }
  }
  return undefined;
}

/** Session-shaped CLI failures recoverable by "new session + full rebuild" (verified stderr text:
 * exit 1, "Error: Session not found", ANSI-colored — the regex matches inside runCli's composed
 * message). Exported (pure) so the classification is unit-testable without spawning the CLI. */
export function isOpencodeSessionShapedError(message: string): boolean {
  return /Session not found/i.test(message);
}

/** An agent name reaching argv/config must be exactly normalizePresetName-shaped (lowercase,
 * no `-` lead, no `*`/`(`/spaces): the same string is a config object key AND an argv value, and
 * anything else is a hand-edited-store or caller bug — fail loudly, never spawn with it. */
function assertSafeAgentName(agent: string): void {
  if (normalizePresetName(agent) !== agent) {
    throw new BackendError(`"${agent}" is not a valid opencode agent name`);
  }
}

/**
 * The per-call OPENCODE_CONFIG JSON. Pure and exported so the trust-boundary logic — tools off,
 * system prompt out-of-band and interpolation-neutralized, permissions denied — is unit-testable
 * without spawning. `tools: {"*": false}` removes every tool from the model (verified live: no
 * tool events, no tool definitions offered). This is the tool-less config; workspace (tool-using)
 * calls are declined by complete() before reaching here. `agent`/`params` come from a resolved
 * `@preset` reference; omitted, the JSON is byte-identical to the pre-preset shape.
 */
export function buildOpencodeConfigJson(args: { system: string; agent?: string; params?: CallParams }): string {
  const agent = args.agent ?? OPENCODE_AGENT;
  assertSafeAgentName(agent);
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    permission: { bash: "deny", edit: "deny", webfetch: "deny" },
    agent: {
      [agent]: {
        mode: "primary",
        prompt: neutralizeConfigInterpolation(args.system),
        tools: { "*": false },
        ...callParamsAgentEntries(args.params),
      },
    },
  });
}

/**
 * Build the full `opencode run` argv. Pure and exported (buildClaudeArgv precedent) so flag logic
 * stays unit-testable. The prompt is NOT here — it rides stdin (see the -f landmine above).
 * `agent` MUST equal the per-call config's sole agent key (drift would run the CLI's DEFAULT
 * build agent — full tools — instead of our tool-less one); `variant` is re-validated against the
 * known effort levels because an unchecked value like "-f" would be yargs-parsed as a flag.
 */
export function buildOpencodeArgv(args: {
  model: string;
  resumeId?: string;
  files?: string[];
  agent?: string;
  variant?: string;
}): string[] {
  const agent = args.agent ?? OPENCODE_AGENT;
  assertSafeAgentName(agent);
  const argv = ["run", "--format", "json", "--agent", agent, "--model", args.model];
  if (args.variant !== undefined) {
    if (!(EFFORT_LEVELS as readonly string[]).includes(args.variant)) {
      throw new BackendError(`variant "${args.variant}" is not a supported level (${EFFORT_LEVELS.join(", ")})`);
    }
    argv.push("--variant", args.variant);
  }
  if (args.resumeId !== undefined) argv.push("--session", args.resumeId);
  for (const f of args.files ?? []) argv.push("-f", f);
  return argv;
}

/**
 * The deliberate env overrides layered on top of runCli's scrubbed base env. Pure/exported so the
 * security-critical pins are unit-testable.
 *   - `PWD` MUST equal the run cwd: opencode resolves TOOL file operations from PWD (not getcwd()),
 *     and Node's spawn({cwd}) leaves PWD inherited from the daemon — without this a workspace's
 *     write/bash/git tools escape to the daemon's own repo (verified live).
 *   - `HOME` and `XDG_CONFIG_HOME` are pinned to `homeIso`, a daemon-controlled dir wiped before
 *     every spawn: opencode ALSO auto-executes plugins from `$HOME/.opencode/plugin` and
 *     `$XDG_CONFIG_HOME/opencode/plugin` and merges their config (verified live — a Bash-granted
 *     workspace turn could otherwise plant one in the daemon's real home and get PERSISTENT,
 *     cross-channel code execution / tool re-enablement on every later call). Auth/cache/state stay
 *     at the REAL locations (opencode does NOT read plugins from the data dir — verified), so auth
 *     keeps working: XDG_DATA_HOME = OPENCODE_DATA_DIR if set, else the daemon's real exported
 *     XDG_DATA_HOME, else `<realHome>/.local/share` — and likewise cache/state prefer the real
 *     exported values over the realHome defaults (the HOME pin must never move auth.json out from
 *     under an operator who logged in beneath an XDG redirect).
 *   - `GIT_*` identity: the pinned empty HOME has no `~/.gitconfig`, so a workspace repo lacking
 *     local git config couldn't commit; supply a daemon identity via env (git precedence: env >
 *     config) so the model's commits succeed. (opencode-workspace.ts's own git() strips GIT_* for
 *     the daemon's worktree bookkeeping; this is the MODEL's bash-tool git, a separate process.)
 */
export function buildOpencodeEnv(args: {
  runCwd: string;
  configPath: string;
  homeIso: string;
  realHome: string;
  opencodeDataDir?: string;
  /** The daemon's REAL XDG_DATA_HOME/XDG_CACHE_HOME/XDG_STATE_HOME at construction. An operator
   * who logged in under an exported XDG_DATA_HOME (auth.json lives there) must keep pointing at
   * it — pinning HOME must never clobber a data/cache/state redirect the shell already carried,
   * or every call loses its credentials. Only unset/empty values fall back to realHome defaults. */
  realXdgDataHome?: string;
  realXdgCacheHome?: string;
  realXdgStateHome?: string;
}): NodeJS.ProcessEnv {
  const pick = (...candidates: Array<string | undefined>): string | undefined =>
    candidates.find((v) => v !== undefined && v !== "");
  const dataHome = pick(args.opencodeDataDir, args.realXdgDataHome) ?? join(args.realHome, ".local", "share");
  const env: NodeJS.ProcessEnv = {
    OPENCODE_CONFIG: args.configPath,
    PWD: args.runCwd,
    HOME: args.homeIso,
    XDG_CONFIG_HOME: args.homeIso,
    XDG_DATA_HOME: dataHome,
    XDG_CACHE_HOME: pick(args.realXdgCacheHome) ?? join(args.realHome, ".cache"),
    XDG_STATE_HOME: pick(args.realXdgStateHome) ?? join(args.realHome, ".local", "state"),
    GIT_AUTHOR_NAME: "Stakeholders Tag",
    GIT_AUTHOR_EMAIL: "stakeholders-tag@localhost",
    GIT_COMMITTER_NAME: "Stakeholders Tag",
    GIT_COMMITTER_EMAIL: "stakeholders-tag@localhost",
  };
  if (args.opencodeDataDir !== undefined && args.opencodeDataDir !== "") env.OPENCODE_DATA_DIR = args.opencodeDataDir;
  return env;
}

/** The thread's downloaded attachments as absolute paths. Excludes only genuine crashed-write
 * leftovers via the shared `isWriteLeftover` rule (a user file named `report.tmp` is KEPT).
 * Sorted for deterministic argv. */
export function listAttachmentFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => !isWriteLeftover(name))
    .sort()
    .map((name) => join(dir, name));
}

export class OpencodeBackend implements Backend {
  name = "opencode";
  supportsSessions = true;
  supportsAttachments = true;
  // Workspace (tool-using) channels ARE supported, via physical repo isolation: every workspace
  // call runs in a stripped git worktree of the bound repo (config discovery) with env.PWD set to
  // that worktree (tool file operations), so opencode's project-config walk-up, plugin auto-exec,
  // and PWD-based tool cwd all stay confined to the worktree (see backend/opencode-workspace.ts).
  // Per-channel skills are supported too: an EXPLICIT skills allowlist + the Skill tool become the
  // skill tool plus an agent-level permission.skill rule map. A grant opencode can't express safely
  // (scoped Bash / MCP / Skill without an explicit allowlist) or a non-git root DECLINES the call
  // explicitly at runtime — never a silent tool-less downgrade.
  supportsWorkspaces = true;
  /** CallParams (presets.ts) are honored: `variant` via `--variant` argv, temperature/top_p/
   * reasoningEffort/textVerbosity as agent-level config passthrough — both re-validated at the
   * builder layer (enum/[0,1] only) so nothing unvalidated ever reaches argv or config. */
  supportsCallParams = true;
  /** Attachments are PUSHED as message files (-f), not offered via a Read grant — the hint the
   * prompt builders append must not promise a Read tool this backend never grants. */
  attachmentsHint = ATTACHED_FILES_HINT;
  /** -f delivery involves no tool grant, so workspace channels keep attachments regardless of
   * whether the grant includes Read (bot.ts's Read-grant gate is claude-specific). */
  attachmentsViaReadGrant = false;
  /** The cwd for every call. An isolated git repo (see constructor) so opencode's project-config
   * walk-up STOPS here — no ancestor opencode.json/AGENTS.md/plugins can leak in. Also the session
   * cwd: resume is cwd-scoped and a foreign-cwd resume HANGS, so this must be stable across restarts. */
  defaultCwd: string;
  private bin: string;
  private opencodeDataDir?: string;
  private configDir: string;
  /** Parent dir for per-repo isolated workspace worktrees (see backend/opencode-workspace.ts).
   * Under DATA_DIR, which is typically inside a git repo — but each worktree's own `.git` stops
   * opencode's config walk-up there, verified even when nested inside another repo. */
  private worktreesDir: string;
  /** Daemon-controlled HOME/XDG_CONFIG_HOME for every spawn, wiped empty before each call.
   * opencode auto-executes plugins from `$HOME/.opencode/plugin` + `$XDG_CONFIG_HOME/opencode/plugin`;
   * pinning both here (with auth/cache/state kept at realHome) denies a Bash-granted turn a
   * persistent, cross-channel global-config/plugin injection point. */
  private homeIso: string;
  /** The daemon's real HOME at construction — auth/cache/state are resolved off it (opencode does
   * NOT read plugins from the data dir, verified, so keeping auth there is safe). */
  private realHome: string;
  /** The daemon's real XDG_DATA_HOME/XDG_CACHE_HOME/XDG_STATE_HOME at construction — preferred
   * over realHome defaults so pinning HOME never relocates auth.json for an operator who logged
   * in under an exported XDG redirect (see buildOpencodeEnv). */
  private realXdgDataHome?: string;
  private realXdgCacheHome?: string;
  private realXdgStateHome?: string;
  private log: Logger;
  /** Serializes EVERY call: concurrent opencode processes fail on the shared SQLite store
   * ("database is locked", verified live). One key = one global chain. */
  private queue = new KeyedQueue();
  /** Files already delivered into a session (sessionId -> absolute paths), so resumed delta turns
   * only attach files the session hasn't seen. In-memory only: after a restart the next resumed
   * turn re-attaches everything in the dir once — duplicated context, never lost files. */
  private attached = new Map<string, Set<string>>();

  constructor(args: { bin: string; dataDir: string; opencodeDataDir?: string; log: Logger }) {
    this.bin = args.bin;
    this.opencodeDataDir = args.opencodeDataDir;
    this.defaultCwd = resolve(join(args.dataDir, "opencode-cwd"));
    ensurePrivateDir(this.defaultCwd);
    // Barrier against opencode's project-config walk-up: a real `.git` in the cwd stops discovery
    // here (verified live — a bare `.git` file/dir does NOT; opencode requires a valid repo), so
    // no opencode.json/AGENTS.md sitting above DATA_DIR can re-enable tools on a tool-less call.
    // Best-effort: if git is absent the tool-less config still holds unless an ancestor project
    // config exists, so a warning (not a hard failure) is the right degradation. The env is
    // sanitized of GIT_* first: an ambient GIT_DIR/GIT_WORK_TREE (e.g. daemon started from a git
    // hook) would silently relocate the repo, exit 0, and leave NO `.git` here — so we ALSO verify
    // the marker exists afterward rather than trusting the exit code (explicit, never silent).
    try {
      const gitEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const k of Object.keys(gitEnv)) if (k.startsWith("GIT_")) delete gitEnv[k];
      spawnSync("git", ["init", "-q"], { cwd: this.defaultCwd, stdio: "ignore", env: gitEnv });
    } catch {
      /* handled by the existsSync check below */
    }
    if (!existsSync(join(this.defaultCwd, ".git"))) {
      args.log.warn(
        `opencode backend: could not create the isolation barrier (${join(this.defaultCwd, ".git")} absent); ` +
          "an ancestor opencode.json/AGENTS.md could leak into calls — install git or move DATA_DIR out of a repo",
      );
    }
    // Per-call OPENCODE_CONFIG files live here (each carries that call's system prompt). They are
    // deleted after every call; sweep leftovers from crashes at startup so the dir cannot grow.
    this.worktreesDir = resolve(join(args.dataDir, "opencode-worktrees"));
    ensurePrivateDir(this.worktreesDir);
    this.homeIso = resolve(join(args.dataDir, "opencode-home"));
    ensurePrivateDir(this.homeIso);
    this.realHome = process.env.HOME !== undefined && process.env.HOME !== "" ? process.env.HOME : homedir();
    // Only honor a REAL (shell-exported) XDG redirect. A value that came FROM .env is in
    // dotenvKeys and is scrubbed from every subprocess env (subprocess.ts) — re-injecting it would
    // contradict the scrub AND flip behavior versus `main`, where a .env-sourced XDG_DATA_HOME was
    // dropped so opencode found auth at the real `~/.local/share`. Finding #7 was about a
    // shell-exported redirect surviving; keep that scope exact.
    const realXdg = (key: "XDG_DATA_HOME" | "XDG_CACHE_HOME" | "XDG_STATE_HOME"): string | undefined =>
      dotenvKeys.has(key) ? undefined : process.env[key];
    this.realXdgDataHome = realXdg("XDG_DATA_HOME");
    this.realXdgCacheHome = realXdg("XDG_CACHE_HOME");
    this.realXdgStateHome = realXdg("XDG_STATE_HOME");
    this.configDir = resolve(join(args.dataDir, "opencode-configs"));
    // Tighten the directory BEFORE sweeping crash leftovers: even if one cannot be unlinked, an
    // old world-readable config is no longer reachable through this daemon-owned path.
    ensurePrivateDir(this.configDir);
    for (const name of readdirSync(this.configDir)) {
      try {
        unlinkSync(join(this.configDir, name));
      } catch {
        /* best-effort */
      }
    }
    this.log = args.log;
  }

  async complete(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
    session?: SessionSpec;
    attachmentsDir?: string;
    callParams?: CallParams;
    agentName?: string;
  }): Promise<BackendResult> {
    // opencode models are "provider/model" ids. Anything else (e.g. a bare Claude model id from a
    // thread override) is not available here — decline explicitly, never substitute (F1).
    if (!args.model.includes("/")) {
      throw new BackendError(
        `model "${args.model}" is not available on the opencode backend ` +
          `(it expects provider/model ids like "openai/gpt-5.5")`,
      );
    }
    return this.queue.run("opencode", () => this.runOne(args));
  }

  /**
   * The cwd the CLI session for a workspace turn is actually created under: the deterministic
   * isolation WORKTREE path, not the bound repo root. bot.ts records this as the session's cwd so
   * that a DATA_DIR relocation (which changes `worktreesDir`, hence this path, while the bound repo
   * root is unchanged) invalidates the record up front — otherwise a `--session` resume against the
   * new worktree path HANGS (foreign-cwd, verified live) with no self-heal, on EVERY thread whose
   * session predates the move. Mirrors worktreeKey/prepareWorktree so the two never diverge; falls
   * back to `undefined` (bot.ts then uses the bound root) when the root can't be realpath'd. */
  workspaceSessionCwd(workspace: { cwd: string }): string | undefined {
    try {
      // `.native` matches prepareWorktree's canonical (case-folded) realRoot, so the derived
      // worktree path — and thus the recorded session cwd — is identical to where the call runs.
      return join(this.worktreesDir, worktreeKey(realpathSync.native(workspace.cwd)));
    } catch {
      return undefined;
    }
  }

  /**
   * Grant preflight for workspace_set (see Backend.validateWorkspaceGrant): the exact
   * expressibility + root checks runOne applies at call time, so a grant this adapter would
   * decline on every turn is rejected BEFORE it is persisted (an accepted-then-undeclinable
   * binding wedges the channel — the workspace_clear op only enacts after a successful call).
   */
  async validateWorkspaceGrant(request: {
    cwd: string;
    tools: string[];
    mcpServerNames: string[];
    skills?: string[];
  }): Promise<{ ok: true; warning?: string } | { ok: false; reason: string }> {
    const mapped = mapWorkspaceTools(request);
    if (!mapped.ok) return { ok: false, reason: mapped.reason };
    const root = await validateWorkspaceRoot(request.cwd);
    if (!root.ok) return { ok: false, reason: root.reason };
    // Relative remote URLs resolve against the isolation worktree's location, not the bound repo's,
    // so pushes from workspace turns fail there. A warning, not a decline: read-only/no-push
    // channels are unaffected, and the fix is the operator's one-liner (git remote set-url).
    const relativeRemotes = await findRelativeRemotes(root.realRoot);
    if (relativeRemotes.length > 0) {
      // The names/URLs come from the repo's git config, which a Bash-granted worktree turn can
      // write — this string lands in a daemon-authored channel post, so cap and defang it like
      // every other repo/model-sourced text the daemon reposts.
      const shown = relativeRemotes.slice(0, 3).map((r) => defangGroupMentions(r.slice(0, 120)));
      const more = relativeRemotes.length > 3 ? ` and ${relativeRemotes.length - 3} more` : "";
      return {
        ok: true,
        warning:
          `this repo has relative-path remote URL(s) (${shown.join("; ")}${more}) — pushes from the isolated ` +
          `worktree will fail to resolve them; switch to absolute URLs (git remote set-url) if this channel should push`,
      };
    }
    return { ok: true };
  }

  /**
   * Re-assert the tool-less cwd's `.git` isolation barrier and RECREATE it if missing/broken —
   * every spawn, not just at construction. A Bash-granted workspace turn is arbitrary shell and can
   * `rm -rf $DATA_DIR/opencode-cwd/.git` (a sibling of its worktree) and plant an `opencode.json`
   * in a PARENT on the walk-up path; without the barrier the next tool-less call in ANY channel
   * walks up to that config, which OUTRANKS the per-call `tools:{"*":false}` — tools re-enabled on a
   * supposedly tool-less call (finding #3). A bare `.git` FILE does NOT stop the walk-up (verified),
   * so validity is `rev-parse --is-inside-work-tree`, not mere existence. Fail CLOSED (return false →
   * the caller throws) if the barrier can't be restored — better a declined tool-less call than one
   * that silently regains tools. Serialized with every other call, so no TOCTOU with a live spawn. */
  private async ensureToolLessBarrier(): Promise<boolean> {
    const valid = async (): Promise<boolean> =>
      existsSync(join(this.defaultCwd, ".git")) &&
      (await runGit(this.defaultCwd, ["rev-parse", "--is-inside-work-tree"])).status === 0;
    if (await valid()) return true;
    // Broken or removed — clear any bogus `.git` (a planted FILE, or a half-deleted dir) and re-init.
    try {
      await rm(join(this.defaultCwd, ".git"), { recursive: true, force: true });
    } catch {
      /* re-init + the re-check below surface any real failure */
    }
    await runGit(this.defaultCwd, ["init", "-q"]);
    return valid();
  }

  /**
   * Wipe the pinned HOME/XDG_CONFIG_HOME dir before EVERY spawn AND verify it is actually empty,
   * failing CLOSED if not (finding #2). opencode auto-executes `$HOME/.opencode/plugin` and
   * `$XDG_CONFIG_HOME/opencode/plugin` at startup; a Bash-granted turn (which runs with
   * HOME=homeIso) could plant one and make it un-deletable — `chflags uchg` the file or `chmod 000`
   * a parent, both of which `rm` (even `force`) cannot clear non-root on darwin. The prior code
   * swallowed that `rm` failure and spawned anyway, so the plugin auto-executed on the next call in
   * any channel — persistent cross-channel code execution, exactly what the pinned HOME exists to
   * prevent. Re-verifying empty (throw on residue OR on an unreadable dir) turns that silent escape
   * into a loud, fail-closed decline. homeIso holds nothing legitimate (git identity via GIT_* env,
   * auth/cache/state via XDG → realHome), so "empty" is the correct invariant. */
  private async wipeHomeIso(): Promise<void> {
    try {
      await rm(this.homeIso, { recursive: true, force: true });
    } catch {
      /* verified below — a partial wipe is caught by the emptiness check and fails closed */
    }
    // Recreate at an explicit mode on every call (and repair the mode if a partial wipe left the
    // old directory behind). HOME/XDG_CONFIG_HOME may hold config written by the CLI during a run.
    ensurePrivateDir(this.homeIso);
    let residue: string[];
    try {
      residue = readdirSync(this.homeIso);
    } catch (err) {
      throw new BackendError(
        `opencode isolated HOME could not be verified empty (${this.homeIso}): ${errMessage(err)} — ` +
          "a leftover there could auto-execute a plugin; remove it and restart the daemon",
      );
    }
    if (residue.length > 0) {
      throw new BackendError(
        `opencode isolated HOME (${this.homeIso}) could not be wiped before spawn (residual: ${residue.slice(0, 5).join(", ")}) — ` +
          "a leftover plugin there would auto-execute; remove it and restart the daemon",
      );
    }
  }

  private async runOne(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
    session?: SessionSpec;
    attachmentsDir?: string;
    callParams?: CallParams;
    agentName?: string;
  }): Promise<BackendResult> {
    // A preset turn renames the agent for this ONE call. The same local feeds BOTH the config's
    // sole agent key and the argv's --agent below — drift between the two would run the CLI's
    // default build agent (full tools) instead of ours, silently destroying the tool-less
    // guarantee, so they must never be computed independently.
    const agent = args.agentName ?? OPENCODE_AGENT;
    // Workspace (tool-using) turn: map the operator-validated grant to opencode tools + skill
    // permissions (declining anything opencode can't express safely — scoped Bash / MCP / Skill
    // without an explicit skills allowlist), then run in a stripped, isolated git worktree of the
    // bound repo so no project config/plugin escapes the ceiling. Both failures throw an explicit
    // BackendError (→ error reply), never a silent tool-less run.
    let configJson: string;
    let runCwd: string;
    let workspaceNote = "";
    let redetachNote = "";
    if (args.workspace !== undefined) {
      // A grant that isn't runnable here fails EVERY turn including the chat `workspace_clear` that
      // would undo it (ops enact only after a successful call). `workspace_set` runs this same check
      // as a preflight so a fresh binding can't reach this state — but post-bind drift can (an
      // operator widening/shrinking the ceiling, or deleting the bound repo), so name the CLI escape
      // in the error rather than leave a wedged channel looking mysterious.
      const wedgeHint = "— if the channel is stuck, clear it with `yarn admin clear-channel-workspace <channelId>` or rebind";
      const mapped = mapWorkspaceTools(args.workspace);
      if (!mapped.ok) throw new BackendError(`workspace not runnable on the opencode backend: ${mapped.reason} ${wedgeHint}`);
      // A prior Bash-granted turn can chmod this sibling. Re-assert the private parent before a
      // reused or newly-created worktree exposes any repository/session material beneath it.
      ensurePrivateDir(this.worktreesDir);
      const wt = await prepareWorktree({ repoRoot: args.workspace.cwd, worktreesDir: this.worktreesDir });
      if (!wt.ok) throw new BackendError(`workspace not runnable on the opencode backend: ${wt.reason} ${wedgeHint}`);
      // A freshly (re)created worktree cannot be the cwd any existing session was created under,
      // and a foreign-cwd `--session` resume HANGS (verified live) rather than erroring. This
      // bites when DATA_DIR moved (the worktree path is derived from it, but the session record's
      // cwd is the bound repo root, which didn't change — so bot.ts's own cwd check passes).
      // Classify preemptively as session-shaped so bot.ts does its one-shot fresh-session rebuild
      // instead of hanging out the whole timeout. A recreate at the SAME path (stale-worktree
      // repair) also lands here — that resume might have worked, but one cheap rebuild beats
      // risking a hang.
      if (wt.created && args.session?.resumeId !== undefined) {
        throw new SessionResumeError(
          `workspace worktree was recreated at ${wt.cwd}; session ${args.session.resumeId} predates it`,
        );
      }
      runCwd = wt.cwd;
      configJson = buildWorkspaceConfigJson({
        agent,
        system: args.system,
        config: mapped.config,
        neutralize: neutralizeConfigInterpolation,
        params: args.callParams,
      });
      const skillNote =
        mapped.config.skillPermission !== undefined
          ? `, skills=${Object.keys(mapped.config.skillPermission)
              .filter((k) => k !== "*")
              .join(",")}`
          : "";
      // Base note built first — the redetach note (if any) is APPENDED below, never assigned over.
      // A prior version assigned `workspaceNote = ...` after already setting it for the redetach
      // case, silently discarding it from the debug log (live e2e caught this: the worktree really
      // re-detached and the model really got the prompt note, but the log line never showed it).
      workspaceNote = `, workspace cwd=${runCwd}, tools=${Object.keys(mapped.config.toolMap).filter((t) => t !== "*").join(",") || "none"}${skillNote}`;
      // The reuse re-detach displaced a parked branch (a prior turn's own `git checkout`). A
      // resumed session's context still says it is ON that branch, so without this note the model
      // edits the repo-tip tree believing it is continuing the branch — splitting the work across
      // divergent lines with no signal to anyone. Daemon-authored, prepended to the turn's prompt.
      if (wt.redetachedFrom !== undefined) {
        const branch = wt.redetachedFrom.slice(0, 100);
        redetachNote =
          `[workspace note: the worktree was re-detached from branch "${branch}" onto the repo's current HEAD ` +
          `before this turn. That branch and its commits are intact — run \`git checkout ${branch}\` first if you ` +
          `are resuming work on it.]\n\n`;
        workspaceNote += `, re-detached from ${branch}`;
      }
    } else {
      runCwd = this.defaultCwd;
      // As with the worktree parent, a prior Bash-granted turn can widen this sibling's mode.
      ensurePrivateDir(runCwd);
      // Strip the shared tool-less cwd on EVERY spawn, not just at construction: a Bash-granted
      // workspace turn (running in a sibling worktree under DATA_DIR) is arbitrary shell and can
      // plant an opencode.json / .opencode/plugin here that would OUTRANK our tools:{"*":false} or
      // auto-execute on this and every future tool-less call across all channels. Fail-closed.
      const stripped = await stripConfigEntries(runCwd);
      if (!stripped.ok) throw new BackendError(`opencode run cwd could not be isolated: ${stripped.reason}`);
      // AND re-assert the `.git` walk-up barrier every spawn (finding #3): the strip only cleans
      // files INSIDE the cwd, but a Bash turn can delete the `.git` itself so opencode walks UP to a
      // planted ancestor config that outranks the tool-less config. Recreate it, or fail closed.
      if (!(await this.ensureToolLessBarrier())) {
        throw new BackendError(
          `opencode run cwd could not be isolated: the ${join(this.defaultCwd, ".git")} walk-up barrier is missing and could not be recreated ` +
            "— an ancestor opencode.json could re-enable tools; check git and DATA_DIR permissions",
        );
      }
      configJson = buildOpencodeConfigJson({ system: args.system, agent, params: args.callParams });
    }

    const allFiles = args.attachmentsDir !== undefined ? listAttachmentFiles(args.attachmentsDir) : [];
    const seen = args.session?.resumeId !== undefined ? this.attached.get(args.session.resumeId) : undefined;
    const files = seen === undefined ? allFiles : allFiles.filter((f) => !seen.has(f));
    // Bound the -f payload explicitly: a long thread's dir grows across turns, and a full rebuild
    // re-attaches all of it. Fail with a named reason rather than send a provider-rejected request.
    let total = 0;
    for (const f of files) {
      try {
        total += statSync(f).size;
      } catch {
        /* a file vanished mid-turn — skip it silently in the sum; -f will surface any real error */
      }
    }
    if (total > MAX_ATTACH_TOTAL_BYTES) {
      throw new BackendError(
        `this thread's attachments total ${(total / 1024 / 1024).toFixed(1)}MB, over the ` +
          `${MAX_ATTACH_TOTAL_BYTES / 1024 / 1024}MB per-call attach limit for the opencode backend — ` +
          "start a new thread or remove large files",
      );
    }

    // Config files contain the complete system prompt. Re-assert the directory on every call (a
    // Bash-granted workspace can chmod siblings under DATA_DIR), then use exclusive creation so an
    // unexpected collision/symlink is a loud failure rather than an overwrite. fchmod makes 0600
    // exact even under an unusually restrictive or permissive ambient umask.
    ensurePrivateDir(this.configDir);
    const configPath = join(this.configDir, `${randomUUID()}.json`);
    const argv = buildOpencodeArgv({
      model: args.model,
      resumeId: args.session?.resumeId,
      files,
      agent,
      variant: args.callParams?.variant,
    });

    // Deliberate overrides on top of runCli's scrubbed base env (see buildOpencodeEnv): PWD pinned
    // to runCwd (opencode reads tool cwd from PWD, not getcwd()), HOME/XDG_CONFIG_HOME pinned to the
    // wiped homeIso (denies global-plugin injection), auth/cache/state kept at realHome, git
    // identity via GIT_*. runCli ALSO passes opts.cwd=runCwd for config discovery; the two cwd axes
    // must agree, hence both = runCwd. The homeIso wipe (fail-closed) happens inside the try below,
    // just before the spawn, so a wipe failure still cleans up the per-call config file.
    const env = buildOpencodeEnv({
      runCwd,
      configPath,
      homeIso: this.homeIso,
      realHome: this.realHome,
      opencodeDataDir: this.opencodeDataDir,
      realXdgDataHome: this.realXdgDataHome,
      realXdgCacheHome: this.realXdgCacheHome,
      realXdgStateHome: this.realXdgStateHome,
    });

    const sessionNote =
      args.session?.resumeId !== undefined
        ? `, session=resume:${args.session.resumeId}`
        : args.session !== undefined
          ? ", session=new:(cli-minted)"
          : "";
    const paramsNote = hasAnyParam(args.callParams) ? `, params: ${describeCallParams(args.callParams)}` : "";
    const agentNote = agent !== OPENCODE_AGENT ? `, agent=${agent}` : "";
    this.log.debug(
      `opencode backend: spawning ${this.bin} (model=${args.model}, timeout=${args.timeoutSec}s${agentNote}${paramsNote}${sessionNote}${workspaceNote}` +
        (files.length > 0 ? `, attaching ${files.length} file(s)` : "") +
        ")",
    );

    let stdout: string;
    let configFd: number | undefined;
    let ownsConfigPath = false;
    try {
      // Open first so ownership is unambiguous for cleanup: if `wx` fails on an existing path,
      // finally must NOT unlink a file this call did not create. Once open succeeds, every later
      // failure (write, HOME wipe, spawn, timeout) closes and removes our config.
      configFd = openSync(configPath, "wx", PRIVATE_FILE_MODE);
      ownsConfigPath = true;
      fchmodSync(configFd, PRIVATE_FILE_MODE);
      writeFileSync(configFd, configJson, "utf8");
      closeSync(configFd);
      configFd = undefined;
      // Fail-closed HOME wipe immediately before the spawn (inside the try so the finally still
      // unlinks the per-call config on a wipe failure). Serialized with all calls → TOCTOU-free.
      await this.wipeHomeIso();
      ({ stdout } = await runCli(this.bin, argv, {
        stdinData: redetachNote + args.prompt,
        cwd: runCwd,
        env,
        timeoutSec: args.timeoutSec,
        name: "opencode",
      }));
    } catch (err) {
      // Re-classify session-shaped failures so bot.ts can rebuild-and-retry; everything else
      // stays a plain BackendError (explicit decline in the thread, as always).
      if (err instanceof BackendError && args.session?.resumeId !== undefined && isOpencodeSessionShapedError(err.message)) {
        throw new SessionResumeError(err.message);
      }
      throw err;
    } finally {
      if (configFd !== undefined) {
        try {
          closeSync(configFd);
        } catch {
          /* best-effort — unlink below removes the path even if close already happened */
        }
      }
      if (ownsConfigPath) {
        try {
          unlinkSync(configPath);
        } catch {
          /* best-effort — the private directory + startup sweep contain crash leftovers */
        }
      }
    }

    const text = accumulateOpencodeText(stdout);
    if (text === "") throw new BackendError("opencode produced no output");

    // The CLI mints session ids itself; read the one that served this call back off the event
    // stream. Only reported for session-requested calls: a stateless call's implicit session must
    // never reach bot.ts, which would persist it.
    const sessionId = args.session !== undefined ? extractSessionId(stdout) : undefined;
    if (args.session !== undefined && sessionId === undefined) {
      // Extraction failed on a delivered reply (format drift). bot.ts falls back to its own spec
      // id: on a RESUME that is the still-live stored id, so the thread keeps resuming fine; on a
      // CREATE it is a daemon-minted id opencode never saw, so the next resume fails cleanly
      // ("Session not found") and rebuilds. Log which, so an operator isn't sent hunting.
      this.log.warn(
        args.session.resumeId !== undefined
          ? `opencode backend: no sessionID in output — keeping the stored session id ${args.session.resumeId}`
          : "opencode backend: no sessionID in output on a new session — next turn will rebuild from the thread",
      );
    }
    if (args.session !== undefined && sessionId !== undefined && args.session.resumeId === undefined) {
      this.log.debug(`opencode backend: session=new:${sessionId}`);
    }
    if (sessionId !== undefined && files.length > 0) this.noteAttached(sessionId, files);

    const structured = findLastJsonObject(text);
    const base =
      structured !== null ? { reply: structured.reply, ops: sanitizeOps(structured.ops) } : { reply: text, ops: [] };
    return { ...base, modelUsed: args.model, sessionId };
  }

  private noteAttached(sessionId: string, files: string[]): void {
    let set = this.attached.get(sessionId);
    if (set === undefined) {
      // Bounded: this is a cost optimization, not correctness — eviction merely re-attaches once.
      // Evict only the single OLDEST-inserted session (Map preserves insertion order) rather than
      // clearing wholesale, which made EVERY live session re-attach its whole dir on its next turn.
      if (this.attached.size >= 500) {
        const oldest = this.attached.keys().next().value;
        if (oldest !== undefined) this.attached.delete(oldest);
      }
      set = new Set();
      this.attached.set(sessionId, set);
    }
    for (const f of files) set.add(f);
  }
}
