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
//   Fail-closed everywhere: a root that is not a git-repo TOPLEVEL (a subdir binding would check
//   out — and expose — the whole repository), a grant opencode can't express safely (scoped Bash /
//   MCP / Skill without an explicit skills allowlist), or a worktree we cannot verify
//   stripped-and-isolated all DECLINE explicitly (a thrown BackendError → an error reply), never a
//   silent tool-less downgrade. The same checks run at workspace_set time (validateWorkspaceRoot +
//   mapWorkspaceTools via Backend.validateWorkspaceGrant), so an unrunnable grant is rejected
//   before it can be persisted and wedge the channel. Per-channel skills ARE supported: an
//   explicit allowlist becomes an agent-level `permission.skill` rule map (see OpencodeToolConfig).

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BackendError } from "./types.ts";
import { dotenvKeys } from "../config.ts";
import { validateCallParams } from "../presets.ts";
import type { CallParams } from "../presets.ts";

/** Canonicalize a path through the OS realpath (`realpathSync.native`), which resolves symlinks AND
 * folds case on a case-insensitive filesystem — unlike the JS `realpathSync`, which preserves the
 * input casing on macOS/APFS. Load-bearing for the per-repo lock key and the worktree hash: a
 * `WORKSPACE_ROOTS` path cased differently from disk must resolve to the SAME identity as the
 * on-disk casing, or two roots for one repo would mint two worktrees and never serialize. Returns
 * the input unchanged if it can't be resolved (nonexistent), so callers keep their own guards. */
function canonicalPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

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
 * Re-validate call params at the SPAWN layer and map them to agent-level config entries (this
 * file so both config builders share one implementation without an opencode.ts import cycle).
 * The extra validation is defense against a hand-edited presets.json reaching the builders:
 * Infinity would JSON-serialize to null, and only enum/[0,1] values are ever emitted. The four
 * keys are opencode agent config: temperature/top_p are first-class, reasoningEffort/textVerbosity
 * ride the agent-level provider passthrough (agent config overrides per-model provider options).
 * `variant` deliberately does NOT map here — it rides the argv (`--variant`), never the config.
 * Returns {} when there is nothing to set, keeping a param-less config byte-identical to today's.
 */
export function callParamsAgentEntries(params: CallParams | undefined): Record<string, string | number> {
  if (params === undefined) return {};
  const validated = validateCallParams(params);
  if (!validated.ok) throw new BackendError(`invalid call params: ${validated.reason}`);
  const entries: Record<string, string | number> = {};
  if (validated.params.temperature !== undefined) entries.temperature = validated.params.temperature;
  if (validated.params.top_p !== undefined) entries.top_p = validated.params.top_p;
  if (validated.params.reasoningEffort !== undefined) entries.reasoningEffort = validated.params.reasoningEffort;
  if (validated.params.textVerbosity !== undefined) entries.textVerbosity = validated.params.textVerbosity;
  return entries;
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
  /** Validated call params for a preset turn (see presets.ts); omitted = byte-identical config. */
  params?: CallParams;
}): string {
  return JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    permission: args.config.permission,
    agent: {
      [args.agent]: {
        mode: "primary",
        prompt: args.neutralize(args.system),
        tools: args.config.toolMap,
        ...callParamsAgentEntries(args.params),
        // AGENT-level is load-bearing: a top-level permission.skill map validates but is
        // neutralized by a system-appended trailing `skill/*/allow` rule (last match wins) —
        // verified live 1.17.18. Omitted entirely for skill-less grants (byte-identical config).
        // Placed AFTER the params spread so no passthrough key could ever collide with it.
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

type GitResult = { status: number; stdout: string; stderr: string };

/** Fixed config appended after every repository config. These are the executable surfaces reachable
 * from this module's command set: hooks during checkout/worktree add, fsmonitor during status, and
 * recursive submodule updates (whose update strategy may be `!command`). Auto-maintenance is off
 * too: bookkeeping commands never need it, and it has its own hook/helper surface. Filter drivers
 * need per-NAME overrides and are added dynamically below. */
type GitConfigEntry = readonly [key: string, value: string];

const SAFE_GIT_CONFIG: GitConfigEntry[] = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["submodule.recurse", "false"],
  ["fetch.recurseSubmodules", "false"],
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
];

/**
 * Build the environment for the daemon's OWN git bookkeeping processes.
 *
 * This matches runCli's credential boundary: BOT_TOKEN is always removed and every key actually
 * loaded from `.env` is removed, while a same-named value exported before loadDotEnv stays usable.
 * All ambient GIT_* controls are removed too — especially GIT_DIR/GIT_WORK_TREE (relocation) and
 * GIT_CONFIG_COUNT (command-bearing config injection).
 *
 * Global and system config are then deliberately disabled. These helpers need no user identity,
 * aliases, credentials, or LFS executable; an LFS-style `.gitattributes` with no active driver
 * safely checks out pointer bytes (Git's documented optional-filter behavior). Local filter
 * definitions are neutralized separately because ordinary git commands cannot ignore repo config
 * wholesale.
 *
 * Exported/pure for the security regression test; production callers use the defaults.
 */
export function buildGitEnv(
  source: NodeJS.ProcessEnv = process.env,
  loadedDotenvKeys: ReadonlySet<string> = dotenvKeys,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };
  delete env.BOT_TOKEN;
  for (const key of loadedDotenvKeys) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  return env;
}

/** Add highest-precedence command-scope config through Git's KEY/VALUE env pairs (the same internal
 * representation as repeated `git -c`). Keeping keys separate from values is security-critical:
 * filter subsection names may legally contain "="; spelling `-c filter.foo=bar.smudge=` would
 * split at the FIRST "=" and leave the real `filter.foo=bar.smudge` attacker command active. */
function withGitConfig(env: NodeJS.ProcessEnv, entries: GitConfigEntry[]): NodeJS.ProcessEnv {
  const configured: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_COUNT: String(entries.length) };
  for (let i = 0; i < entries.length; i++) {
    configured[`GIT_CONFIG_KEY_${i}`] = entries[i][0];
    configured[`GIT_CONFIG_VALUE_${i}`] = entries[i][1];
  }
  return configured;
}

