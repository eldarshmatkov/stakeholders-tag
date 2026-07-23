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
import { BackendError, SessionResumeError, sanitizeOps } from "./types.ts";
import type { Backend, BackendReply, BackendResult, SessionSpec, WorkspaceInvocation } from "./types.ts";
import { runCli } from "./subprocess.ts";
import { bareToolName, listWorkspaceSkills, computeSkillOverrides, workspaceGrantsTool } from "../workspace.ts";
import { hasAnyParam } from "../presets.ts";
import type { CallParams } from "../presets.ts";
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
/**
 * The `--settings` JSON for a workspace call, or undefined for the tool-less path.
 *
 * SKILLS (verified live against claude 2.1.207 — the CLI has NO per-skill allow/deny FLAG:
 * `--allowedTools "Skill(x)"` ignores the name, `--disallowedTools "Skill(x)"` HANGS. The official
 * per-skill gate is instead `skillOverrides` in settings, passed here via `--settings`):
 *   - `disableBundledSkills: true` — always for a workspace call, so the daemon host's bundled
 *     skills (/code-review, /debug, /loop, …) never apply to a channel-configured workspace
 *     (closes a real leak: they were invocable before, despite --setting-sources project).
 *   - `skillOverrides: { <name>: "off" }` for every project skill NOT in the grant's allowlist —
 *     "off" hides the skill AND rejects it cleanly on invocation (no hang). Absent skills default
 *     "on", so with no allowlist only bundled skills are removed and all project skills stay on.
 * `catalog` is the root's project skill/command names (read from cwd); pure otherwise.
 */
export function buildWorkspaceSettingsJson(workspace: WorkspaceInvocation, catalog: string[]): string {
  const settings: { disableBundledSkills: true; skillOverrides?: Record<string, "off"> } = {
    disableBundledSkills: true,
  };
  const overrides = computeSkillOverrides(catalog, workspace.skills);
  if (Object.keys(overrides).length > 0) settings.skillOverrides = overrides;
  return JSON.stringify(settings);
}

