// Configuration: tiny hand-rolled .env loader + typed config from process.env.
// No secrets in code — BOT_TOKEN must come from the environment.

import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { LogLevel } from "./log.ts";
import type { AdminBootstrap } from "./admin.ts";

export type BackendName = "claude" | "opencode";

/** Strip trailing slashes; the single base-URL normalizer (used by REST + WS). */
export function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

export interface Config {
  mattermostUrl: string;
  botToken: string;
  backend: BackendName;
  claudeBin: string;
  claudeModel: string;
  opencodeBin: string;
  opencodeModel: string;
  opencodeDataDir?: string;
  /** The configured backend's default model (claudeModel or opencodeModel). */
  defaultModel: string;
  dataDir: string;
  allowedModels: string[];
  /** alias (lowercase) -> full model id, derived from allowedModels */
  modelAliases: Record<string, string>;
  botTimeoutSec: number;
  threadWindow: number;
  channelHistoryLimit: number;
  logLevel: LogLevel;
  /** First-run-only seed for DATA_DIR/admin.json; ignored once that file exists (see admin.ts). */
  adminBootstrap: AdminBootstrap;
  /**
   * Operator-declared ceiling for chat-driven workspace config (src/workspace.ts): the ONLY
   * directories/tools a `workspace_set` op may ever bind a channel to, no matter what an admin
   * asks for in chat. Env-only (unlike admin.json) so widening it always requires a restart —
   * the ceiling can never silently grow. Empty roots means the feature is off entirely.
   */
  workspaceRoots: Record<string, string>;
  workspaceAllowedTools: string[];
  /** Operator allowlist of project skill names a `workspace_set` grant may enable per channel
   * (env-only, restart-required, same tier as workspaceAllowedTools). Empty = no skills grantable. */
  workspaceAllowedSkills: string[];
  /** Path to an operator-authored MCP server catalog JSON file; chat can only select names from it. */
  workspaceMcpCatalogFile?: string;
  /** Timeout ceiling for workspace-enabled (tool-using) backend calls; falls back to botTimeoutSec. */
  workspaceTimeoutSec: number;
  /** Minutes before a pending stakeholder question gets its one reminder post; 0 disables nudges. */
  nudgeAfterMinutes: number;
  /**
   * Per-thread CLI session resume (see sessions.ts). True (default): each thread keeps one
   * persistent backend CLI session and later turns send only the NEW posts; false: the original
   * stateless-per-turn behavior (full transcript every call). Both backends support it: claude
   * via daemon-minted --session-id/--resume, opencode via CLI-minted ids returned through
   * BackendResult.sessionId and resumed with --session.
   */
  sessionsEnabled: boolean;
  /** Download Mattermost post attachments and give the model their content (claude: a scoped Read
   * grant; opencode: `-f` message attachment). */
  attachmentsEnabled: boolean;
  /** Per-file size cap for downloaded attachments, in bytes (ATTACHMENT_MAX_MB). */
  attachmentMaxBytes: number;
  /** Max attachments fetched per turn, newest posts first (ATTACHMENT_MAX_FILES). */
  attachmentMaxFiles: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/**
 * Keys that loadDotEnv actually populated from the .env file (i.e. were absent from the real
 * environment before load). Backend subprocesses scrub these from their inherited environment —
 * see src/backend/subprocess.ts — which blocks direct `printenv` exposure. This is NOT filesystem
 * isolation: a Bash-granted workspace runs as the daemon's OS account and can read an accessible
 * `.env` file or other same-user credentials. Keys the operator exported in their own shell are
 * NOT recorded and NOT scrubbed (they were set deliberately and the CLI may need them). Populated
 * once at startup.
 */
export const dotenvKeys = new Set<string>();

/**
 * Minimal .env loader: KEY=VALUE lines, ignores comments/blank lines,
 * never overrides variables already present in process.env.
 */
export function loadDotEnv(path = ".env", env: NodeJS.ProcessEnv = process.env): void {
  const file = resolve(path);
  if (!existsSync(file)) return;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // strip one layer of matching quotes
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== "" && env[key] === undefined) {
      env[key] = value;
      dotenvKeys.add(key);
    }
  }
}

