// Read-only git peek for the task auto-close feature (see docs/DESIGN.md / project.ts).
//
// This is the ONE place the daemon shells out to git — a deliberate, scoped break of the otherwise
// git-free daemon. It only ever READS branch tips (`git for-each-ref`, no working-tree or index
// writes) to answer "did this workspace turn produce new commits?". Everything is timeout-bounded,
// cwd-scoped, and error-swallowing: a missing git, a non-repo cwd, or a slow/locked repo resolves to
// `undefined`, never a throw. This is deliberately distinct from a successful snapshot of a valid
// repository with zero branches (an empty map): callers skip close detection unless BOTH peeks
// succeeded. The pure parse/diff core is split out so the interesting
// logic is unit-testable without a real repo (same split as backend/claude.ts's buildClaudeArgv).

import { spawn } from "node:child_process";

/** A single SPACE between the two %-fields. git refnames cannot contain a space (git
 * check-ref-format forbids ASCII space) and object names are hex, so the FIRST space
 * unambiguously splits refname from objectname — as collision-proof as a NUL would be.
 * Do NOT use "\x00" here: Node's child_process.spawn rejects any argument containing a NUL
 * byte (ERR_INVALID_ARG_VALUE), which readBranchTips would swallow to an empty map — silently
 * disabling commit detection so the auto-close proposal could never arm. */
const FIELD_SEP = " ";

/**
 * Parse `git for-each-ref --format=%(refname)%00%(objectname)` output into refname -> objectname.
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
 * Snapshot local branch tips (refname -> commit sha) in `cwd`. Read-only, timeout-bounded, and
 * error-swallowing: ANY failure (git absent, not a repo, timeout, non-zero exit) resolves to
 * `undefined`. A successful repository with zero branches resolves to an empty map. Never rejects.
 */
export function readBranchTips(cwd: string, timeoutMs = 5_000): Promise<Map<string, string> | undefined> {
  return new Promise<Map<string, string> | undefined>((resolvePromise) => {
    let child;
    try {
      child = spawn("git", ["for-each-ref", `--format=%(refname)${FIELD_SEP}%(objectname)`, "refs/heads"], {
        cwd,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // spawn itself can throw synchronously (e.g. cwd does not exist) — fail closed.
      resolvePromise(undefined);
      return;
    }

    let stdout = "";
    let settled = false;
    const done = (tips: Map<string, string> | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(tips);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => (stdout += chunk));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done(undefined);
    }, timeoutMs);
    timer.unref();

    child.on("error", () => done(undefined));
    child.on("close", (code) => done(code === 0 ? parseForEachRef(stdout) : undefined));
  });
}