export function buildClaudeArgv(args: {
  model: string;
  system: string;
  workspace?: WorkspaceInvocation;
  /** Precomputed `--settings` JSON for a workspace call (see buildWorkspaceSettingsJson). */
  settingsJson?: string;
  /** Create/resume a persistent CLI session; omitted = stateless `--no-session-persistence`. */
  session?: SessionSpec;
  /** Grants Read scoped to exactly this absolute directory (this thread's downloaded attachments). */
  attachmentsDir?: string;
}): string[] {
  const tools = args.workspace?.tools ?? [];
  // --tools only understands bare built-in tool names, NOT scoped patterns like "Bash(git *)"
  // (that's --allowedTools's job) — verified live: passing a scoped pattern to --tools hangs
  // the CLI indefinitely instead of erroring. Strip any "(...)" suffix and dedupe before --tools;
  // --allowedTools gets the full, unmodified (possibly scoped) strings.
  const bareTools = [...new Set(tools.map(bareToolName))];
  const allowedTools = workspaceAllowedTools(args.workspace);
  // Defense-in-depth twin of bot.ts's fetchTurnAttachments gate: a workspace call may only carry
  // the attachments Read grant when the operator ceiling already granted Read there — otherwise
  // this would add a tool the ceiling never approved, and the bound repo's own project settings
  // (--setting-sources project) could widen its scope beyond the attachments dir.
  const attachmentsDir =
    args.workspace !== undefined && args.attachmentsDir !== undefined && !workspaceGrantsTool(args.workspace, "Read")
      ? undefined
      : args.attachmentsDir;
  if (attachmentsDir !== undefined) {
    // The scoped rule below is comma-joined into ONE --allowedTools value (the verified multi-rule
    // delimiter) and delimited by parens — a DATA_DIR path containing either would silently split
    // into garbage rules that deny every read while the transcript promises the files are
    // readable. Explicit error (repo rule: never silent), aimed at the operator's DATA_DIR choice.
    if (/[,()]/.test(attachmentsDir)) {
      throw new BackendError(
        `attachments directory path contains ',' '(' or ')' which the CLI's --allowedTools syntax cannot express: ` +
          `${attachmentsDir} — move DATA_DIR to a path without those characters`,
      );
    }
    if (!bareTools.includes("Read")) bareTools.push("Read");
    // Permission-rule path patterns treat a SINGLE leading "/" as project-relative; an absolute
    // filesystem path needs the "//" prefix (verified live: with one slash every read is denied).
    // attachmentsDir is absolute (attachments.ts resolves it), so one more "/" yields exactly that.
    allowedTools.push(`Read(/${attachmentsDir}/**)`);
  }
  const allowedToolsArg = allowedTools.join(",");
  const argv = ["-p", "--output-format", "json", "--json-schema", JSON.stringify(RESPONSE_SCHEMA), "--tools", bareTools.join(",")];
  if (args.workspace !== undefined || attachmentsDir !== undefined) {
    // Every tool-granting call runs with dontAsk (never prompt/hang headless — no TTY exists
    // to answer a prompt anyway). --allowedTools pre-approves exactly the granted, ceiling-
    // intersected tools + MCP servers (plus the scoped attachments Read); dontAsk denies anything
    // else. This is unconditional for a workspace call: an MCP-only grant (empty tools) must
    // still get dontAsk, or the call would hang/deny — see src/workspace.ts's permissionMode note.
    if (allowedToolsArg !== "") argv.push("--allowedTools", allowedToolsArg);
    argv.push("--permission-mode", "dontAsk");
  }
  // Sessions (verified live against 2.1.207): --session-id creates under our UUID, --resume
  // continues one — both persist the jsonl, so --no-session-persistence must be ABSENT then.
  // Stateless calls keep it so nothing accumulates under ~/.claude/projects.
  if (args.session?.createId !== undefined) {
    argv.push("--session-id", args.session.createId);
  } else if (args.session?.resumeId !== undefined) {
    argv.push("--resume", args.session.resumeId);
  } else {
    argv.push("--no-session-persistence");
  }
  argv.push("--strict-mcp-config");
  if (args.workspace?.mcpConfigJson !== undefined) {
    argv.push("--mcp-config", args.workspace.mcpConfigJson);
  }
  if (args.workspace !== undefined || attachmentsDir !== undefined) {
    // EVERY tool-granting call excludes the bot HOST's own personal ~/.claude/settings.json
    // (hooks, permission allow-rules, mcpServers) — only the effective cwd's checked-in project
    // config loads. For a workspace that's the bound repo; for an attachment-only call the cwd is
    // the empty DATA_DIR/claude-cwd, i.e. no settings at all. Without this, a host-level
    // `permissions.allow: ["Read"]` would pre-approve EVERY path under dontAsk on any call that
    // carries the scoped attachments Read grant (allow rules union — the scoped rule only adds).
    argv.push("--setting-sources", "project");
  }
  if (args.workspace !== undefined) {
    // Per-channel skill control (see buildWorkspaceSettingsJson): disables host bundled skills and
    // turns off any project skill outside the grant's allowlist. Two gates stack: the `Skill` tool
    // must be granted to invoke ANY skill (tool ceiling), and skillOverrides restricts WHICH.
    if (args.settingsJson !== undefined) argv.push("--settings", args.settingsJson);
  }
  argv.push("--model", args.model, "--system-prompt", args.system);
  return argv;
}

/** Session-shaped CLI failures recoverable by "new session + full rebuild" (verified stderr text):
 * a resume of a session the CLI no longer has, or a --session-id collision. Exported (pure) so the
 * classification is unit-testable without spawning the real CLI. */
export function isSessionShapedCliError(message: string): boolean {
  return /No conversation found with session ID|Session ID .{0,80} is already in use/i.test(message);
}

