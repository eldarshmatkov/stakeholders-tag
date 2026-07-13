// opencode backend: `opencode run --format json` with a daemon-authored config.
//
// Invocation (empirically verified against opencode CLI 1.17.18):
//   OPENCODE_CONFIG=<per-call config json> opencode run --format json \
//     --agent stakeholders-tag --model <provider/model> [--session <ses_id>] [-f <file>]...
// with the user prompt written to stdin. The per-call config defines a primary
// agent whose `prompt` is our system prompt (out-of-band — it never becomes
// conversation content, so resumed sessions don't accumulate it) and whose
// `tools` map is `{"*": false}` (no tool is offered to the model).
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
//     defeating the ceiling. Two consequences, both enforced here:
//       (a) defaultCwd is an isolated git repo (a real `.git` STOPS the walk-up,
//           verified) so no ancestor project config leaks into tool-less calls;
//       (b) WORKSPACE (tool-using) channels are DECLINED on this backend — securing
//           them needs physical repo isolation (a config/plugin-free worktree),
//           out of scope. Declining is explicit, never a silent tool-less downgrade.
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

import { mkdirSync, readdirSync, writeFileSync, unlinkSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { BackendError, SessionResumeError, sanitizeOps } from "./types.ts";
import type { Backend, BackendResult, SessionSpec, WorkspaceInvocation } from "./types.ts";
import { runCli } from "./subprocess.ts";
import { KeyedQueue } from "../queue.ts";
import { isWriteLeftover } from "../attachments.ts";
import { ATTACHED_FILES_HINT } from "../prompt.ts";
import type { Logger } from "../log.ts";

/** The primary agent every call runs as; defined fresh in each per-call config file. */
export const OPENCODE_AGENT = "stakeholders-tag";

/** Total bytes of attachment files we will push via `-f` in a single call. The daemon caps
 * FRESH downloads per turn (ATTACHMENT_MAX_*), but a full rebuild re-attaches the whole thread
 * dir; beyond this ceiling we fail EXPLICITLY (never a silent drop) rather than emit a request the
 * provider rejects with an opaque error. Generous — a normal thread never approaches it. */
export const MAX_ATTACH_TOTAL_BYTES = 64 * 1024 * 1024;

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

/**
 * The per-call OPENCODE_CONFIG JSON. Pure and exported so the trust-boundary logic — tools off,
 * system prompt out-of-band and interpolation-neutralized, permissions denied — is unit-testable
 * without spawning. `tools: {"*": false}` removes every tool from the model (verified live: no
 * tool events, no tool definitions offered). This is the tool-less config; workspace (tool-using)
 * calls are declined by complete() before reaching here.
 */
export function buildOpencodeConfigJson(args: { system: string }): string {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    permission: { bash: "deny", edit: "deny", webfetch: "deny" },
    agent: {
      [OPENCODE_AGENT]: {
        mode: "primary",
        prompt: neutralizeConfigInterpolation(args.system),
        tools: { "*": false },
      },
    },
  });
}

/**
 * Build the full `opencode run` argv. Pure and exported (buildClaudeArgv precedent) so flag logic
 * stays unit-testable. The prompt is NOT here — it rides stdin (see the -f landmine above).
 */
