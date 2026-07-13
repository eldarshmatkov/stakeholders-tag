import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBranchTips, parseForEachRef, diffTips } from "./git.ts";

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

test("readBranchTips: a non-repo / nonexistent cwd resolves to undefined, distinct from a valid empty repo", async () => {
  const tips = await readBranchTips("/definitely/not/a/real/dir/xyzzy", 3_000);
  assert.equal(tips, undefined);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
