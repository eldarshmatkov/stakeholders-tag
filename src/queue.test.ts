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

test("queue: run returns the task's own value (generic result, no closure smuggling needed)", async () => {
  const q = new KeyedQueue();
  const value = await q.run("k", async () => ({ answer: 42 }));
  assert.deepEqual(value, { answer: 42 });
});

test("queue: acquire holds the key until release; queued work and holders stay FIFO", async () => {
  const q = new KeyedQueue();
  const events: string[] = [];

  const release1 = await q.acquire("k");
  events.push("held-1");
  const laterTask = q.run("k", async () => {
    events.push("task");
  });
  const laterHold = q.acquire("k").then((release2) => {
    events.push("held-2");
    return release2;
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["held-1"], "nothing runs while the lock is held");

  release1();
  release1(); // idempotent — a double release must not unlock the NEXT holder early
  await laterTask;
  const release2 = await laterHold;
  assert.deepEqual(events, ["held-1", "task", "held-2"]);
  release2();
});

test("queue: acquire on different keys does not serialize", async () => {
  const q = new KeyedQueue();
  const releaseA = await q.acquire("a");
  const releaseB = await q.acquire("b"); // must resolve while "a" is still held
  releaseA();
  releaseB();
});
