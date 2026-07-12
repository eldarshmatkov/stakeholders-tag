// Backend abstraction: subprocess adapters that take (system, prompt, model,
// timeout) and return structured {reply, ops, modelUsed}. The `name` shows in
// reply footers.

import type { Op } from "../prompt.ts";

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
}

/**
 * A ceiling-validated, resolved workspace grant (see workspace.ts's resolveWorkspace) — never
 * built from raw chat input. Omitting this arg from Backend.complete() must be byte-identical to
 * today's tool-less behavior; only ClaudeBackend acts on it (opencode has no equivalent yet).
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
 * Per-call CLI session directive (claude backend only — see src/sessions.ts). A union so the
 * type itself forbids both-set: `createId` starts a NEW persistent session under a daemon-minted
 * UUID, `resumeId` continues an existing one (the two adapters used to disagree on which won when
 * both were present). Omitting the whole object = the original stateless call
 * (`--no-session-persistence`), byte-identical to pre-session behavior.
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
  /**
   * The cwd non-workspace calls run under, when stable. Sessions are cwd-scoped (verified live:
   * `--resume` only finds sessions created under the same cwd), so bot.ts stores it per session
   * record and invalidates the record when the effective cwd changes (e.g. a workspace rebind).
   */
  defaultCwd?: string;
  complete(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
    session?: SessionSpec;
    /** Absolute daemon-curated dir with this thread's downloaded attachments; the adapter grants
     * the model Read access scoped to exactly this directory (see backend/claude.ts). */
    attachmentsDir?: string;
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