const DEFAULT_ALLOWED_MODELS = "claude-opus-4-8,claude-sonnet-5,claude-haiku-4-5-20251001";

/**
 * Parse an env int; absent/empty falls back, but a MALFORMED or below-`min` value fails LOUD
 * (ConfigError, repo rule: explicit errors, never silence). The old silent fallback widened
 * operator-tightened limits: ATTACHMENT_MAX_MB=0.5 became the 10MB default (20x looser) with no
 * log. Pass min 0 where 0 means "feature off".
 */
function intOr(name: string, value: string | undefined, fallback: number, min = 1): number {
  if (value === undefined || value.trim() === "") return fallback;
  const trimmed = value.trim();
  const n = /^-?\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
  if (!Number.isFinite(n) || n < min) {
    throw new ConfigError(`${name} must be an integer >= ${min}, got "${value}"`);
  }
  return n;
}

/** Parse an env boolean: true/1/yes/on and false/0/no/off (case-insensitive); anything else falls back. */
export function boolOr(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return fallback;
}

/** Comma list -> trimmed, non-empty entries. */
function splitCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/**
 * Parse `WORKSPACE_ROOTS` ("name:/abs/path,name2:/abs/path2") into a name->path map — the
 * operator ceiling `workspace_set` ops are validated against (src/workspace.ts). Fails loud
 * (ConfigError), not silently-drop, because a malformed ceiling entry is an operator mistake
 * worth surfacing at startup, unlike a stray blank CSV entry elsewhere in this file.
 */
export function parseWorkspaceRoots(value: string | undefined): Record<string, string> {
  const roots: Record<string, string> = {};
  for (const entry of splitCsv(value)) {
    const colon = entry.indexOf(":");
    if (colon <= 0 || colon === entry.length - 1) {
      throw new ConfigError(`WORKSPACE_ROOTS entry "${entry}" must look like "name:/absolute/path"`);
    }
    const name = entry.slice(0, colon).trim();
    const path = entry.slice(colon + 1).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      throw new ConfigError(`WORKSPACE_ROOTS name "${name}" must be alphanumeric (with "_"/"-" only)`);
    }
    if (!path.startsWith("/")) {
      throw new ConfigError(`WORKSPACE_ROOTS path for "${name}" must be an absolute path, got "${path}"`);
    }
    roots[name] = path;
  }
  return roots;
}

/** Build alias map: opus/sonnet/haiku -> first allowed model containing that substring. */
export function buildAliases(allowedModels: string[]): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const alias of ["opus", "sonnet", "haiku"]) {
    const hit = allowedModels.find((m) => m.toLowerCase().includes(alias));
    if (hit !== undefined) aliases[alias] = hit;
  }
  return aliases;
}

