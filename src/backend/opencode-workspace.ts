// Physical repo isolation for opencode WORKSPACE (tool-using) channels.
//
// WHY THIS EXISTS — read before changing:
//   opencode discovers and deep-MERGES a project `opencode.json`/`.opencode/`/`AGENTS.md` by walking
//   up from the run cwd to the nearest git root, and that PROJECT config OUTRANKS the per-call
//   OPENCODE_CONFIG (verified live 1.17.18 — neither `--pure` nor XDG_CONFIG_HOME disables it), while
//   `.opencode/plugin/*.ts` auto-executes arbitrary Node at startup. So running real tools directly
//   in a channel-bound repo whose content a Write-granted model can mutate would let it re-enable
//   denied tools or run plugin code PAST the operator ceiling. The tool-less path sidesteps this by
//   running in an isolated git-init'd cwd; a tool-USING workspace must operate on the real repo, so
//   instead every workspace call runs inside a dedicated GIT WORKTREE of the bound repo that is
//   STRIPPED of every config/plugin file and RE-VERIFIED clean before each spawn.
//
//   Two cwd axes, both must point at the worktree (verified live 1.17.18):
//     - CONFIG discovery follows the spawn cwd: a worktree's own `.git` STOPS opencode's walk-up at
//       the worktree root (even nested inside another git repo — the real DATA_DIR-under-repo
//       layout), so with the config/plugin files stripped, the per-call OPENCODE_CONFIG is
//       authoritative and the committed-config / auto-exec-plugin escapes are both neutralized.
//     - FILE/TOOL operations (write/edit/bash/git) follow the `PWD` ENV VAR, NOT getcwd(): Node's
//       spawn({cwd}) chdir's the child but leaves PWD inherited from the daemon (its repo root), so
//       WITHOUT PWD set, opencode's tools operate on the DAEMON'S OWN repo — a real escape (observed
//       live: a bound channel's `git checkout -b`/commit landed in the daemon repo). The caller MUST
//       set env.PWD to the worktree for every workspace spawn; this module documents that contract.
//
//   Commits the model makes in the worktree share the repo's ref store (refs/heads is shared), so
//   the auto-close branch-tip peek on the repo root still sees new branches/commits.
//
//   Fail-closed everywhere: a repo that is not a real git repository, a grant opencode can't
//   express safely (scoped Bash / MCP / Skill without an explicit skills allowlist), or a worktree
//   we cannot verify stripped-and-isolated all DECLINE explicitly (a thrown BackendError → an
//   error reply), never a silent tool-less downgrade. Per-channel skills ARE supported: an
//   explicit allowlist becomes an agent-level `permission.skill` rule map (see OpencodeToolConfig).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";

/** Bare claude tool name -> opencode tool id (verified against the resolved agent's `tools` map:
 * bash/read/glob/grep/edit/write/…). Only these bare built-ins map cleanly; anything else declines. */
export const OPENCODE_TOOL_MAP: Record<string, string> = {
  Read: "read",
  Write: "write",
  Edit: "edit",
  Bash: "bash",
  Glob: "glob",
  Grep: "grep",
};

/** Config/plugin files removed from the worktree before every spawn. `.opencode/` carries plugins
 * (auto-exec) and config; the two json spellings + AGENTS.md carry mergeable project config. */
export const WORKSPACE_STRIP_ENTRIES = ["opencode.json", "opencode.jsonc", ".opencode", "AGENTS.md"];