export function buildOpencodeArgv(args: { model: string; resumeId?: string; files?: string[] }): string[] {
  const argv = ["run", "--format", "json", "--agent", OPENCODE_AGENT, "--model", args.model];
  if (args.resumeId !== undefined) argv.push("--session", args.resumeId);
  for (const f of args.files ?? []) argv.push("-f", f);
  return argv;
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
  supportsWorkspaces = false;
  /** Attachments are PUSHED as message files (-f), not offered via a Read grant — the hint the
   * prompt builders append must not promise a Read tool this backend never grants. */
  attachmentsHint = ATTACHED_FILES_HINT;
  /** The cwd for every call. An isolated git repo (see constructor) so opencode's project-config
   * walk-up STOPS here — no ancestor opencode.json/AGENTS.md/plugins can leak in. Also the session
   * cwd: resume is cwd-scoped and a foreign-cwd resume HANGS, so this must be stable across restarts. */
  defaultCwd: string;
  private bin: string;
  private opencodeDataDir?: string;
  private configDir: string;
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
    mkdirSync(this.defaultCwd, { recursive: true });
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
    this.configDir = resolve(join(args.dataDir, "opencode-configs"));
    mkdirSync(this.configDir, { recursive: true });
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
  }): Promise<BackendResult> {
    // Workspace (tool-using) channels are declined on this backend. opencode auto-discovers and
    // MERGES a project opencode.json / .opencode/plugin from the run cwd OVER our per-call config
    // (verified live; no flag disables it), so running real tools in a channel-bound repo whose
    // content a Write-granted model can mutate would let it re-enable denied tools or execute
    // plugin code past the operator ceiling. Securing that needs physical repo isolation (a
    // config/plugin-free worktree) — out of scope. Decline EXPLICITLY, never a silent tool-less
    // downgrade (F1) — same posture as the pre-parity behavior.
    if (args.workspace !== undefined) {
      // Reached only when a channel was bound while on the claude backend and BACKEND later
      // switched to opencode (workspace_set is rejected up front on opencode — see ops.ts). Name
      // the CLI recovery: workspace_clear is a chat op, but every turn here declines before ops
      // enact, so it can't be chat-cleared.
      throw new BackendError(
        "this channel has a workspace configured, but the opencode backend does not support " +
          "workspace-enabled (tool-using) channels — its config model cannot isolate the bound " +
          "repo's own opencode config/plugins from the tool ceiling. Run " +
          "`yarn admin clear-channel-workspace <channelId>` or switch BACKEND to claude",
      );
    }
    // opencode models are "provider/model" ids. Anything else (e.g. a bare Claude model id from a
    // thread override) is not available here — decline explicitly, never substitute (F1).
    if (!args.model.includes("/")) {
      throw new BackendError(
        `model "${args.model}" is not available on the opencode backend ` +
          `(it expects provider/model ids like "openai/gpt-5.5")`,
      );
    }
    let out: BackendResult | undefined;
    await this.queue.run("opencode", async () => {
      out = await this.runOne(args);
    });
    if (out === undefined) throw new BackendError("opencode call produced no result");
    return out;
  }

  private async runOne(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    session?: SessionSpec;
    attachmentsDir?: string;
  }): Promise<BackendResult> {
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

    const configPath = join(this.configDir, `${randomUUID()}.json`);
    writeFileSync(configPath, buildOpencodeConfigJson({ system: args.system }));
    const argv = buildOpencodeArgv({ model: args.model, resumeId: args.session?.resumeId, files });

    // Deliberate overrides on top of the scrubbed env: OPENCODE_CONFIG is OURS for this call, and
    // the operator's OPENCODE_DATA_DIR (a .env-sourced, hence scrubbed, key) is re-injected so the
    // CLI's own auth/session storage stays where the operator put it.
    const env: NodeJS.ProcessEnv = { OPENCODE_CONFIG: configPath };
    if (this.opencodeDataDir !== undefined && this.opencodeDataDir !== "") {
      env.OPENCODE_DATA_DIR = this.opencodeDataDir;
      env.XDG_DATA_HOME = this.opencodeDataDir;
    }

    const sessionNote =
      args.session?.resumeId !== undefined
        ? `, session=resume:${args.session.resumeId}`
        : args.session !== undefined
          ? ", session=new:(cli-minted)"
          : "";
    this.log.debug(
      `opencode backend: spawning ${this.bin} (model=${args.model}, timeout=${args.timeoutSec}s${sessionNote}` +
        (files.length > 0 ? `, attaching ${files.length} file(s)` : "") +
        ")",
    );

    let stdout: string;
    try {
      ({ stdout } = await runCli(this.bin, argv, {
        stdinData: args.prompt,
        cwd: this.defaultCwd,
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
      try {
        unlinkSync(configPath);
      } catch {
        /* best-effort — the startup sweep catches crash leftovers */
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
      // Bounded: this is a cost optimization, not correctness — clearing merely re-attaches once.
      if (this.attached.size >= 500) this.attached.clear();
      set = new Set();
      this.attached.set(sessionId, set);
    }
    for (const f of files) set.add(f);
  }
}
