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

import { mkdirSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { WorkspaceInvocation } from "./backend/types.ts";
import { atomicWriteJson, readJsonOr } from "./state.ts";

export interface WorkspaceConfig {
  rootName: string;
  tools: string[];
  mcpServers: string[];
  /** Per-channel skill ALLOWLIST (project skill/command names). Every catalog skill NOT listed is
   * turned off via skillOverrides. undefined = no per-channel allowlist: resolveWorkspace then
   * defaults to exactly the operator ceiling (WORKSPACE_ALLOWED_SKILLS) — all project skills only
   * when that ceiling is "*", never otherwise. Requires the `Skill` tool in `tools` to invoke any. */
  skills?: string[];
}

/** name -> arbitrary MCP server definition (stdio/http/sse shape), operator-authored, passed through verbatim. */
export type McpCatalog = Record<string, Record<string, unknown>>;

export interface WorkspaceCeiling {
  /** name -> absolute path, from config.ts's WORKSPACE_ROOTS (env-only, restart-required). */
  roots: Record<string, string>;
  allowedTools: string[];
  mcpCatalog: McpCatalog;
  /** Operator allowlist of skill names a grant's `skills` may include (WORKSPACE_ALLOWED_SKILLS).
   * Empty = no skills grantable. Enforced like allowedTools: any out-of-ceiling skill rejects the
   * whole request. */
  allowedSkills: string[];
}

export interface ResolvedWorkspace {
  cwd: string;
  tools: string[];
  /** Granted+cataloged MCP server names (same set as mcpConfigJson), so the backend can
   * allow their tools under `--permission-mode dontAsk` via `mcp__<name>` patterns. */
  mcpServerNames: string[];
  /** Ready to pass to `--mcp-config`; undefined when no MCP servers are granted. */
  mcpConfigJson?: string;
  /** Ceiling-intersected skill allowlist; undefined = no allowlist (all project skills on). The
   * backend turns catalog-minus-this "off" via skillOverrides (see claude.ts). */
  skills?: string[];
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
 * The operator ceiling from config + the MCP catalog file, read fresh each call (a catalog edit
 * applies live). ONE definition shared by the daemon (bot.ts) and the operator CLI (admin-cli.ts) so
 * a new ceiling field can never be added to one and silently forgotten in the other — which would
 * make the CLI validate workspace grants against a different ceiling than the daemon enforces.
 */
export function ceilingFromConfig(cfg: Config): WorkspaceCeiling {
  return {
    roots: cfg.workspaceRoots,
    allowedTools: cfg.workspaceAllowedTools,
    mcpCatalog: loadMcpCatalog(cfg.workspaceMcpCatalogFile),
    allowedSkills: cfg.workspaceAllowedSkills,
  };
}

/**
 * Validate a requested grant against the operator ceiling. Never partially grants: any root/tool/
 * MCP-server name outside the ceiling rejects the WHOLE request (not a silent narrow-down), so a
 * typo in one name can't quietly produce a smaller-than-intended grant that looks like success.
 */
export function validateWorkspaceRequest(
  request: { rootName: string; tools: string[]; mcpServers: string[]; skills?: string[] },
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
  // "*" in the operator allowlist means "all skills grantable" (escape hatch); otherwise every
  // requested skill must be on the list.
  const allowAllSkills = ceiling.allowedSkills.includes("*");
  const badSkills = allowAllSkills ? [] : (request.skills ?? []).filter((s) => !ceiling.allowedSkills.includes(s));
  if (badSkills.length > 0) {
    return {
      ok: false,
      reason: `skill(s) not on the operator allowlist: ${badSkills.join(", ")} (allowed: ${ceiling.allowedSkills.join(", ") || "(none)"})`,
    };
  }
  // A skills allowlist is meaningless without the Skill tool to invoke them — fail loud, not a
  // grant that silently can't use its skills.
  if ((request.skills ?? []).length > 0 && !request.tools.includes("Skill")) {
    return { ok: false, reason: 'granting skills also requires the "Skill" tool in the tools list' };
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

/** The bare built-in tool name of a possibly-scoped grant entry: "Bash(git *)" -> "Bash". The one
 * scoped-pattern stripper, shared with buildClaudeArgv's `--tools` handling (a scoped pattern in
 * `--tools` HANGS the CLI — see backend/claude.ts). */
export function bareToolName(tool: string): string {
  return tool.includes("(") ? tool.slice(0, tool.indexOf("(")).trim() : tool;
}

/**
 * True when a grant includes the bare built-in `tool` (a scoped variant like "Bash(git *)" counts
 * as granting bare "Bash"). Used by the attachments feature: a workspace-bound channel only gets
 * the scoped attachments Read grant when the operator ceiling already granted Read there —
 * otherwise adding Read to `--tools` would introduce a tool the ceiling never approved (and the
 * bound repo's own project settings, loaded via `--setting-sources project`, could then widen its
 * scope beyond the attachments dir). Fail closed instead.
 */
export function workspaceGrantsTool(workspace: Pick<WorkspaceInvocation, "tools">, tool: string): boolean {
  return workspace.tools.some((t) => bareToolName(t) === tool);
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
  // The operator's WORKSPACE_ALLOWED_SKILLS is an authoritative ceiling, applied even when the grant
  // omits `skills` (fail-closed): an omitted allowlist defaults to exactly what the operator permits,
  // never "all repo skills". "*" is the operator's allow-all escape hatch — but an EXPLICIT
  // per-channel allowlist is still honored under "*" (it just isn't ceiling-narrowed), so the admin's
  // restriction is never silently widened to all skills. Re-evaluated against the CURRENT ceiling
  // each turn (an operator can shrink it), same live-revalidation posture as tools/MCP.
  const starCeiling = ceiling.allowedSkills.includes("*");
  let skills: string[] | undefined;
  if (stored.skills !== undefined) {
    // Explicit per-channel allowlist: honor it. Under "*" every skill is grantable so it passes
    // through; otherwise narrow to the ceiling (out-of-ceiling entries were already rejected at
    // grant time, so this only bites when the ceiling was shrunk after the grant).
    skills = starCeiling ? stored.skills : stored.skills.filter((s) => ceiling.allowedSkills.includes(s));
  } else if (starCeiling) {
    // No per-channel allowlist and the operator allows everything → no overrides, all skills on.
    skills = undefined;
  } else {
    // No per-channel allowlist → default to exactly the operator's ceiling (never "all repo skills").
    skills = [...ceiling.allowedSkills];
  }
  return {
    cwd: validated.cwd,
    tools: stored.tools,
    mcpServerNames,
    mcpConfigJson: buildMcpConfigJson(mcpServerNames, ceiling.mcpCatalog),
    skills,
  };
}

/**
 * The invocable skill names a root ships under `<cwd>/.claude/` — the project catalog that
 * `computeSkillOverrides` turns OFF for catalog-minus-grant to enforce a per-channel allowlist
 * (see src/backend/claude.ts). Sources (commands were merged into skills in recent Claude Code):
 *   - `.claude/skills/**​/<name>/SKILL.md`  → a skill
 *   - `.claude/commands/**​/<name>.md`      → a command
 *
 * CRITICAL — this MUST be a SUPERSET of what the CLI actually loads, because enforcement is a
 * denylist: any loadable skill NOT in this catalog gets no "off" and stays invocable (fails OPEN).
 * So we deliberately OVER-include (an extra "off" is harmless): symlinked dirs/files are followed,
 * nested skills are recursed, and every plausible invocation spelling is emitted — the leaf name
 * plus `/`- and `:`-qualified variants (Claude Code's directory-qualified / namespaced forms). For
 * HARD isolation on an untrusted or exotically-laid-out repo, bind the channel to a worktree that
 * carries only the granted skills instead of relying on this enumeration (see docs/DESIGN.md).
 *
 * The walk follows symlinks (needed for the superset guarantee) but is bounded: a canonical-path
 * VISITED set means a symlink cycle (or a subtree reachable two ways) is walked at most once, and a
 * depth cap backstops a runaway chain — so a repo (or a model with Write in a workspace channel)
 * can't turn a self-referential `.claude/skills` symlink into an unbounded synchronous walk that
 * freezes the daemon. Never throws: an unreadable/missing dir contributes nothing, never a crash.
 */
const SKILL_WALK_MAX_DEPTH = 24;

export function listWorkspaceSkills(cwd: string): string[] {
  const names = new Set<string>();
  const addQualified = (segments: string[]): void => {
    const leaf = segments[segments.length - 1];
    names.add(leaf);
    if (segments.length > 1) {
      names.add(segments.join("/"));
      names.add(segments.join(":"));
    }
  };
  // Canonical-path guard used ONLY to gate RECURSION into children (not cataloging): a symlink cycle
  // or a multiply-reachable subtree is descended once. It is created FRESH per walk (skills / commands
  // get separate sets) so one tree can never suppress the other — a skills symlink into .claude/commands
  // must not stop the commands walk. Cataloging a directory's own skill happens BEFORE this gate, so the
  // catalog stays a SUPERSET (the denylist fails OPEN on anything it misses).
  const canDescend = (dir: string, depth: number, visited: Set<string>): boolean => {
    if (depth > SKILL_WALK_MAX_DEPTH) return false;
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return false;
    }
    if (visited.has(real)) return false;
    visited.add(real);
    return true;
  };
  // isDirectory()/isFile() are false for symlinks; treat symlinks as candidates and let the
  // existsSync check (which follows the link) confirm — the CLI follows them too.
  const dirEntries = (dir: string): { name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }[] => {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const isDirLike = (dir: string, e: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean }): boolean =>
    e.isDirectory() || (e.isSymbolicLink() && existsSync(join(dir, e.name)));

  const walkSkills = (dir: string, prefix: string[], depth: number, visited: Set<string>): void => {
    // Catalog this dir's own skill FIRST — independent of the recursion gate, so a dir reached via an
    // already-visited real path (alias/cycle) still contributes its name.
    if (existsSync(join(dir, "SKILL.md")) && prefix.length > 0) addQualified(prefix);
    if (!canDescend(dir, depth, visited)) return;
    for (const e of dirEntries(dir)) {
      if (isDirLike(dir, e)) walkSkills(join(dir, e.name), [...prefix, e.name], depth + 1, visited);
    }
  };
  walkSkills(join(cwd, ".claude", "skills"), [], 0, new Set());

  const walkCommands = (dir: string, prefix: string[], depth: number, visited: Set<string>): void => {
    // Catalog this dir's command files ALWAYS; only gate whether we recurse into subdirectories.
    const descend = canDescend(dir, depth, visited);
    for (const e of dirEntries(dir)) {
      if ((e.isFile() || e.isSymbolicLink()) && e.name.endsWith(".md")) addQualified([...prefix, e.name.slice(0, -3)]);
      else if (descend && isDirLike(dir, e)) walkCommands(join(dir, e.name), [...prefix, e.name], depth + 1, visited);
    }
  };
  walkCommands(join(cwd, ".claude", "commands"), [], 0, new Set());

  return [...names].sort();
}

/**
 * Turn a granted skill allowlist into the `skillOverrides` map that hard-disables every OTHER
 * project skill: each catalog skill NOT in `granted` maps to "off" (hidden AND rejected on
 * invocation — verified live against claude 2.1.207 to block cleanly, no hang, unlike
 * `--disallowedTools Skill(x)`). Granted skills are omitted (default "on"). Case-sensitive match on
 * the skill/command name. When `granted` is undefined, returns {} — no allowlist, all project
 * skills stay on (bundled skills are still removed separately via disableBundledSkills).
 */
export function computeSkillOverrides(catalog: string[], granted: string[] | undefined): Record<string, "off"> {
  if (granted === undefined) return {};
  const keep = new Set(granted);
  const overrides: Record<string, "off"> = {};
  for (const name of catalog) if (!keep.has(name)) overrides[name] = "off";
  return overrides;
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