export interface OpencodeToolConfig {
  /** opencode agent `tools` map: `{"*": false}` plus each granted opencode tool id -> true. */
  toolMap: Record<string, boolean>;
  /** opencode `permission` object: allow for granted gated categories (bash/edit/webfetch), deny
   * otherwise — so a granted tool never PROMPTS (which would hang headless) and an ungranted one is
   * denied even if some other layer offered it. */
  permission: Record<string, "allow" | "deny">;
  /** Per-skill rule map ({"*": "deny", <granted>: "allow"}) enforcing the channel's skills
   * allowlist; present ONLY when skills are granted. Two load-bearing placement facts (both
   * verified live 1.17.18 — resolved-rule dumps + a blocked forced invocation):
   *   - It MUST be emitted at AGENT level (`agent.<name>.permission.skill`), never top-level: the
   *     compiled permission list is evaluated LAST-match-wins and a top-level skill map gets a
   *     system-appended trailing `skill/*​/allow` rule AFTER it — it validates but silently does
   *     not enforce. Agent-level rules land last and win.
   *   - Key INSERTION ORDER is rule order: `"*": "deny"` must be the FIRST key or it would
   *     override the named allows.
   * A denied skill is both hidden from <available_skills> and rejected on invocation (clean tool
   * error, no hang) — the same gate shape as claude's skillOverrides "off". */
  skillPermission?: Record<string, "allow" | "deny">;
}

/**
 * Map an operator-validated workspace grant to an opencode tool/permission config, or DECLINE.
 * Pure/exported so the trust logic is unit-testable. Declines (never silently narrows) when the
 * grant contains anything opencode can't express within the ceiling:
 *   - a scoped pattern like `Bash(git *)` — opencode's tools map is bare on/off; honoring only the
 *     bare name would silently WIDEN `Bash(git *)` to full bash, so decline instead.
 *   - MCP servers — out of scope on opencode (another config merge / discovery surface).
 *   - `Skill` WITHOUT an explicit skills allowlist — on claude an omitted allowlist means "all
 *     project skills" enforced by a superset catalog walk + denylist; opencode's gate is an
 *     ALLOWLIST rule map, and expressing "all" as `{"*": "allow"}` would also expose opencode's
 *     BUILT-IN skills (customize-opencode) and anything else discovery finds — past the
 *     repo-scoped operator intent. Only an explicit list is provably fail-closed here.
 *   - a granted skill name containing `*` — opencode matches rule keys as PATTERNS, so a literal
 *     "*" (or "foo-*") grant would silently widen the allowlist.
 *   - any unknown/unmapped tool name.
 * Skills (`Skill` tool + non-empty allowlist) ARE supported: the skill tool is enabled and the
 * allowlist becomes `skillPermission` — see OpencodeToolConfig for the two placement invariants.
 */
