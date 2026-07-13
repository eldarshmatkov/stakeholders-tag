// Fallback backend: `opencode run --format json --model <provider/model>`.
// The system prompt is prepended into the prompt text (opencode has no
// separate --system-prompt for `run`). Output is parsed defensively: we accept
// line-delimited JSON events (accumulating text parts) or plain text, then
// extract the trailing JSON object matching our schema from the accumulated
// text; if none is found, the whole text becomes `reply` with no ops.
//
// NOTE: intentionally not verified against a live opencode install (may not be
// authed on this machine) — every parse path degrades gracefully.

import { BackendError, sanitizeOps } from "./types.ts";
import type { Backend, BackendResult, SessionSpec, WorkspaceInvocation } from "./types.ts";
import { runCli } from "./subprocess.ts";
import type { Logger } from "../log.ts";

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

export class OpencodeBackend implements Backend {
  name = "opencode";
  /** No session/attachment support: bot.ts checks these and falls back to the stateless
   * full-transcript flow with filename-only attachment labels (the pre-feature behavior). */
  supportsSessions = false;
  supportsAttachments = false;
  private bin: string;
  private dataDir?: string;
  private log: Logger;

  constructor(args: { bin: string; dataDir?: string; log: Logger }) {
    this.bin = args.bin;
    this.dataDir = args.dataDir;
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
    // Workspace-enabled (tool-using) channels are ClaudeBackend-only today. Never silently drop
    // the grant and fall back to plain Q&A (F1's "never silent" precedent) — decline explicitly.
    if (args.workspace !== undefined) {
      throw new BackendError(
        "this channel has a workspace configured, but the opencode backend does not support " +
          "workspace-enabled (tool-using) channels yet — clear the workspace or switch BACKEND to claude",
      );
    }
    // bot.ts gates on supportsSessions/supportsAttachments, so these should never arrive here —
    // if one does, that's a wiring bug worth failing loudly on, never a silent downgrade.
    if (args.session !== undefined || args.attachmentsDir !== undefined) {
      throw new BackendError("the opencode backend does not support CLI sessions or attachment reading");
    }
    // opencode models are "provider/model" ids. Anything else (e.g. a bare
    // Claude model id from a thread override) is not available here — decline
    // explicitly rather than silently substituting another model (F1).
    if (!args.model.includes("/")) {
      throw new BackendError(
        `model "${args.model}" is not available on the opencode backend ` +
          `(it expects provider/model ids like "openai/gpt-5.5")`,
      );
    }
    const fullPrompt = `${args.system}\n\n---\n\n${args.prompt}`;
    // Only the deliberate overrides — runCli starts from the scrubbed process.env and applies these
    // on top, so OPENCODE_DATA_DIR survives even though it is a .env-sourced (hence scrubbed) key.
    const env: NodeJS.ProcessEnv = {};
    if (this.dataDir !== undefined && this.dataDir !== "") {
      env.OPENCODE_DATA_DIR = this.dataDir;
      env.XDG_DATA_HOME = this.dataDir;
    }
    this.log.debug(`opencode backend: spawning ${this.bin} (model=${args.model}, timeout=${args.timeoutSec}s)`);

    const { stdout } = await runCli(this.bin, ["run", "--format", "json", "--model", args.model, fullPrompt], {
      env,
      timeoutSec: args.timeoutSec,
      name: "opencode",
    });

    const text = accumulateOpencodeText(stdout);
    if (text === "") throw new BackendError("opencode produced no output");
    const structured = findLastJsonObject(text);
    if (structured !== null) {
      return { reply: structured.reply, ops: sanitizeOps(structured.ops), modelUsed: args.model };
    }
    return { reply: text, ops: [], modelUsed: args.model };
  }
}
