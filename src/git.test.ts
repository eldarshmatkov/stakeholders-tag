import { test } from "node:test";
import assert from "node:assert/strict";
import { readBranchTips, parseForEachRef, diffTips } from "./git.ts";

const NUL = "\x00";

test("parseForEachRef: parses refname\\0objectname lines; skips blank/short", () => {
  const stdout = [`refs/heads/main${NUL}aaa111`, `refs/heads/feature/x${NUL}bbb222`, "", "garbage-no-nul"].join("\n");
  const tips = parseForEachRef(stdout);
  assert.equal(tips.size, 2);
  assert.equal(tips.get("refs/heads/main"), "aaa111");
  assert.equal(tips.get("refs/heads/feature/x"), "bbb222", "a '/' in the refname is preserved (NUL separator)");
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

test("readBranchTips: a non-repo / nonexistent cwd resolves to an empty map (never throws)", async () => {
  const tips = await readBranchTips("/definitely/not/a/real/dir/xyzzy", 3_000);
  assert.ok(tips instanceof Map);
  assert.equal(tips.size, 0);
});