export function mapWorkspaceTools(workspace: {
  tools: string[];
  mcpServerNames?: string[];
  skills?: string[];
}): { ok: true; config: OpencodeToolConfig } | { ok: false; reason: string } {
  if ((workspace.mcpServerNames ?? []).length > 0) {
    return {
      ok: false,
      reason: `MCP servers are not supported on the opencode backend (granted: ${workspace.mcpServerNames?.join(", ")})`,
    };
  }
  const skillToolGranted = workspace.tools.some((t) => t === "Skill");
  // skills === undefined means "no per-channel allowlist" (resolveWorkspace under a "*" ceiling:
  // ALL project skills). Declined here when Skill is granted — see the doc comment above. An empty
  // array (the resolved shape under an empty ceiling) is "no skills granted", not a skills request.
  if (skillToolGranted && workspace.skills === undefined) {
    return {
      ok: false,
      reason:
        'the opencode backend needs an EXPLICIT per-channel skills allowlist to grant "Skill" ' +
        '(rebind with workspace_set including "skills": [...]); an unrestricted skill grant is not enforceable fail-closed here',
    };
  }
  const grantedSkills = skillToolGranted ? (workspace.skills ?? []) : [];
  for (const name of grantedSkills) {
    if (name.includes("*")) {
      return {
        ok: false,
        reason: `skill name "${name}" contains "*", which opencode's permission rules treat as a pattern — grant exact skill names on the opencode backend`,
      };
    }
  }
  const toolMap: Record<string, boolean> = { "*": false };
  let bash = false;
  let edit = false;
  let webfetch = false;
  for (const tool of workspace.tools) {
    if (tool.includes("(")) {
      return {
        ok: false,
        reason: `scoped tool patterns like "${tool}" are not supported on the opencode backend (grant the bare tool name, or use the claude backend for scoped grants)`,
      };
    }
    // `Skill` never goes through OPENCODE_TOOL_MAP: the skill tool is only enabled TOGETHER with
    // its skillPermission allowlist below — a bare `skill: true` would offer EVERY discovered
    // skill. With an empty allowlist the tool simply stays off (claude parity: Skill granted with
    // all catalog skills overridden "off" is equally uninvocable).
    if (tool === "Skill") continue;
    const id = OPENCODE_TOOL_MAP[tool];
    if (id === undefined) {
      return { ok: false, reason: `tool "${tool}" has no opencode equivalent (supported: ${Object.keys(OPENCODE_TOOL_MAP).join(", ")}, Skill)` };
    }
    toolMap[id] = true;
    if (id === "bash") bash = true;
    if (id === "edit" || id === "write") edit = true;
    // `webfetch` is intentionally unreachable today (no OPENCODE_TOOL_MAP entry maps to it, so
    // WebFetch is ungrantable and permission.webfetch stays "deny" — fail-closed). Kept so that
    // adding a `WebFetch → webfetch` map entry later also flips its permission, not just its tool.
    if (id === "webfetch") webfetch = true;
  }
  let skillPermission: Record<string, "allow" | "deny"> | undefined;
  if (grantedSkills.length > 0) {
    toolMap.skill = true;
    // `"*": "deny"` FIRST — key insertion order is rule order, last match wins (see
    // OpencodeToolConfig). The names are admin-granted and ceiling-validated; they must match the
    // skill's frontmatter `name` (what opencode keys skills by — for well-formed skills identical
    // to the directory name). A mismatch stays DENIED, never widened.
    skillPermission = { "*": "deny" };
    for (const name of grantedSkills) skillPermission[name] = "allow";
  }
  const config: OpencodeToolConfig = {
    toolMap,
    permission: {
      bash: bash ? "allow" : "deny",
      edit: edit ? "allow" : "deny",
      webfetch: webfetch ? "allow" : "deny",
    },
  };
  if (skillPermission !== undefined) config.skillPermission = skillPermission;
  return { ok: true, config };
}

/**
 * Build the per-call OPENCODE_CONFIG for a workspace turn: the granted tools/permission, plus the
 * system prompt out-of-band and interpolation-neutralized (same as the tool-less config). Pure so
 * the granted-tools-only invariant is unit-testable. `neutralize` is injected to reuse
 * opencode.ts's neutralizeConfigInterpolation without a circular import.
 */
export function buildWorkspaceConfigJson(args: {
  agent: string;
  system: string;
  config: OpencodeToolConfig;
  neutralize: (text: string) => string;
}): string {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    permission: args.config.permission,
    agent: {
      [args.agent]: {
        mode: "primary",
        prompt: args.neutralize(args.system),
        tools: args.config.toolMap,
        // AGENT-level is load-bearing: a top-level permission.skill map validates but is
        // neutralized by a system-appended trailing `skill/*/allow` rule (last match wins) —
        // verified live 1.17.18. Omitted entirely for skill-less grants (byte-identical config).
        ...(args.config.skillPermission !== undefined ? { permission: { skill: args.config.skillPermission } } : {}),
      },
    },
  });
}

/** Deterministic worktree directory name for a repo root (stable across turns/restarts so sessions,
 * which are cwd-scoped, keep resuming). Hash so an odd repo path can't escape worktreesDir. */
export function worktreeKey(realRepoRoot: string): string {
  return createHash("sha256").update(realRepoRoot).digest("hex").slice(0, 16);
}

/** Run git with GIT_* stripped from the env (an ambient GIT_DIR/GIT_WORK_TREE would silently
 * relocate operations). Returns {status, stdout, stderr}; status !== 0 (or spawn failure) is a
 * caller-handled failure, never a throw. */
function git(cwd: string, argv: string[]): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  const r = spawnSync("git", argv, { cwd, env, encoding: "utf8", timeout: 15_000 });
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Remove every config/plugin entry from a run cwd, then assert none remain. Runs before EVERY spawn
 * — NOT only for worktrees but for the shared tool-less cwd too: a Bash-granted workspace turn is
 * arbitrary shell and can plant `<DATA_DIR>/opencode-cwd/.opencode/plugin/x.ts` (auto-executes at
 * startup) or an `opencode.json` (OUTRANKS OPENCODE_CONFIG) into the sibling tool-less cwd, which
 * would then escalate every later tool-less call in any channel. So the strip must guard the run
 * cwd on every path. A failure to remove is a hard, fail-closed error. Exported for unit testing. */
