import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readBranchTips,
  readRepoTips,
  readGitCommonDir,
  parseForEachRef,
  parseWorktreeList,
  diffTips,
  diffRepoTips,
} from "./git.ts";
import { realpathSync } from "node:fs";
import { execFileSync as execFile } from "node:child_process";

// The live field separator between %(refname) and %(objectname) — a single space (see git.ts:
// must be spawn-safe, i.e. NOT a NUL byte). refnames/SHAs contain no spaces, so the first space splits.
const SEP = " ";

test("parseForEachRef: parses 'refname objectname' lines; skips blank/short", () => {
  const stdout = [`refs/heads/main${SEP}aaa111`, `refs/heads/feature/x${SEP}bbb222`, "", "garbage-no-sep"].join("\n");
  const tips = parseForEachRef(stdout);
  assert.equal(tips.size, 2);
  assert.equal(tips.get("refs/heads/main"), "aaa111");
  assert.equal(tips.get("refs/heads/feature/x"), "bbb222", "a '/' in the refname is preserved (split on the FIRST separator)");
  assert.equal(parseForEachRef("").size, 0);
});

test("diffTips: new branch or moved tip -> true; identical or deletion-only -> false", () => {
  const before = new Map([
    ["refs/heads/main", "aaa"],
    ["refs/heads/old", "ccc"],
  ]);
  assert.equal(diffTips(before, new Map(before)), false, "identical snapshots = no commits");

  const newBranch = new Map(before).set("refs/heads/feature/x", "ddd");
  assert.equal(diffTips(before, newBranch), true, "a new branch = commit activity");

  const moved = new Map(before).set("refs/heads/main", "zzz");
  assert.equal(diffTips(before, moved), true, "a moved tip = commit activity");

  const deletedOnly = new Map([["refs/heads/main", "aaa"]]); // 'old' removed, nothing added/moved
  assert.equal(diffTips(before, deletedOnly), false, "a deletion alone is NOT commit activity");
});

test("parseWorktreeList: maps each worktree path (spaces preserved) to its HEAD; bare stanzas contribute nothing", () => {
  const stdout = [
    "worktree /srv/repos/my repo",
    "HEAD aaa111",
    "branch refs/heads/main",
    "",
    "worktree /data/opencode-worktrees/deadbeef",
    "HEAD bbb222",
    "detached",
    "",
    "worktree /srv/bare.git",
    "bare",
    "",
  ].join("\n");
  const heads = parseWorktreeList(stdout);
  assert.equal(heads.size, 2);
  assert.equal(heads.get("/srv/repos/my repo"), "aaa111", "a path containing spaces survives (prefix slice, not split)");
  assert.equal(heads.get("/data/opencode-worktrees/deadbeef"), "bbb222", "a detached worktree HEAD is captured");
  assert.equal(parseWorktreeList("").size, 0);
});

test("diffRepoTips: a detached worktree HEAD moving to an unseen sha IS activity; a fresh worktree at an existing tip is NOT", () => {
  const before = {
    branches: new Map([["refs/heads/main", "aaa"]]),
    worktreeHeads: new Map([["/repo", "aaa"]]),
  };
  assert.equal(diffRepoTips(before, { branches: new Map(before.branches), worktreeHeads: new Map(before.worktreeHeads) }), false);

  // The opencode backend creates its isolation worktree mid-turn, detached AT the current tip —
  // bookkeeping, not commits. Only a sha nothing pointed at before means work happened.
  const freshWorktree = {
    branches: new Map(before.branches),
    worktreeHeads: new Map([...before.worktreeHeads, ["/data/wt/abc", "aaa"]]),
  };
  assert.equal(diffRepoTips(before, freshWorktree), false, "new worktree at an existing tip = no activity");

  // The default `git commit` on that detached HEAD moves ONLY the worktree HEAD — refs/heads never
  // sees it, which is exactly the blindness this axis exists to close.
  const detachedCommit = {
    branches: new Map(before.branches),
    worktreeHeads: new Map([...before.worktreeHeads, ["/data/wt/abc", "fff999"]]),
  };
  assert.equal(diffRepoTips(before, detachedCommit), true, "a detached-HEAD commit = activity");

  const branchCommit = {
    branches: new Map([["refs/heads/main", "zzz"]]),
    worktreeHeads: new Map(before.worktreeHeads),
  };
  assert.equal(diffRepoTips(before, branchCommit), true, "branch moves still count (diffTips axis)");
});

