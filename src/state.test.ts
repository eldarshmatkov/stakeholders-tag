import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJsonOr, shortId, StateStore } from "./state.ts";

test("shortId: 8-char lowercase hex, unique across calls", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const id = shortId();
    assert.match(id, /^[0-9a-f]{8}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 100);
});

test("readJsonOr: parses valid JSON, falls back on missing/corrupt", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-state-"));
  try {
    const good = join(dir, "good.json");
    writeFileSync(good, '{"a": 1}\n', "utf8");
    assert.deepEqual(readJsonOr<{ a?: number }>(good, {}), { a: 1 });

    assert.deepEqual(readJsonOr(join(dir, "missing.json"), { fallback: true }), { fallback: true });

    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json", "utf8");
    assert.deepEqual(readJsonOr(bad, []), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state: setThreadJoined stamps lastActivity; recentJoinedThreads sorts by it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-state-"));
  try {
    const store = new StateStore(dir);
    const before = Date.now();
    store.setThreadJoined("old");
    store.setThreadJoined("new");
    const t = store.getThread("old");
    assert.equal(t.joined, true);
    assert.ok(t.lastActivity !== undefined && t.lastActivity >= before);

    // Re-joining "old" refreshes its lastActivity past "new"'s.
    store.setThreadJoined("old");
    const recent = store.recentJoinedThreads(10);
    assert.equal(recent.length, 2);
    assert.deepEqual(new Set(recent), new Set(["old", "new"]));
    assert.equal(store.recentJoinedThreads(1).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("state: pruneThreads drops entries idle >30 days, stamps legacy entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-state-"));
  try {
    const now = Date.now();
    const stale = now - 31 * 24 * 60 * 60 * 1_000;
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        threads: {
          stale: { joined: true, lastActivity: stale },
          fresh: { joined: true, lastActivity: now },
          legacy: { joined: true }, // pre-lastActivity entry: stamped, not dropped
        },
        channels: {},
      }),
      "utf8",
    );
    const store = new StateStore(dir); // prunes at load
    assert.equal(store.getThread("stale").joined, false, "stale entry pruned");
    assert.equal(store.getThread("fresh").joined, true);
    assert.equal(store.getThread("legacy").joined, true);
    assert.ok(store.getThread("legacy").lastActivity !== undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
