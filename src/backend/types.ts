// Backend abstraction: subprocess adapters that take (system, prompt, model,
// timeout) and return structured {reply, ops, modelUsed}. The `name` shows in
// reply footers.

import type { Op } from "../prompt.ts";
import type { CallParams } from "../presets.ts";

/** Structured model output before the adapter stamps the model that served it. */
export interface BackendReply {
  reply: string;
  ops: Op[];
}

export interface BackendResult extends BackendReply {
  /**
   * The model that actually served the request. Footers must show this, never
   * the requested model, so a substitution could never be silent (F1) — in
   * practice both backends either serve the requested model or throw.
   */
  modelUsed: string;
  /**
   * The persistent CLI session id that served this call, when the adapter learned it from the CLI
   * itself. opencode mints its own ids (`ses_...` — there is no create-with-chosen-id flag), so
   * the adapter reads the id back off the event stream and bot.ts persists THIS over the
   * daemon-minted SessionSpec.createId. claude leaves it unset (the daemon-minted id IS the id).
   * Only ever set when the call requested a session — a stateless call's implicit session must
   * never reach the registry.
   */
  sessionId?: string;
}

/**
 * A ceiling-validated, resolved workspace grant (see workspace.ts's resolveWorkspace) — never
 * built from raw chat input. Omitting this arg from Backend.complete() must be byte-identical to
 * today's tool-less behavior. ClaudeBackend runs it in the bound checkout via CLI flags;
 * OpencodeBackend runs it in a stripped, isolated git worktree of the bound repo (see
 * backend/opencode-workspace.ts) and declines grants it can't express safely there.
 */
export interface WorkspaceInvocation {
  cwd: string;
  tools: string[];
  /** Granted+cataloged MCP server names, allowed under dontAsk via `mcp__<name>` patterns. */
  mcpServerNames: string[];
  /** Ready to pass to `--mcp-config`; undefined when no MCP servers are granted. */
  mcpConfigJson?: string;
  /** Per-channel skill ALLOWLIST (ceiling-intersected project skill names); undefined = no
   * allowlist (all project skills stay on). The claude backend enforces it via a computed
   * `skillOverrides` in `--settings`; requires the `Skill` tool in `tools` to invoke any. */
  skills?: string[];
}

/**
 * Per-call CLI session directive (see src/sessions.ts; consumed by BOTH backends). A union so the
 * type itself forbids both-set: `createId` starts a NEW persistent session under a daemon-minted
 * UUID (claude uses it as `--session-id`; opencode ignores it and mints its own id, reported back
 * via BackendResult.sessionId), `resumeId` continues an existing one. Omitting the whole object =
 * the original stateless call — claude passes `--no-session-persistence` (nothing persists);
 * opencode has no such flag, so it leaves an orphan session in its store that the daemon never
 * resumes (a storage residue, never durable context).
 */
export type SessionSpec =
  | { createId: string; resumeId?: undefined }
  | { resumeId: string; createId?: undefined };

