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

export interface Backend {
  /** Short name for footers/logs, e.g. "claude" or "opencode". */
  name: string;
  complete(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
  }): Promise<BackendResult>;
}

export class BackendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackendError";
  }
}

/** Keep only array items that look like ops ({op: string}); shared by both backends. */
export function sanitizeOps(value: unknown): Op[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (o): o is Op => typeof o === "object" && o !== null && typeof (o as { op?: unknown }).op === "string",
  );
}