/** One timeout-bounded git spawn with an already-sanitized environment. Kept below the policy
 * wrapper so the filter-config discovery command cannot recursively discover itself. */
function spawnGit(cwd: string, argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      // `detached: true` puts the child in its OWN process group. A mutating git command
      // (worktree add, checkout) spawns internal helpers (`git reset --hard`, checkout-index); a
      // plain `child.kill()` on timeout kills only the parent and ORPHANS those helpers, which
      // keep populating the working tree AFTER we've moved on — the orphan could rewrite a
      // committed opencode.json/.opencode/plugin past the strip+verify that already declared the
      // cwd clean (verified live via GIT_TRACE). Killing the whole group (negative pid) reaps them.
      child = spawn("git", argv, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (err) {
      resolvePromise({ status: 1, stdout: "", stderr: err instanceof Error ? err.message : "git spawn failed" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const done = (r: { status: number; stdout: string; stderr: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(r);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      // Kill the whole process group so orphaned git helpers die too; fall back to the parent if
      // the group is already gone (ESRCH).
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already dead */
        }
      }
      done({ status: 1, stdout, stderr: stderr || `git ${argv[0] ?? ""} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => done({ status: 1, stdout: "", stderr: err.message }));
    child.on("close", (code, signal) => {
      if (code === null) {
        // Load-bearing distinction: `git config --get-regexp` legitimately returns exit 1 with
        // EMPTY stderr for "no matches". A signal-terminated discovery used to collapse to that
        // same shape, so the policy wrapper proceeded to the real command WITHOUT filter
        // neutralizers. Always add an explicit termination diagnostic, even if Git wrote stderr.
        const termination =
          signal === null ? "git subprocess closed without an exit code" : `git subprocess terminated by signal ${signal}`;
        done({ status: 1, stdout, stderr: stderr === "" ? termination : `${stderr.trimEnd()}\n${termination}` });
        return;
      }
      done({ status: code, stdout, stderr });
    });
  });
}

/** Extract each configured filter-driver prefix from `git config --name-only` output. A driver
 * subsection may contain dots, so strip only the known terminal field rather than splitting on
 * ".". Every discovered driver gets ALL command fields disabled plus `required=false`: a config
 * defining only `process`, or only `required`, is still safely converted to passthrough. */
function filterNeutralizerConfig(stdout: string): GitConfigEntry[] {
  const prefixes = new Set<string>();
  for (const key of stdout.split("\0")) {
    const match = key.match(/^(filter\..+)\.(?:clean|smudge|process|required)$/i);
    if (match !== null) prefixes.add(match[1]);
  }
  const entries: GitConfigEntry[] = [];
  for (const prefix of prefixes) {
    entries.push(
      [`${prefix}.clean`, ""],
      [`${prefix}.smudge`, ""],
      [`${prefix}.process`, ""],
      [`${prefix}.required`, "false"],
    );
  }
  return entries;
}

/**
 * Run one daemon-internal git command with secrets/ambient Git controls scrubbed, global+system
 * config disabled, and every executable local checkout/status surface neutralized.
 *
 * Git has no wildcard override for `filter.<driver>.*`, so immediately before EACH command we
 * enumerate effective local driver keys using a non-index-reading `git config` call, then append
 * per-driver command-scope overrides through Git's highest-precedence config env. This covers
 * arbitrary driver names (including "=") and config included from repo config. Invalid/unreadable
 * config, or an override Git cannot parse, declines the operation; it never falls back to an
 * unsafe spawn.
 *
 * TOCTOU boundary: workspace calls are serialized per common git dir, so a model turn cannot race
 * its own follow-up bookkeeping. A separate process already running as the SAME daemon OS user can
 * rewrite `.git/config` in the tiny scan→spawn window; that actor already has the exact arbitrary
 * command authority this guard prevents passive repo config from gaining. We still re-scan per
 * command (rather than cache per turn) to keep that window as narrow as practical.
 *
 * Async spawn, NOT spawnSync: these run on the request path of a single-process daemon, and a
 * slow/locked repo must not stall every channel, the WS heartbeat, or sweeps. Non-zero status
 * (including config discovery failure, spawn failure, or timeout) is caller-handled, never thrown.
 */
async function git(cwd: string, argv: string[], timeoutMs = 15_000): Promise<GitResult> {
  const env = buildGitEnv();
  const startedAt = Date.now();
  const remaining = (): number => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const configuredFilters = await spawnGit(
    cwd,
    [
      "--no-pager",
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ],
    withGitConfig(env, SAFE_GIT_CONFIG),
    remaining(),
  );
  // `git config --get-regexp` exits 1 with empty stderr when there were simply no matches.
  if (configuredFilters.status !== 0 && !(configuredFilters.status === 1 && configuredFilters.stderr.trim() === "")) {
    return {
      status: 1,
      stdout: "",
      stderr: `could not inspect repository filter config safely: ${configuredFilters.stderr.trim() || "git config failed"}`,
    };
  }
  const filters = configuredFilters.status === 0 ? filterNeutralizerConfig(configuredFilters.stdout) : [];
  return spawnGit(cwd, ["--no-pager", ...argv], withGitConfig(env, [...SAFE_GIT_CONFIG, ...filters]), remaining());
}

/** Exported alias of the internal git runner (credentials/GIT_* scrubbed, global+system config off,
 * executable repo config neutralized, timeout-bounded, process-group-killed, never throws). Lets
 * the opencode backend re-assert the tool-less cwd's `.git` isolation barrier per spawn with the
 * same safe subprocess discipline used here. */
export function runGit(cwd: string, argv: string[], timeoutMs?: number): Promise<GitResult> {
  return git(cwd, argv, timeoutMs);
}

/**
 * Remove every config/plugin entry from a run cwd, then assert none remain. Runs before EVERY spawn
 * — NOT only for worktrees but for the shared tool-less cwd too: a Bash-granted workspace turn is
 * arbitrary shell and can plant `<DATA_DIR>/opencode-cwd/.opencode/plugin/x.ts` (auto-executes at
 * startup) or an `opencode.json` (OUTRANKS OPENCODE_CONFIG) into the sibling tool-less cwd, which
 * would then escalate every later tool-less call in any channel. So the strip must guard the run
 * cwd on every path. A failure to remove is a hard, fail-closed error. Exported for unit testing. */
export async function stripConfigEntries(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  for (const entry of WORKSPACE_STRIP_ENTRIES) {
    const p = join(cwd, entry);
    if (existsSync(p)) {
      try {
        await rm(p, { recursive: true, force: true });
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
export async function stripAndVerifyWorktree(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const stripped = await stripConfigEntries(cwd);
  if (!stripped.ok) return stripped;
  // The worktree's own `.git` is what stops opencode's config walk-up; without it the isolation
  // barrier is gone, so refuse rather than run.
  if (!existsSync(join(cwd, ".git"))) {
    return { ok: false, reason: "workspace isolation barrier (.git) is missing" };
  }
  return { ok: true };
}

/**
 * Mark every TRACKED strip entry in the worktree `skip-worktree` BEFORE stripConfigEntries deletes
 * it from disk. Repos routinely COMMIT AGENTS.md/opencode.json; without the bit their physical
 * removal shows up in the worktree index as `deleted:`, and the model's own intended
 * `git add -A && git commit` would stage those deletions into its feature branch — merging it
 * silently removes real files from the repo. skip-worktree makes git treat the on-disk absence as
 * "unchanged": nothing is staged, `status` stays clean. Fail-closed: if the tracked set can't be
 * enumerated or marked, the workspace declines rather than risk committing deletions. Idempotent
 * (re-marking is a no-op), and re-run after any HEAD move since a new commit may newly track an
 * entry. Exported for unit testing.
 */
export async function protectTrackedStripEntries(cwd: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  // Protect EXACTLY the tracked entries stripConfigEntries will physically remove — no more, no
  // less — so protect and strip agree on both filesystem kinds:
  //   - The gate is `existsSync(join(cwd, entry))`, the SAME check stripConfigEntries uses to
  //     decide what to `rm`. On case-insensitive macOS/APFS that resolves a committed `agents.md`
  //     as the strip target `AGENTS.md`, so it IS a target here; on case-sensitive Linux a
  //     lowercase `agents.md` is NOT `AGENTS.md`, so it's neither stripped nor protected (marking
  //     it skip-worktree would silently make the model's edits to an unrelated file invisible).
  //   - For each on-disk target, `:(icase)` enumerates the tracked path in its real committed
  //     casing so `update-index` marks the actual index entry (a plain pathspec matches the index
  //     case-SENSITIVELY and would miss a `agents.md` the strip is about to delete — the exact
  //     data-loss this protection closes).
  const targets = WORKSPACE_STRIP_ENTRIES.filter((e) => existsSync(join(cwd, e)));
  if (targets.length === 0) return { ok: true };
  const ls = await git(cwd, ["ls-files", "-z", "--", ...targets.map((e) => `:(icase)${e}`)]);
  if (ls.status !== 0) {
    return { ok: false, reason: `could not enumerate tracked opencode config entries: ${ls.stderr.trim() || "git ls-files failed"}` };
  }
  const tracked = [...new Set(ls.stdout.split("\0").filter((p) => p !== ""))];
  if (tracked.length === 0) return { ok: true };
  const mark = await git(cwd, ["update-index", "--skip-worktree", "--", ...tracked]);
  if (mark.status !== 0) {
    // A likely cause is an UNMERGED (conflicted) strip entry — update-index refuses to mark it.
    // Reported so prepareWorktree can recover (clear a stale lock, else recreate fresh) rather than
    // fail-closed forever.
    return { ok: false, reason: `could not mark tracked opencode config entries skip-worktree: ${mark.stderr.trim() || "git update-index failed"}` };
  }
  return { ok: true };
}

/**
 * Re-detach a REUSED worktree at the repo's current HEAD when nothing would be lost. Without this
 * the worktree stays frozen at whatever commit it was first created on, so a long-lived
 * (e.g. read-only review) channel answers from an ever-staler snapshot while humans keep pushing —
 * or, worse, stays parked on a feature branch a PRIOR turn's model checked out, so a later turn
 * asking about the default branch silently answers from that branch's state (live e2e: a "test
 * count on main" turn answered from an unmerged feature branch the thread before had created).
 * Guarded, all best-effort skips rather than failures:
 *   - only when `git status --porcelain` is EMPTY — model work-in-progress (uncommitted edits,
 *     untracked files) is never clobbered mid-task; the stripped config entries don't count
 *     because protectTrackedStripEntries marked them skip-worktree first;
 *   - a clean worktree ATTACHED to a branch always re-detaches: the branch ref keeps its commits
 *     reachable (worktree branches live in the shared ref store), so nothing is orphaned;
 *   - a DETACHED head only moves when it is an ANCESTOR of the repo HEAD — detached commits the
 *     repo's refs don't know have no other pointer, and moving would orphan them.
 * Best-effort by design: a failed advance leaves a stale-but-working worktree (freshness must
 * never take the channel down), unlike the strip/protect steps, which are fail-closed guards.
 *
 * Returns the branch name it moved OFF when the re-detach displaced a parked branch, else
 * undefined. The caller surfaces that as a prompt note: a resumed session whose context says
 * "I am on feature/x" would otherwise silently operate on the repo-tip tree with no signal that
 * HEAD moved — the displaced branch keeps the work, but the model must be told to check it out
 * again before continuing.
 */
async function advanceWorktreeIfClean(cwd: string, realRoot: string): Promise<string | undefined> {
  const repoHead = await git(realRoot, ["rev-parse", "HEAD"]);
  const wtHead = await git(cwd, ["rev-parse", "HEAD"]);
  if (repoHead.status !== 0 || wtHead.status !== 0) return undefined;
  const target = repoHead.stdout.trim();
  const current = wtHead.stdout.trim();
  if (target === "" || current === "") return undefined;
  const symref = await git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]);
  const branch = symref.status === 0 ? symref.stdout.trim() : undefined;
  // Detached at the tip already — the steady state, nothing to do. An ATTACHED worktree at the
  // tip still re-detaches below: left on the branch, the model's next commit would advance that
  // branch instead of landing detached, quietly resuming the parked-branch drift.
  if (branch === undefined && target === current) return undefined;
  const status = await git(cwd, ["status", "--porcelain"]);
  if (status.status !== 0 || status.stdout.trim() !== "") return undefined;
  if (branch === undefined && (await git(cwd, ["merge-base", "--is-ancestor", current, target])).status !== 0) {
    return undefined;
  }
  if ((await git(cwd, ["checkout", "--detach", target])).status !== 0) return undefined;
  return branch;
}

/**
 * Check `repoRoot` is usable as an opencode workspace root: it exists, is a git repository, and is
 * the repository TOPLEVEL. A subdirectory of a repo is DECLINED, never silently widened:
 * `git worktree add` checks out the ENTIRE repository and the run cwd/PWD are pinned to the
 * worktree root, so a subdir binding would hand the model the whole repo — paths the operator
 * never approved — where claude confines the same grant to the bound subdir. Shared by
 * prepareWorktree (call time) and the backend's grant preflight (workspace_set time) so the two
 * verdicts can never drift.
 */
export async function validateWorkspaceRoot(
  repoRoot: string,
): Promise<{ ok: true; realRoot: string } | { ok: false; reason: string }> {
  let realRoot: string;
  try {
    // `.native` folds case on a case-insensitive FS so this identity matches git's own on-disk
    // casing (the per-repo lock key and worktree hash derive from realRoot).
    realRoot = realpathSync.native(repoRoot);
  } catch {
    return { ok: false, reason: `workspace root "${repoRoot}" does not exist` };
  }
  // A real git repository is required: the worktree mechanism needs one, and a `.git` is what stops
  // opencode's config walk-up. A plain directory can't be isolated this way — decline explicitly.
  if ((await git(realRoot, ["rev-parse", "--is-inside-work-tree"])).status !== 0) {
    return {
      ok: false,
      reason: `workspace root "${repoRoot}" is not a git repository — the opencode backend needs a git repo to isolate (run \`git init\` there, or use the claude backend)`,
    };
  }
  // Refuse a path INSIDE the `.git` administrative dir: there `--is-inside-work-tree` prints
  // "false" but still exits 0, and `--show-prefix` is empty, so it would masquerade as a toplevel.
  // A worktree of the git dir is nonsensical (and it's not repo content the operator means to bind).
  if ((await git(realRoot, ["rev-parse", "--is-inside-git-dir"])).stdout.trim() === "true") {
    return { ok: false, reason: `workspace root "${repoRoot}" is inside a .git directory, not a working tree — bind the repository root` };
  }
  // Must be the repo TOPLEVEL, not a subdirectory: `git worktree add` checks out the WHOLE repo and
  // the run cwd/PWD are pinned to the worktree root, so a subdir root would hand the model the
  // entire repository (paths the operator never approved). `--show-prefix` is the cwd's path
  // relative to the toplevel: EMPTY ⇒ we ARE the toplevel. Deliberately not a realpath(root) vs
  // realpath(toplevel) STRING compare — on a case-insensitive filesystem node preserves the input
  // casing while git returns the on-disk casing, so a differently-cased-but-valid root would be
  // falsely declined as a subdir (a regression that wedged working channels). show-prefix sidesteps
  // path/case/symlink comparison entirely.
  const prefix = await git(realRoot, ["rev-parse", "--show-prefix"]);
  if (prefix.status !== 0) {
    return { ok: false, reason: `could not resolve the git toplevel of workspace root "${repoRoot}"` };
  }
  if (prefix.stdout.trim() !== "") {
    return {
      ok: false,
      reason:
        `workspace root "${repoRoot}" is a subdirectory of a git repository (${prefix.stdout.trim()} below its toplevel) — ` +
        `an opencode worktree would expose the whole repository, so bind the repo root itself, or use the claude ` +
        `backend (which confines the grant to the subdirectory)`,
    };
  }
  // Reject an UNBORN HEAD (a `git init`'d repo with no commits): `git worktree add … HEAD` fails
  // `fatal: invalid reference: HEAD` on EVERY call, so persisting such a binding wedges the channel
  // exactly like the grant shapes this preflight exists to catch. (The non-git message above steers
  // operators to `git init`, which lands them here — so the check must be explicit.)
  if ((await git(realRoot, ["rev-parse", "--verify", "--quiet", "HEAD"])).status !== 0) {
    return {
      ok: false,
      reason: `workspace root "${repoRoot}" has no commits yet — the opencode backend needs at least one commit to create a worktree (make an initial commit there)`,
    };
  }
  return { ok: true, realRoot };
}

/**
 * List remotes whose url/pushurl is a RELATIVE path. git resolves those against the directory the
 * command runs in, so a push that works from the bound repo fails from inside the isolation
 * worktree under DATA_DIR (live e2e: `origin = ../lemonade-origin.git` — pushes succeeded in the
 * repo, failed in the worktree, and the model then misreported the result). Surfaced as a WARNING
 * on the workspace_set confirmation, never a decline: a read-only or no-push channel is unaffected,
 * and the operator may fix the URL any time (`git remote set-url origin <absolute>`). pushurl is
 * checked too — it is the key git actually prefers for pushes. "Relative" = not absolute (`/`,
 * `~`), not a scheme URL (`https://`, `file://`, …), not scp-like (`host:path`) — bare paths like
 * `repos/origin.git` resolve relatively just like `../` does (verified live).
 */
export async function findRelativeRemotes(repoRoot: string): Promise<string[]> {
  const res = await git(repoRoot, ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"]);
  if (res.status !== 0) return []; // exit 1 = no remotes configured; nothing to warn about
  const isRelative = (u: string): boolean =>
    !u.startsWith("/") && !u.startsWith("~") && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(u) && !/^[^/]+:/.test(u);
  const flagged: string[] = [];
  for (const line of res.stdout.split("\n")) {
    const m = line.match(/^remote\.(.+)\.(url|pushurl) (.+)$/);
    if (m !== null && isRelative(m[3])) {
      flagged.push(`${m[1]}${m[2] === "pushurl" ? " (pushurl)" : ""} → ${m[3]}`);
    }
  }
  return flagged;
}

/**
 * Ensure an isolated, config-free git worktree of `repoRoot` exists under `worktreesDir`, and return
 * its path. Creates it on first use (detached at HEAD so the model can cut its own feature
 * branches), reuses it thereafter — advancing a CLEAN reused worktree to the repo's current HEAD
 * (see advanceWorktreeIfClean) — and strips+verifies it clean on every call. `created` reports
 * whether this call made the worktree fresh (callers use it to invalidate cwd-scoped sessions
 * that predate the directory). DECLINES (ok:false) when `repoRoot` is not a git-repo toplevel or
 * the worktree can't be created/isolated/protected — the caller turns that into an explicit error
 * reply, never a silent tool-less run.
 */
export async function prepareWorktree(args: {
  repoRoot: string;
  worktreesDir: string;
}): Promise<
  | {
      ok: true;
      cwd: string;
      created: boolean;
      /** Branch the reuse re-detach displaced (see advanceWorktreeIfClean) — the caller must tell
       * the model, or a resumed session keeps believing it is still on that branch. */
      redetachedFrom?: string;
    }
  | { ok: false; reason: string }
> {
  const root = await validateWorkspaceRoot(args.repoRoot);
  if (!root.ok) return root;
  const realRoot = root.realRoot;
  mkdirSync(args.worktreesDir, { recursive: true });
  const cwd = join(args.worktreesDir, worktreeKey(realRoot));

  // Blow away any stale directory + worktree registration and create fresh. `git worktree add`
  // refuses if the path exists non-empty or is a known-but-missing worktree, so prune first.
  const recreate = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    if (existsSync(cwd)) {
      try {
        await rm(cwd, { recursive: true, force: true });
      } catch {
        /* add will fail below and we surface it */
      }
    }
    await git(realRoot, ["worktree", "prune"]);
    const add = await git(realRoot, ["worktree", "add", "--detach", cwd, "HEAD"]);
    if (add.status !== 0 || !existsSync(join(cwd, ".git"))) {
      return { ok: false, reason: `could not create an isolated git worktree for the workspace: ${add.stderr.trim() || "git worktree add failed"}` };
    }
    return { ok: true };
  };

  // Protect the strip entries, first clearing a STALE index.lock and retrying if the initial mark
  // fails. All opencode calls are serialized (one process on the store), so any lock left in the
  // worktree's git dir is a leftover (e.g. a prior SIGKILL-on-timeout, or a model's crashed git) —
  // removing it and retrying preserves the model's uncommitted work, where jumping straight to a
  // recreate would discard it. A genuine unmerged-conflict failure survives the retry (the lock
  // isn't the cause) and the caller then recreates.
  const protectWithLockRetry = async (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    let p = await protectTrackedStripEntries(cwd);
    if (p.ok) return p;
    const lockRel = (await git(cwd, ["rev-parse", "--git-path", "index.lock"])).stdout.trim();
    if (lockRel !== "") {
      try {
        await rm(resolve(cwd, lockRel), { force: true });
      } catch {
        /* retry surfaces any real failure */
      }
    }
    p = await protectTrackedStripEntries(cwd);
    return p;
  };

  let created = false;
  const worktreeValid = existsSync(join(cwd, ".git")) && (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).status === 0;
  if (!worktreeValid) {
    const made = await recreate();
    if (!made.ok) return made;
    created = true;
  }
  // Protect BEFORE the first strip ever deletes a tracked entry. If protect still fails on a REUSED
  // worktree after the stale-lock retry, its index is in a state update-index can't mark — most
  // likely an UNRESOLVED merge conflict on a strip entry (a Bash-granted model's `git merge`
  // mid-turn). Failing closed there would wedge the channel forever (every later turn declines
  // before the backend runs, so the model can never resolve the conflict through the bot). Instead
  // recreate the ephemeral worktree fresh (commits live in the shared ref store, so only the
  // uncommitted in-flight merge is discarded) and protect the clean index. A fresh worktree that
  // STILL can't be protected is a genuine, non-recoverable decline.
  let protectedEntries = created ? await protectTrackedStripEntries(cwd) : await protectWithLockRetry();
  if (!protectedEntries.ok && !created) {
    const remade = await recreate();
    if (!remade.ok) return remade;
    created = true;
    protectedEntries = await protectTrackedStripEntries(cwd);
  }
  if (!protectedEntries.ok) return protectedEntries;
  let redetachedFrom: string | undefined;
  if (!created) {
    redetachedFrom = await advanceWorktreeIfClean(cwd, realRoot);
    // A HEAD advance may bring in a newly-tracked strip entry — re-protect (idempotent on the
    // already-marked ones). A failure here is transient index state; clear a stale lock + retry,
    // else recreate fresh as above.
    let reProtected = await protectWithLockRetry();
    if (!reProtected.ok) {
      const remade = await recreate();
      if (!remade.ok) return remade;
      created = true;
      redetachedFrom = undefined; // a fresh worktree has no displaced-branch state to report
      reProtected = await protectTrackedStripEntries(cwd);
    }
    if (!reProtected.ok) return reProtected;
  }
  const stripped = await stripAndVerifyWorktree(cwd);
  if (!stripped.ok) return stripped;
  return { ok: true, cwd, created, ...(redetachedFrom !== undefined ? { redetachedFrom } : {}) };
}