test("readBranchTips/readRepoTips/readGitCommonDir: a non-repo / nonexistent cwd resolves to undefined", async () => {
  assert.equal(await readBranchTips("/definitely/not/a/real/dir/xyzzy", 3_000), undefined);
  assert.equal(await readRepoTips("/definitely/not/a/real/dir/xyzzy", 3_000), undefined);
  assert.equal(await readGitCommonDir("/definitely/not/a/real/dir/xyzzy", 3_000), undefined);
});

test("readGitCommonDir: a linked worktree shares its main repo's key (so linked-worktree roots serialize together)", async () => {
  const base = mkdtempSync(join(tmpdir(), "git-common-"));
  try {
    const main = join(base, "main");
    const g = (cwd: string, ...args: string[]): void => {
      execFile("git", args, { cwd, stdio: ["ignore", "ignore", "ignore"] });
    };
    execFile("git", ["init", "-q", main], { stdio: ["ignore", "ignore", "ignore"] });
    g(main, "config", "user.email", "t@example.com");
    g(main, "config", "user.name", "Tester");
    writeFileSync(join(main, "f.txt"), "hi");
    g(main, "add", "f.txt");
    g(main, "commit", "-q", "-m", "init");
    const linked = join(base, "linked");
    g(main, "worktree", "add", "-q", "--detach", linked, "HEAD");

    const mainKey = await readGitCommonDir(main, 5_000);
    const linkedKey = await readGitCommonDir(linked, 5_000);
    assert.ok(mainKey !== undefined && linkedKey !== undefined);
    // Same shared ref store → same key, so the workspace turn lock unifies them (the toplevel
    // would give two different keys and let their commit-observation windows cross-arm).
    assert.equal(linkedKey, mainKey, "linked worktree and main tree resolve to one repo key");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("readBranchTips: reads real branch tips from a live git repo (regression: the --format arg must be spawn-safe — a NUL byte makes spawn throw ERR_INVALID_ARG_VALUE, which would swallow to an empty map and silently break auto-close commit detection)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-peek-"));
  try {
    const git = (...args: string[]): void => {
      execFileSync("git", args, { cwd: dir, stdio: ["ignore", "ignore", "ignore"] });
    };
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Tester");
    writeFileSync(join(dir, "f.txt"), "hi");
    git("add", "f.txt");
    git("commit", "-q", "-m", "init");

    const tips = await readBranchTips(dir, 5_000);
    assert.ok(tips instanceof Map);
    assert.equal(tips.size, 1, "exactly one local branch after the initial commit — a 0 here means the peek returned empty (the NUL-in-argv bug)");
    const [ref, sha] = [...tips.entries()][0];
    assert.ok(ref.startsWith("refs/heads/"), "refname under refs/heads");
    assert.match(sha, /^[0-9a-f]{7,64}$/, "objectname is a hex sha — proves the space-separated format actually parsed");

    const repo = await readRepoTips(dir, 5_000);
    assert.ok(repo !== undefined);
    assert.equal(repo.branches.size, 1);
    assert.equal(repo.worktreeHeads.size, 1, "the main working tree appears in the worktree-HEAD axis");
    assert.equal([...repo.worktreeHeads.values()][0], sha, "its HEAD matches the branch tip");

    const commonDir = await readGitCommonDir(dir, 5_000);
    assert.equal(commonDir, realpathSync(join(dir, ".git")), "common dir resolves to the repo's .git");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
