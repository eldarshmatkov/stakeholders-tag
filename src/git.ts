// Read-only git peek for the task auto-close feature (see docs/DESIGN.md / project.ts).
//
// This is the ONE place the daemon shells out to git for itself — a deliberate, scoped break of the
// otherwise git-free daemon (backend/opencode-workspace.ts shells out too, but for the backend's
// worktree bookkeeping). It only ever READS (`for-each-ref`, `worktree list`, `rev-parse` — no
// working-tree or index writes) to answer "did this workspace turn produce new commits?" and "which
// repository does this path belong to?". Everything is timeout-bounded, cwd-scoped, GIT_*-scrubbed
// (an ambient GIT_DIR/GIT_WORK_TREE would silently relocate the peek to another repo), and
// error-swallowing: a missing git, a non-repo cwd, or a slow/locked repo resolves to `undefined`,
// never a throw. This is deliberately distinct from a successful snapshot of a valid repository
// with zero branches (empty maps): callers skip close detection unless BOTH peeks succeeded. The
// pure parse/diff cores are split out so the interesting logic is unit-testable without a real
// repo (same split as backend/claude.ts's buildClaudeArgv).

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";

/** A single SPACE between the two %-fields. git refnames cannot contain a space (git
 * check-ref-format forbids ASCII space) and object names are hex, so the FIRST space
 * unambiguously splits refname from objectname — as collision-proof as a NUL would be.
 * Do NOT use "\x00" here: Node's child_process.spawn rejects any argument containing a NUL
 * byte (ERR_INVALID_ARG_VALUE), which readRepoTips would swallow to `undefined` — silently
 * disabling commit detection so the auto-close proposal could never arm. */
const FIELD_SEP = " ";

/** Spawn one read-only git command and capture stdout. Resolves `undefined` on ANY failure
 * (spawn error, non-zero exit, timeout) — the shared fail-closed contract of every reader here. */
function runGitCapture(cwd: string, argv: string[], timeoutMs: number): Promise<string | undefined> {
  return new Promise<string | undefined>((resolvePromise) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    let child;
    try {
      child = spawn("git", argv, { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // spawn itself can throw synchronously (e.g. cwd does not exist) — fail closed.
      resolvePromise(undefined);
      return;
    }

    let stdout = "";
    let settled = false;
    const done = (out: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(out);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(undefined);
    }, timeoutMs);
    timer.unref();

    child.on("error", () => done(undefined));
    child.on("close", (code) => done(code === 0 ? stdout : undefined));
  });
}

/**
 * Parse `git for-each-ref --format=%(refname) %(objectname)` output into refname -> objectname.
 * Blank/short lines are skipped rather than throwing (this feeds a best-effort signal, not a store).
 */
export function parseForEachRef(stdout: string): Map<string, string> {
  const tips = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const sep = line.indexOf(FIELD_SEP);
    if (sep <= 0) continue;
    const refname = line.slice(0, sep);
    const objectname = line.slice(sep + 1).trim();
    if (objectname !== "") tips.set(refname, objectname);
  }
  return tips;
}

/**
 * Parse `git worktree list --porcelain` output into worktree path -> HEAD sha. Covers the main
 * working tree and every linked worktree, INCLUDING detached HEADs — which `refs/heads` can never
 * show. Paths may contain spaces (prefix-sliced, not split); a bare-repo stanza has no HEAD line
 * and contributes nothing. Skipped lines never throw (best-effort signal, same as parseForEachRef).
 */
export function parseWorktreeList(stdout: string): Map<string, string> {
  const heads = new Map<string, string>();
  let current: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = line.slice("worktree ".length).trim();
    } else if (line.startsWith("HEAD ") && current !== undefined) {
      const sha = line.slice("HEAD ".length).trim();
      if (sha !== "") heads.set(current, sha);
    } else if (line === "") {
      current = undefined;
    }
  }
  return heads;
}

/** One repository activity snapshot: local branch tips plus every worktree's HEAD. */
export interface RepoTips {
  /** refs/heads refname -> commit sha. */
  branches: Map<string, string>;
  /** worktree path -> that worktree's HEAD sha (main working tree included, detached or not). */
  worktreeHeads: Map<string, string>;
}

/**
 * True when `after` shows commit activity relative to `before`: a NEW branch appeared, or an existing
 * branch's tip moved. A branch that only DISAPPEARED is not commit activity, so it alone returns false
 * (a deletion must never be read as "work happened"). Symmetric additions/moves are what ship-feature
 * (new feature branch + commits) produces.
 */
