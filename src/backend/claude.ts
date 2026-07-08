// Primary backend: headless `claude -p` on the Claude Code subscription.
//
// Invocation (empirically verified against claude CLI 2.1.201):
//   claude -p --output-format json --json-schema '<inline JSON schema>' \
//     --tools "" --no-session-persistence --strict-mcp-config \
//     --model <model> --system-prompt <system>
// with the user prompt written to stdin. `--json-schema` accepts inline JSON.
//
// Envelope (verified): a single JSON object on stdout containing, among others:
//   type:"result", subtype:"success", is_error:boolean,
//   result:"<string that itself contains the structured JSON>",
//   structured_output:{reply, ops}   <- already-parsed object, preferred
// We prefer `structured_output`; fall back to JSON.parse(result); finally treat
// `result` as a plain-text reply with no ops.

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { RESPONSE_SCHEMA } from "../prompt.ts";
import { BackendError, sanitizeOps } from "./types.ts";
import type { Backend, BackendReply, BackendResult, WorkspaceInvocation } from "./types.ts";
import { runCli } from "./subprocess.ts";
import type { Logger } from "../log.ts";

/** Extract {reply, ops} from the claude CLI JSON envelope (tolerates both shapes). */
export function parseClaudeEnvelope(stdout: string): BackendReply {
  let envelope: Record<string, unknown>;
  try {
    envelope = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    throw new BackendError(`claude CLI printed non-JSON output: ${stdout.slice(0, 200)}`);
  }
  if (envelope.is_error === true) {
    const detail = typeof envelope.result === "string" ? envelope.result : JSON.stringify(envelope).slice(0, 300);
    throw new BackendError(`claude CLI reported an error: ${detail.slice(0, 300)}`);
  }

  // Preferred: already-parsed structured output.
  const so = envelope.structured_output;
  if (typeof so === "object" && so !== null && typeof (so as { reply?: unknown }).reply === "string") {
    const obj = so as { reply: string; ops?: unknown };
    return { reply: obj.reply, ops: sanitizeOps(obj.ops) };
  }

  // Fallback: `result` is a string that itself contains the structured JSON.
  if (typeof envelope.result === "string") {
    try {
      const parsed = JSON.parse(envelope.result) as { reply?: unknown; ops?: unknown };
      if (typeof parsed === "object" && parsed !== null && typeof parsed.reply === "string") {
        return { reply: parsed.reply, ops: sanitizeOps(parsed.ops) };
      }
    } catch {
      /* not JSON — fall through */
    }
    return { reply: envelope.result, ops: [] };
  }

  throw new BackendError("claude CLI envelope contained neither structured_output nor result");
}

/** The `--allowedTools` values for a workspace grant: the granted tools (scoped patterns kept
 * verbatim) plus one `mcp__<server>` prefix per granted MCP server (which pre-approves all of that
 * server's `mcp__<server>__<tool>` tools). Empty for a tool-less/no-workspace call. */
export function workspaceAllowedTools(workspace: WorkspaceInvocation | undefined): string[] {
  if (workspace === undefined) return [];
  return [...workspace.tools, ...workspace.mcpServerNames.map((n) => `mcp__${n}`)];
}

/**
 * Build the full `claude -p` argv. Pure and exported so the flag logic — especially the
 * workspace/permission-mode/MCP interplay — is unit-testable without spawning a subprocess.
 * When `workspace` is undefined the argv is byte-identical to the plain tool-less Q&A path (the
 * overwhelming majority of channels): `--tools ""`, no `--allowedTools`, no `--permission-mode`.
 */
export function buildClaudeArgv(args: { model: string; system: string; workspace?: WorkspaceInvocation }): string[] {
  const tools = args.workspace?.tools ?? [];
  // --tools only understands bare built-in tool names, NOT scoped patterns like "Bash(git *)"
  // (that's --allowedTools's job) — verified live: passing a scoped pattern to --tools hangs
  // the CLI indefinitely instead of erroring. Strip any "(...)" suffix and dedupe before --tools;
  // --allowedTools gets the full, unmodified (possibly scoped) strings.
  const bareTools = [...new Set(tools.map((t) => (t.includes("(") ? t.slice(0, t.indexOf("(")).trim() : t)))];
  const allowedToolsArg = workspaceAllowedTools(args.workspace).join(",");
  const argv = ["-p", "--output-format", "json", "--json-schema", JSON.stringify(RESPONSE_SCHEMA), "--tools", bareTools.join(",")];
  if (args.workspace !== undefined) {
    // Every workspace-enabled call runs with dontAsk (never prompt/hang headless — no TTY exists
    // to answer a prompt anyway). --allowedTools pre-approves exactly the granted, ceiling-
    // intersected tools + MCP servers; dontAsk denies anything else. This is unconditional for a
    // workspace call: an MCP-only grant (empty tools) must still get dontAsk, or the call would
    // hang/deny — see src/workspace.ts's permissionMode note.
    if (allowedToolsArg !== "") argv.push("--allowedTools", allowedToolsArg);
    argv.push("--permission-mode", "dontAsk");
  }
  argv.push("--no-session-persistence", "--strict-mcp-config");
  if (args.workspace?.mcpConfigJson !== undefined) {
    argv.push("--mcp-config", args.workspace.mcpConfigJson);
  }
  if (args.workspace !== undefined) {
    // Exclude the bot HOST's own personal ~/.claude/settings.json (hooks, mcpServers, model
    // defaults) from ever applying to a channel-configured workspace — only the target repo's
    // own checked-in project config loads. This is also the de facto skill gate: the CLI has no
    // per-skill flag, so only whatever `.claude/skills/` already ships in the operator-approved
    // repo is reachable.
    argv.push("--setting-sources", "project");
  }
  argv.push("--model", args.model, "--system-prompt", args.system);
  return argv;
}

export class ClaudeBackend implements Backend {
  name = "claude";
  private bin: string;
  private cwd: string;
  private log: Logger;

  constructor(args: { bin: string; dataDir: string; log: Logger }) {
    this.bin = args.bin;
    // Empty working dir under DATA_DIR so no project CLAUDE.md leaks into calls.
    this.cwd = resolve(join(args.dataDir, "claude-cwd"));
    mkdirSync(this.cwd, { recursive: true });
    this.log = args.log;
  }

  async complete(args: {
    system: string;
    prompt: string;
    model: string;
    timeoutSec: number;
    workspace?: WorkspaceInvocation;
  }): Promise<BackendResult> {
    const argv = buildClaudeArgv({ model: args.model, system: args.system, workspace: args.workspace });

    const cwd = args.workspace?.cwd ?? this.cwd;
    const allowedToolsArg = workspaceAllowedTools(args.workspace).join(",");
    this.log.debug(
      `claude backend: spawning ${this.bin} (model=${args.model}, timeout=${args.timeoutSec}s` +
        (args.workspace !== undefined ? `, workspace cwd=${cwd}, tools=${allowedToolsArg || "(none)"})` : ")"),
    );
    const { stdout } = await runCli(this.bin, argv, {
      stdinData: args.prompt,
      cwd,
      timeoutSec: args.timeoutSec,
      name: "claude",
    });
    // The CLI serves exactly the model passed via --model (or errors out).
    return { ...parseClaudeEnvelope(stdout), modelUsed: args.model };
  }
}
