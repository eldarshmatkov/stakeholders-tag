import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, mergeWatermarks, newSessionId, postsAfterWatermark, watermarkOf } from "./sessions.ts";
import type { SessionRecord } from "./sessions.ts";

function record(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: newSessionId(),
    cwd: "/data/claude-cwd",
    lastSentCreateAt: 1_000,
    lastSentIds: ["p1"],
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("SessionStore: set/get/delete round-trips and persists across instances", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-sess-"));
  try {
    const store = new SessionStore(dir);
    const rec = record();
    store.set("root1", rec);
    assert.deepEqual(store.get("root1"), rec);

    // A fresh instance reads the same file (daemon restart survival).
    const reopened = new SessionStore(dir);
    assert.deepEqual(reopened.get("root1"), rec);

    reopened.delete("root1");
    assert.equal(reopened.get("root1"), undefined);
    assert.equal(new SessionStore(dir).get("root1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionStore: prune drops records idle past the 30-day TTL, keeps fresh ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-sess-"));
  try {
    const store = new SessionStore(dir);
    const now = Date.now();
    store.set("stale", record({ updatedAt: now - 31 * 24 * 60 * 60 * 1_000 }));
    store.set("fresh", record({ updatedAt: now }));
    store.prune(now);
    assert.equal(store.get("stale"), undefined);
    assert.notEqual(store.get("fresh"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newSessionId: v4-UUID shaped and unique per call (the CLI rejects a reused --session-id)", () => {
  const a = newSessionId();
  const b = newSessionId();
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(a, b);
});

test("postsAfterWatermark: strictly-newer pass; same-ms posts pass only when their id is unseen", () => {
  const posts = [
    { id: "p1", create_at: 1_000 }, // already sent (in lastSentIds)
    { id: "p2", create_at: 1_000 }, // same ms, NOT sent — must survive
    { id: "p3", create_at: 999 }, // older — gone
    { id: "p4", create_at: 1_001 }, // newer — survives
  ];
  const delta = postsAfterWatermark(posts, { lastSentCreateAt: 1_000, lastSentIds: ["p1"] });
  assert.deepEqual(
    delta.map((p) => p.id),
    ["p2", "p4"],
  );
});

test("watermarkOf: max create_at with ALL ids tied at it; undefined for no posts", () => {
  assert.equal(watermarkOf([]), undefined);
  const wm = watermarkOf([
    { id: "a", create_at: 5 },
    { id: "b", create_at: 9 },
    { id: "c", create_at: 9 },
  ]);
  assert.deepEqual(wm, { lastSentCreateAt: 9, lastSentIds: ["b", "c"] });
});

test("watermark helpers compose: nothing sent twice, nothing dropped across turns", () => {
  const turn1 = [
    { id: "a", create_at: 5 },
    { id: "b", create_at: 9 },
  ];
  const wm = watermarkOf(turn1);
  assert.ok(wm !== undefined);
  // Next fetch returns overlap + a same-ms newcomer + a newer post.
  const turn2Fetch = [...turn1, { id: "c", create_at: 9 }, { id: "d", create_at: 12 }];
  const delta = postsAfterWatermark(turn2Fetch, wm);
  assert.deepEqual(
    delta.map((p) => p.id),
    ["c", "d"],
  );
});

test("mergeWatermarks: later wins in both directions; a tie unions ids (regression: never move backward)", () => {
  const stored = { lastSentCreateAt: 1_000, lastSentIds: ["b", "c"] };
  // The turn force-sent an OLD post — merging must keep the stored (later) mark.
  assert.deepEqual(mergeWatermarks(stored, { lastSentCreateAt: 900, lastSentIds: ["a"] }), stored);
  // Normal forward progress.
  assert.deepEqual(mergeWatermarks(stored, { lastSentCreateAt: 1_500, lastSentIds: ["d"] }), {
    lastSentCreateAt: 1_500,
    lastSentIds: ["d"],
  });
  // Same-ms tie: ids union (dropping "b" here would re-send it as 'new' next turn).
  assert.deepEqual(mergeWatermarks(stored, { lastSentCreateAt: 1_000, lastSentIds: ["c", "d"] }), {
    lastSentCreateAt: 1_000,
    lastSentIds: ["b", "c", "d"],
  });
});