export interface Backend {
  /** Short name for footers/logs, e.g. "claude" or "opencode". */
  name: string;
  /** True when the adapter can persist/resume CLI sessions; bot.ts never sends `session` otherwise. */
  supportsSessions: boolean;
  /** True when the adapter can Read local attachment files; bot.ts never downloads them otherwise. */
  supportsAttachments: boolean;
  /** True when the adapter runs workspace (tool-using) calls at all. False makes the daemon
   * reject `workspace_set` at the op layer, so a channel is never bound to a backend that would
   * decline every one of its turns (and could no longer be chat-cleared). Adapters that support
   * workspaces but not every ceiling-valid grant refine this via validateWorkspaceGrant. */
  supportsWorkspaces: boolean;
  /** True when the adapter honors per-call CallParams (presets.ts) — opencode maps them onto
   * `--variant` + agent-level config passthrough. False (claude) makes ops.ts reject a preset_set
   * carrying params and bot.ts decline an `@preset` reference whose stored row carries them; the
   * adapter additionally throws on non-empty callParams as a backstop (hand-edited presets.json). */
  supportsCallParams: boolean;
  /**
   * Optional adapter-specific preflight for a workspace grant about to be PERSISTED (ops.ts's
   * workspace_set). The operator ceiling says what is ALLOWED; this says whether THIS adapter can
   * actually RUN it (opencode: bare tool names only, no MCP, an explicit skills allowlist, and a
   * git-repo toplevel as the root). It closes the SET-TIME window: a grant the adapter would
   * decline at call time can't be bound in the first place — which matters because such a grant
   * throws on EVERY later turn including the `workspace_clear` that would undo it (ops enact only
   * after the backend call), so chat can't recover it (CLI `clear-channel-workspace` can). It does
   * NOT close POST-BIND drift — a later ceiling change or a deleted bound repo can still make a
   * once-runnable grant undeclinable; that residual is CLI-recoverable and the call-time error
   * names the escape. Omitted (claude) = every ceiling-valid grant is runnable.
   *
   * An ok verdict may carry a `warning`: a RUNNABLE grant with a known operational footgun (e.g.
   * opencode: relative-path remote URLs, which break pushes from the isolation worktree). ops.ts
   * appends it to the workspace_set confirmation so the binding admin sees it once, up front —
   * warnings never block the bind.
   */
  validateWorkspaceGrant?(request: {
    cwd: string;
    tools: string[];
    mcpServerNames: string[];
    skills?: string[];
  }): Promise<{ ok: true; warning?: string } | { ok: false; reason: string }>;
  /**
   * How the adapter delivers `attachmentsDir` files. True/omitted = via a scoped Read GRANT
   * (claude): bot.ts then withholds attachments in workspace channels whose grant lacks bare
   * `Read`, because the grant would add a tool the operator ceiling never approved (and the bound
   * repo's project settings could widen its scope past the attachments dir). False = pushed into
   * the message itself (opencode `-f`): no tool grant is involved, so workspace channels keep
   * their attachments regardless of the tool set. Omitted defaults to the fail-closed grant rule.
   */
  attachmentsViaReadGrant?: boolean;
  /** Attachment-usage wording for the user prompt when this adapter's delivery mechanism differs
   * from the claude Read-grant default (prompt.ts's ATTACHMENTS_HINT) — e.g. opencode pushes files
   * onto the message with `-f`. Omitted = the default hint. */
  attachmentsHint?: string;
  /**
   * The cwd non-workspace calls run under, when stable. Sessions are cwd-scoped (verified live:
   * `--resume` only finds sessions created under the same cwd), so bot.ts stores it per session
   * record and invalidates the record when the effective cwd changes (e.g. a workspace rebind).
   */
  defaultCwd?: string;
  /**
   * The cwd a WORKSPACE turn's CLI session is actually created under, when it differs from the
   * bound root. opencode runs workspace calls in an isolation worktree whose path is derived from
   * DATA_DIR, so a DATA_DIR move changes it while the bound root does not — bot.ts records THIS as
   * the session cwd so its own cwd-change check invalidates a pre-move session (else the resume
   * hangs, foreign-cwd, on every affected thread). Omitted (claude) = the session cwd IS the bound
   * root, so bot.ts uses `workspace.cwd`.
   */
  workspaceSessionCwd?(workspace: WorkspaceInvocation): string | undefined;
  complete(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
    session?: SessionSpec;
    /** Absolute daemon-curated dir with this thread's downloaded attachments. Delivery is
     * adapter-specific: claude grants Read scoped to exactly this dir (backend/claude.ts); opencode
     * pushes the dir's files onto the message via `-f` with no tool (backend/opencode.ts). */
    attachmentsDir?: string;
    /** Validated call params for THIS call (a resolved `@preset` reference — see presets.ts).
     * Only ever set when supportsCallParams; adapters re-validate values before they touch argv
     * or config (defense vs a hand-edited store) and claude throws on any non-empty value. */
    callParams?: CallParams;
    /** Agent name override for THIS call (opencode: the config agent key AND `--agent` value —
     * a preset turn runs as its preset's name; claude ignores it, no agent concept). Must be a
     * normalizePresetName-shaped token; adapters treat anything else as a BackendError. */
    agentName?: string;
  }): Promise<BackendResult>;
}

export class BackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendError";
  }
}

/**
 * A session-shaped failure the caller can recover from by rebuilding the full context in a fresh
 * session: `--resume` of a session the CLI no longer has ("No conversation found with session ID",
 * e.g. after its cleanupPeriodDays GC) or a `--session-id` collision ("already in use"). bot.ts
 * catches exactly this class and retries ONCE with a full transcript + new UUID — any other
 * BackendError stays a normal explicit failure.
 */
export class SessionResumeError extends BackendError {
  constructor(message: string) {
    super(message);
    this.name = "SessionResumeError";
  }
}

/** Keep only array items that look like ops ({op: string}); shared by both backends. */
export function sanitizeOps(value: unknown): Op[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (o): o is Op => typeof o === "object" && o !== null && typeof (o as { op?: unknown }).op === "string",
  );
}
