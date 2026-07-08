// Chat-settable (admin-gated) per-channel workspace binding: DATA_DIR/workspaces.json.
//
// Unlike admin.ts's admin.json (categorically never LLM-emittable), this store IS written by an
// op (workspace_set in ops.ts) — but every write, and every read before use, is revalidated
// against the operator's ceiling (config.ts's workspaceRoots/workspaceAllowedTools/mcp catalog).
// A channel can never be pointed at a directory or granted a tool/MCP server the operator did not
// pre-declare, no matter what a chat message (even from a real admin) asks for. If the operator
// later shrinks the ceiling below what a channel was previously granted, that channel silently
// falls back to the safe tool-less default rather than erroring — same "fail to the safe state"
// posture as isChannelAllowed (admin.ts) and runRoutine's policy re-check (bot.ts).
//
// permissionMode is deliberately NOT chat-configurable: workspace-enabled backend calls always run
// with `--permission-mode dontAsk` (verified empirically: it pre-approves only the intersected
// tool list and auto-denies everything else without ever prompting/hanging). Letting chat request
// `bypassPermissions` would let a request skip the tool ceiling's scoped patterns entirely, so
// that knob is hardcoded, not exposed.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonOr } from "./state.ts";

export interface WorkspaceConfig {
  rootName: string;
  tools: string[];
  mcpServers: string[];
}

/** name -> arbitrary MCP server definition (stdio/http/sse shape), operator-authored, passed through verbatim. */
export type McpCatalog = Record<string, Record<string, unknown>>;

export interface WorkspaceCeiling {
  /** name -> absolute path, from config.ts's WORKSPACE_ROOTS (env-only, restart-required). */
  roots: Record<string, string>;
  allowedTools: string[];
  mcpCatalog: McpCatalog;
}

export interface ResolvedWorkspace {
  cwd: string;
  tools: string[];
  /** Granted+cataloged MCP server names (same set as mcpConfigJson), so the backend can
   * allow their tools under `--permission-mode dontAsk` via `mcp__<name>` patterns. */
  mcpServerNames: string[];
  /** Ready to pass to `--mcp-config`; undefined when no MCP servers are granted. */
  mcpConfigJson?: string;
}

/** Load + sanitize the operator's MCP catalog file. Missing/corrupt/wrong-shaped -> empty catalog
 * (fail closed), same precedent as readJsonOr's fallback and admin.ts's sanitize(). */
export function loadMcpCatalog(filePath: string | undefined): McpCatalog {
  if (filePath === undefined || filePath.trim() === "") return {};
  const parsed = readJsonOr<unknown>(filePath, {});
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const catalog: McpCatalog = {};
  for (const [name, def] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof def === "object" && def !== null && !Array.isArray(def)) {
      catalog[name] = def as Record<string, unknown>;
    }
  }
  return catalog;
}

/**
 * Validate a requested grant against the operator ceiling. Never partially grants: any root/tool/
 * MCP-server name outside the ceiling rejects the WHOLE request (not a silent narrow-down), so a
 * typo in one name can't quietly produce a smaller-than-intended grant that looks like success.
 */
export function validateWorkspaceRequest(
  request: { rootName: string; tools: string[]; mcpServers: string[] },
  ceiling: WorkspaceCeiling,
): { ok: true; cwd: string } | { ok: false; reason: string } {
  const cwd = ceiling.roots[request.rootName];
  if (cwd === undefined) {
    const names = Object.keys(ceiling.roots);
    return {
      ok: false,
      reason:
        names.length === 0
          ? "no workspace roots are configured by the operator — this feature is not enabled"
          : `"${request.rootName}" is not an operator-approved workspace root (available: ${names.join(", ")})`,
    };
  }
  const badTools = request.tools.filter((t) => !ceiling.allowedTools.includes(t));
  if (badTools.length > 0) {
    return {
      ok: false,
      reason: `tool(s) not on the operator allowlist: ${badTools.join(", ")} (allowed: ${ceiling.allowedTools.join(", ") || "(none)"})`,
    };
  }
  const badServers = request.mcpServers.filter((m) => !(m in ceiling.mcpCatalog));
  if (badServers.length > 0) {
    return { ok: false, reason: `MCP server(s) not in the operator catalog: ${badServers.join(", ")}` };
  }
  return { ok: true, cwd };
}

/** The subset of `selected` that still exists in the current catalog. The grant's MCP allowlist
 * and its `--mcp-config` must be built from the SAME filtered set, or an allow pattern could name
 * a server the config doesn't actually launch (the catalog file may have changed since the grant
 * was validated). */
export function selectMcpServers(selected: string[], catalog: McpCatalog): string[] {
  return selected.filter((name) => name in catalog);
}

/** Build the `--mcp-config` JSON string for the given (already catalog-filtered) servers, or
 * undefined when none remain (so callers can omit the flag entirely). */
export function buildMcpConfigJson(selected: string[], catalog: McpCatalog): string | undefined {
  const mcpServers: Record<string, unknown> = {};
  for (const name of selectMcpServers(selected, catalog)) {
    mcpServers[name] = catalog[name];
  }
  if (Object.keys(mcpServers).length === 0) return undefined;
  return JSON.stringify({ mcpServers });
}

/**
 * Resolve + revalidate a channel's persisted workspace against the CURRENT ceiling. Pure (no I/O)
 * so it's cheaply unit-testable; callers fetch `stored`/`ceiling` fresh each turn (see bot.ts).
 * Returns undefined for "no workspace" AND for "ceiling no longer covers this grant" alike — both
 * mean the channel runs the safe tool-less default this turn.
 */
export function resolveWorkspace(
  stored: WorkspaceConfig | undefined,
  ceiling: WorkspaceCeiling,
): ResolvedWorkspace | undefined {
  if (stored === undefined) return undefined;
  const validated = validateWorkspaceRequest(stored, ceiling);
  if (!validated.ok) return undefined;
  const mcpServerNames = selectMcpServers(stored.mcpServers, ceiling.mcpCatalog);
  return {
    cwd: validated.cwd,
    tools: stored.tools,
    mcpServerNames,
    mcpConfigJson: buildMcpConfigJson(mcpServerNames, ceiling.mcpCatalog),
  };
}

export class WorkspaceStore {
  private file: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "workspaces.json");
  }

  private data(): Record<string, WorkspaceConfig> {
    return readJsonOr<Record<string, WorkspaceConfig>>(this.file, {});
  }

  private persist(data: Record<string, WorkspaceConfig>): void {
    atomicWriteJson(this.file, data);
  }

  /** Read fresh every call (admin.ts precedent) — CLI or op writes apply live, no restart needed.
   * Callers MUST revalidate against the current ceiling before use (see resolveWorkspace). */
  get(channelId: string): WorkspaceConfig | undefined {
    return this.data()[channelId];
  }

  set(channelId: string, cfg: WorkspaceConfig): void {
    const data = this.data();
    data[channelId] = cfg;
    this.persist(data);
  }

  clear(channelId: string): void {
    const data = this.data();
    delete data[channelId];
    this.persist(data);
  }

  list(): Record<string, WorkspaceConfig> {
    return this.data();
  }
}