export function diffTips(before: Map<string, string>, after: Map<string, string>): boolean {
  for (const [refname, objectname] of after) {
    const prior = before.get(refname);
    if (prior === undefined || prior !== objectname) return true;
  }
  return false;
}

/**
 * True when `after` shows commit activity relative to `before`, on either axis:
 *   - branches: diffTips (new branch / moved tip; deletions alone don't count), OR
 *   - worktree HEADs: some worktree now points at a commit that existed NOWHERE in the before
 *     snapshot (neither as a branch tip nor as any worktree's HEAD).
 * The worktree rule is set-membership, NOT per-path move detection, deliberately: the opencode
 * backend creates/prunes its isolation worktrees mid-turn, and a brand-new worktree checked out at
 * an existing tip is bookkeeping, not work — only a sha nothing pointed at before means new commits
 * (e.g. the model committing on a detached worktree HEAD, which refs/heads can never show).
 */
export function diffRepoTips(before: RepoTips, after: RepoTips): boolean {
  if (diffTips(before.branches, after.branches)) return true;
  const known = new Set([...before.branches.values(), ...before.worktreeHeads.values()]);
  for (const sha of after.worktreeHeads.values()) {
    if (!known.has(sha)) return true;
  }
  return false;
}

/**
 * Snapshot local branch tips (refname -> commit sha) in `cwd`. Read-only, timeout-bounded, and
 * error-swallowing: ANY failure (git absent, not a repo, timeout, non-zero exit) resolves to
 * `undefined`. A successful repository with zero branches resolves to an empty map. Never rejects.
 */
export async function readBranchTips(cwd: string, timeoutMs = 5_000): Promise<Map<string, string> | undefined> {
  const out = await runGitCapture(cwd, ["for-each-ref", `--format=%(refname)${FIELD_SEP}%(objectname)`, "refs/heads"], timeoutMs);
  return out === undefined ? undefined : parseForEachRef(out);
}

/**
 * Snapshot the repository's full activity surface: branch tips AND every worktree's HEAD (the two
 * spawns run in parallel). `undefined` when EITHER peek fails — a partial snapshot could diff as a
 * false "no activity"/"new activity", so callers skip close detection unless both succeeded, same
 * contract as readBranchTips.
 */
export async function readRepoTips(cwd: string, timeoutMs = 5_000): Promise<RepoTips | undefined> {
  const [refsOut, worktreesOut] = await Promise.all([
    runGitCapture(cwd, ["for-each-ref", `--format=%(refname)${FIELD_SEP}%(objectname)`, "refs/heads"], timeoutMs),
    runGitCapture(cwd, ["worktree", "list", "--porcelain"], timeoutMs),
  ]);
  if (refsOut === undefined || worktreesOut === undefined) return undefined;
  return { branches: parseForEachRef(refsOut), worktreeHeads: parseWorktreeList(worktreesOut) };
}

/**
 * A stable identity KEY for the repository containing `cwd` — the realpath of its COMMON git dir
 * (`git rev-parse --git-common-dir`), or `undefined` when cwd is not inside a git working tree.
 * Lets callers key per-REPO concerns (the workspace turn lock, the auto-close snapshots) by the
 * repository's shared ref store rather than by a working-tree path. Deliberately NOT `--show-toplevel`:
 * a LINKED worktree has a different toplevel but the SAME common dir as its main tree, so two
 * workspace roots that are linked worktrees of one repo (a common way to give channels separate
 * checkouts) must still serialize/observe together — the toplevel would give them distinct keys and
 * let their commit-observation windows cross-arm. `--git-common-dir` is relative (`.git`) when run
 * at a repo root, so it is resolved against `cwd` before realpath.
 */
export async function readGitCommonDir(cwd: string, timeoutMs = 5_000): Promise<string | undefined> {
  const out = await runGitCapture(cwd, ["rev-parse", "--git-common-dir"], timeoutMs);
  if (out === undefined) return undefined;
  const raw = out.trim();
  if (raw === "") return undefined;
  const abs = isAbsolute(raw) ? raw : resolvePath(cwd, raw);
  try {
    // `.native` folds case on a case-insensitive FS, so a `WORKSPACE_ROOTS` path cased differently
    // from disk still yields the same lock key as any other root of this repo (the JS realpathSync
    // preserves the input casing on macOS, which would split the lock and let turns cross-arm).
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}