export function stripConfigEntries(cwd: string): { ok: true } | { ok: false; reason: string } {
  for (const entry of WORKSPACE_STRIP_ENTRIES) {
    const p = join(cwd, entry);
    if (existsSync(p)) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        /* asserted below */
      }
    }
  }
  const leftover = WORKSPACE_STRIP_ENTRIES.filter((e) => existsSync(join(cwd, e)));
  if (leftover.length > 0) {
    return { ok: false, reason: `could not remove opencode config/plugin file(s) from the run cwd: ${leftover.join(", ")}` };
  }
  return { ok: true };
}

/** Strip config/plugins from a WORKTREE, then also assert its `.git` barrier is present (a worktree
 * must stop opencode's config walk-up at its own root). Fail-closed on either. */
export function stripAndVerifyWorktree(cwd: string): { ok: true } | { ok: false; reason: string } {
  const stripped = stripConfigEntries(cwd);
  if (!stripped.ok) return stripped;
  // The worktree's own `.git` is what stops opencode's config walk-up; without it the isolation
  // barrier is gone, so refuse rather than run.
  if (!existsSync(join(cwd, ".git"))) {
    return { ok: false, reason: "workspace isolation barrier (.git) is missing" };
  }
  return { ok: true };
}

/**
 * Ensure an isolated, config-free git worktree of `repoRoot` exists under `worktreesDir`, and return
 * its path. Creates it on first use (detached at HEAD so the model can cut its own feature
 * branches), reuses it thereafter, and strips+verifies it clean on every call. DECLINES (ok:false)
 * when `repoRoot` is not a real git repository or the worktree can't be created/isolated — the
 * caller turns that into an explicit error reply, never a silent tool-less run.
 */
export function prepareWorktree(args: {
  repoRoot: string;
  worktreesDir: string;
}): { ok: true; cwd: string } | { ok: false; reason: string } {
  let realRoot: string;
  try {
    realRoot = realpathSync(args.repoRoot);
  } catch {
    return { ok: false, reason: `workspace root "${args.repoRoot}" does not exist` };
  }
  // A real git repository is required: the worktree mechanism needs one, and a `.git` is what stops
  // opencode's config walk-up. A plain directory can't be isolated this way — decline explicitly.
  if (git(realRoot, ["rev-parse", "--is-inside-work-tree"]).status !== 0) {
    return {
      ok: false,
      reason: `workspace root "${args.repoRoot}" is not a git repository — the opencode backend needs a git repo to isolate (run \`git init\` there, or use the claude backend)`,
    };
  }
  mkdirSync(args.worktreesDir, { recursive: true });
  const cwd = join(args.worktreesDir, worktreeKey(realRoot));

  const worktreeValid = existsSync(join(cwd, ".git")) && git(cwd, ["rev-parse", "--is-inside-work-tree"]).status === 0;
  if (!worktreeValid) {
    // Clear any stale directory and stale worktree registration, then create fresh. `git worktree
    // add` refuses if the path exists non-empty or is a known-but-missing worktree, so prune first.
    if (existsSync(cwd)) {
      try {
        rmSync(cwd, { recursive: true, force: true });
      } catch {
        /* add will fail below and we surface it */
      }
    }
    git(realRoot, ["worktree", "prune"]);
    const add = git(realRoot, ["worktree", "add", "--detach", cwd, "HEAD"]);
    if (add.status !== 0 || !existsSync(join(cwd, ".git"))) {
      return { ok: false, reason: `could not create an isolated git worktree for the workspace: ${add.stderr.trim() || "git worktree add failed"}` };
    }
  }
  const stripped = stripAndVerifyWorktree(cwd);
  if (!stripped.ok) return stripped;
  return { ok: true, cwd };
}