export interface LoadConfigOptions {
  /** False for admin-cli commands that only touch admin.json and never call the live Mattermost API. */
  requireBotToken?: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: LoadConfigOptions = {}): Config {
  const requireBotToken = opts.requireBotToken ?? true;
  const botToken = env.BOT_TOKEN ?? "";
  if (requireBotToken && botToken.trim() === "") {
    throw new ConfigError(
      "BOT_TOKEN is not set. Create a bot access token in Mattermost (or run scripts/mattermost-up.sh) " +
        "and put it in .env or the environment.",
    );
  }

  const backendRaw = (env.BACKEND ?? "claude").toLowerCase();
  if (backendRaw !== "claude" && backendRaw !== "opencode") {
    throw new ConfigError(`BACKEND must be "claude" or "opencode", got "${env.BACKEND}"`);
  }
  const backend: BackendName = backendRaw === "opencode" ? "opencode" : "claude";

  const allowedModels = splitCsv(env.ALLOWED_MODELS ?? DEFAULT_ALLOWED_MODELS);

  const levelRaw = (env.LOG_LEVEL ?? "info").toLowerCase();
  const logLevel: LogLevel =
    levelRaw === "debug" || levelRaw === "info" || levelRaw === "warn" || levelRaw === "error"
      ? levelRaw
      : "info";

  const claudeModel = env.CLAUDE_MODEL ?? "claude-opus-4-8";
  const opencodeModel = env.OPENCODE_MODEL ?? "openai/gpt-5.6-terra";
  const botTimeoutSec = intOr("BOT_TIMEOUT_SEC", env.BOT_TIMEOUT_SEC, 300);

  return {
    mattermostUrl: normalizeBaseUrl(env.MATTERMOST_URL ?? "http://localhost:8065"),
    botToken: botToken.trim(),
    backend,
    claudeBin: env.CLAUDE_BIN ?? "claude",
    claudeModel,
    opencodeBin: env.OPENCODE_BIN ?? "opencode",
    opencodeModel,
    // Resolve to absolute: the opencode subprocess runs under a per-backend cwd (DATA_DIR/opencode-cwd),
    // so a relative OPENCODE_DATA_DIR would otherwise point at a different auth.json/session store than
    // where the operator logged in. Empty/unset stays undefined (CLI uses its own default location).
    opencodeDataDir:
      env.OPENCODE_DATA_DIR !== undefined && env.OPENCODE_DATA_DIR.trim() !== ""
        ? resolve(env.OPENCODE_DATA_DIR.trim())
        : undefined,
    defaultModel: backend === "claude" ? claudeModel : opencodeModel,
    dataDir: env.DATA_DIR ?? "./data",
    allowedModels,
    modelAliases: buildAliases(allowedModels),
    botTimeoutSec,
    threadWindow: intOr("THREAD_WINDOW", env.THREAD_WINDOW, 50),
    channelHistoryLimit: intOr("CHANNEL_HISTORY_LIMIT", env.CHANNEL_HISTORY_LIMIT, 30),
    logLevel,
    // First-run-only convenience: seeds admin.json if it doesn't exist yet.
    // Once admin.json exists, it is the sole source of truth (see admin.ts).
    adminBootstrap: {
      channelPolicy: env.CHANNEL_POLICY ?? "open",
      allowedChannels: splitCsv(env.ALLOWED_CHANNELS),
      allowedTeams: splitCsv(env.ALLOWED_TEAMS),
      globalInstructions: env.GLOBAL_INSTRUCTIONS ?? "",
    },
    // Operator-only ceiling for chat-driven workspace config (see workspace.ts). Empty by
    // default — the whole feature is off unless an operator explicitly declares roots.
    workspaceRoots: parseWorkspaceRoots(env.WORKSPACE_ROOTS),
    workspaceAllowedTools: splitCsv(env.WORKSPACE_ALLOWED_TOOLS),
    workspaceAllowedSkills: splitCsv(env.WORKSPACE_ALLOWED_SKILLS),
    workspaceMcpCatalogFile: env.WORKSPACE_MCP_CATALOG_FILE,
    workspaceTimeoutSec: intOr("WORKSPACE_TIMEOUT_SEC", env.WORKSPACE_TIMEOUT_SEC, botTimeoutSec),
    nudgeAfterMinutes: intOr("NUDGE_AFTER_MINUTES", env.NUDGE_AFTER_MINUTES, 240, 0),
    sessionsEnabled: boolOr(env.SESSIONS_ENABLED, true),
    attachmentsEnabled: boolOr(env.ATTACHMENTS_ENABLED, true),
    attachmentMaxBytes: intOr("ATTACHMENT_MAX_MB", env.ATTACHMENT_MAX_MB, 10) * 1024 * 1024,
    attachmentMaxFiles: intOr("ATTACHMENT_MAX_FILES", env.ATTACHMENT_MAX_FILES, 8),
  };
}
