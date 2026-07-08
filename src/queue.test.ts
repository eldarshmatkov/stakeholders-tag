import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyedQueue } from "./queue.ts";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("queue: same key runs strictly in order", async () => {
  const q = new KeyedQueue();
  const events: string[] = [];
  const gate = deferred();

  const first = q.run("t1", async () => {
    events.push("first-start");
    await gate.promise;
    events.push("first-end");
  });
  const second = q.run("t1", async () => {
    events.push("second-start");
  });

  // Let microtasks run: second must NOT have started while first is pending.
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["first-start"]);

  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first-start", "first-end", "second-start"]);
});

test("queue: different keys run concurrently", async () => {
  const q = new KeyedQueue();
  const events: string[] = [];
  const gate = deferred();

  const a = q.run("a", async () => {
    events.push("a-start");
    await gate.promise;
  });
  const b = q.run("b", async () => {
    events.push("b-start");
  });

  await b; // b finishes while a is still blocked
  assert.deepEqual(events, ["a-start", "b-start"]);
  gate.resolve();
  await a;
});

test("queue: a rejected task does not block later tasks; caller sees the rejection", async () => {
  const q = new KeyedQueue();
  const boom = q.run("k", async () => {
    throw new Error("boom");
  });
  await assert.rejects(boom, /boom/);

  let ran = false;
  await q.run("k", async () => {
    ran = true;
  });
  assert.equal(ran, true);
});

test("queue: entries are cleaned up after the chain settles", async () => {
  const q = new KeyedQueue();
  await q.run("k1", async () => {});
  await q.run("k2", async () => {}).catch(() => {});
  // cleanup runs on a microtask after settle
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(q.size, 0);
});

test("queue: entry survives while a newer task is still queued", async () => {
  const q = new KeyedQueue();
  const gate = deferred();
  const first = q.run("k", () => gate.promise);
  const second = q.run("k", async () => {});
  assert.equal(q.size, 1);
  gate.resolve();
  await Promise.all([first, second]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(q.size, 0);
});