export class ClaudeBackend implements Backend {
  name = "claude";
  supportsSessions = true;
  supportsAttachments = true;
  supportsWorkspaces = true;
  /** The claude CLI has no per-call variant/reasoning/temperature knobs — preset_set rejects
   * params on this backend and bot.ts declines an @preset carrying them; complete() below throws
   * as the last-resort backstop (a hand-edited presets.json row must fail loudly, never spawn). */
  supportsCallParams = false;
  /** Attachments arrive via a scoped Read GRANT, so workspace channels only get them when the
   * operator grant already includes bare Read (see Backend.attachmentsViaReadGrant). */
  attachmentsViaReadGrant = true;
  /** Also the session cwd for non-workspace calls — resume is cwd-scoped (see types.ts). */
  defaultCwd: string;
  private bin: string;
  private log: Logger;

  constructor(args: { bin: string; dataDir: string; log: Logger }) {
    this.bin = args.bin;
    // Empty working dir under DATA_DIR so no project CLAUDE.md leaks into calls.
    this.defaultCwd = resolve(join(args.dataDir, "claude-cwd"));
    mkdirSync(this.defaultCwd, { recursive: true });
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
    /** Accepted and ignored — claude has no agent concept (see Backend.complete). */
    agentName?: string;
  }): Promise<BackendResult> {
    // Backstop, BEFORE any spawn: bot.ts/ops.ts already gate params on supportsCallParams, so the
    // only way here is a hand-edited presets.json — decline explicitly, never silently drop them.
    if (hasAnyParam(args.callParams)) {
      throw new BackendError(
        "call params (variant/reasoning/verbosity/temperature) are not supported on the claude backend",
      );
    }
    // Workspace calls get a --settings JSON that (a) removes host bundled skills and (b) enforces
    // the grant's skill allowlist by turning catalog-minus-grant skills off (see claude.ts notes).
    const settingsJson =
      args.workspace !== undefined
        ? buildWorkspaceSettingsJson(args.workspace, listWorkspaceSkills(args.workspace.cwd))
        : undefined;
    const argv = buildClaudeArgv({
      model: args.model,
      system: args.system,
      workspace: args.workspace,
      settingsJson,
      session: args.session,
      attachmentsDir: args.attachmentsDir,
    });

    const cwd = args.workspace?.cwd ?? this.defaultCwd;
    const allowedToolsArg = workspaceAllowedTools(args.workspace).join(",");
    const sessionNote =
      args.session?.createId !== undefined
        ? `, session=new:${args.session.createId}`
        : args.session?.resumeId !== undefined
          ? `, session=resume:${args.session.resumeId}`
          : "";
    this.log.debug(
      `claude backend: spawning ${this.bin} (model=${args.model}, timeout=${args.timeoutSec}s${sessionNote}` +
        (args.workspace !== undefined ? `, workspace cwd=${cwd}, tools=${allowedToolsArg || "(none)"})` : ")"),
    );
    let stdout: string;
    try {
      ({ stdout } = await runCli(this.bin, argv, {
        stdinData: args.prompt,
        cwd,
        timeoutSec: args.timeoutSec,
        name: "claude",
      }));
    } catch (err) {
      // Re-classify session-shaped failures so bot.ts can rebuild-and-retry; everything else
      // stays a plain BackendError (explicit decline in the thread, as always).
      if (err instanceof BackendError && args.session !== undefined && isSessionShapedCliError(err.message)) {
        throw new SessionResumeError(err.message);
      }
      throw err;
    }
    // The CLI serves exactly the model passed via --model (or errors out). The parse is inside
    // the same classification: a session-shaped failure can also surface as an is_error envelope
    // on exit 0 (not only as stderr + exit 1), and missing it here would turn a recoverable
    // lost-session into a hard ❌ decline instead of the one-shot full rebuild.
    try {
      return { ...parseClaudeEnvelope(stdout), modelUsed: args.model };
    } catch (err) {
      if (err instanceof BackendError && args.session !== undefined && isSessionShapedCliError(err.message)) {
        throw new SessionResumeError(err.message);
      }
      throw err;
    }
  }
}
