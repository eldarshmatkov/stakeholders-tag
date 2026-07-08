import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./memory.ts";

test("memory: add/list/remove round-trip persists to disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-mem-"));
  try {
    const store = new MemoryStore(dir);
    assert.deepEqual(store.list("chan1"), []);

    const a = store.add("chan1", "retro is every second Thursday");
    const b = store.add("chan1", "staging URL is https://staging.example.com");
    assert.match(a.id, /^[0-9a-f]{8}$/);
    assert.notEqual(a.id, b.id);
    assert.equal(typeof a.createdAt, "string");

    const listed = store.list("chan1");
    assert.deepEqual(
      listed.map((e) => e.text),
      ["retro is every second Thursday", "staging URL is https://staging.example.com"],
    );

    // other channels are isolated
    assert.deepEqual(store.list("chan2"), []);

    // a fresh store instance reads the same data back from disk
    const reopened = new MemoryStore(dir);
    assert.equal(reopened.list("chan1").length, 2);

    assert.equal(store.remove("chan1", a.id), true);
    assert.equal(store.remove("chan1", a.id), false, "second remove of same id fails");
    assert.equal(store.remove("chan1", "nonexist"), false);
    assert.deepEqual(
      store.list("chan1").map((e) => e.id),
      [b.id],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
