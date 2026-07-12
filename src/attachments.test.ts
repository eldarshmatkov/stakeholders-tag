import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentsDirFor, existingAttachmentsDir, fetchAttachments, pruneAttachments, safeExt } from "./attachments.ts";
import type { MmPost } from "./mattermost.ts";

function post(id: string, createAt: number, files: NonNullable<MmPost["metadata"]>["files"]): MmPost {
  return {
    id,
    create_at: createAt,
    user_id: "u1",
    channel_id: "c1",
    root_id: "",
    message: "msg",
    type: "",
    metadata: { files },
  };
}

function fakeClient(fixtures: Record<string, string>): { getFileBytes(id: string): Promise<Uint8Array> } {
  return {
    async getFileBytes(id: string): Promise<Uint8Array> {
      const data = fixtures[id];
      if (data === undefined) throw new Error(`no such file ${id}`);
      return new TextEncoder().encode(data);
    },
  };
}

test("safeExt: metadata extension wins, else the filename's; hostile names never contribute one", () => {
  assert.equal(safeExt("photo.PNG"), ".png");
  assert.equal(safeExt("whatever.bin", "png"), ".png"); // metadata wins
  assert.equal(safeExt("noext"), "");
  assert.equal(safeExt(".hidden"), ""); // dot-file, not an extension
  assert.equal(safeExt("evil.png/../../x"), ""); // slash in the "extension" -> rejected
  assert.equal(safeExt("a.superlongextension"), ""); // > 8 chars
  assert.equal(safeExt("archive.tar.gz"), ".gz");
});

test("attachmentsDirFor: thread key is sanitized into a single path component", () => {
  assert.equal(attachmentsDirFor("/data", "abc123"), join("/data", "attachments", "abc123"));
  assert.equal(attachmentsDirFor("/data", "../evil"), join("/data", "attachments", "___evil"));
});

test("fetchAttachments: downloads under daemon-derived names; hostile filenames cannot traverse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const result = await fetchAttachments({
      mm: fakeClient({ f1: "hello", f2: "world" }),
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, [{ id: "f1", name: "notes.txt", size: 5 }]), post("p2", 2, [{ id: "f2", name: "../../etc/passwd", size: 5 }])],
      maxBytes: 1024,
      maxFiles: 8,
    });
    assert.ok(result !== undefined);
    assert.equal(result.anyReadable, true);
    const n1 = result.notes.get("f1");
    const n2 = result.notes.get("f2");
    assert.equal(n1?.path, join(dir, "attachments", "root1", "f1.txt"));
    assert.equal(readFileSync(n1?.path ?? "", "utf8"), "hello");
    // The hostile name contributes nothing to the on-disk path (no extension survives).
    assert.equal(n2?.path, join(dir, "attachments", "root1", "f2"));
    assert.equal(readFileSync(n2?.path ?? "", "utf8"), "world");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: returns undefined when no post carries files (no dir created)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const result = await fetchAttachments({
      mm: fakeClient({}),
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, []), { ...post("p2", 2, []), metadata: undefined }],
      maxBytes: 1024,
      maxFiles: 8,
    });
    assert.equal(result, undefined);
    assert.equal(existsSync(join(dir, "attachments")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: size cap (metadata AND actual bytes) and count cap produce explicit notes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const result = await fetchAttachments({
      mm: fakeClient({ big2: "this is way more than ten bytes", ok1: "ok", ok2: "ok", ok3: "ok" }),
      dataDir: dir,
      threadKey: "root1",
      posts: [
        post("p1", 1, [{ id: "ok3", name: "old.txt" }]), // oldest — the count cap should hit THIS one
        post("p2", 2, [
          { id: "big1", name: "big-meta.bin", size: 999_999 }, // metadata size over cap: skipped pre-download
          { id: "big2", name: "big-actual.bin" }, // no metadata size; actual bytes over cap
          { id: "ok1", name: "a.txt" },
          { id: "ok2", name: "b.txt" },
        ]),
      ],
      maxBytes: 10,
      maxFiles: 2,
    });
    assert.ok(result !== undefined);
    assert.match(result.notes.get("big1")?.note ?? "", /exceeds the .* per-file cap/);
    assert.match(result.notes.get("big2")?.note ?? "", /exceeds the .* per-file cap/);
    assert.ok(result.notes.get("ok1")?.path !== undefined);
    assert.ok(result.notes.get("ok2")?.path !== undefined);
    // Newest posts are served first, so the OLDER post's file is the one over the count cap.
    assert.match(result.notes.get("ok3")?.note ?? "", /over the 2-files-per-turn cap/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: files already on disk are reused without a fetch and don't count against the cap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const threadDir = join(dir, "attachments", "root1");
    mkdirSync(threadDir, { recursive: true });
    writeFileSync(join(threadDir, "f1.txt"), "cached earlier");
    let fetches = 0;
    const result = await fetchAttachments({
      mm: {
        async getFileBytes(): Promise<Uint8Array> {
          fetches++;
          return new TextEncoder().encode("fresh");
        },
      },
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, [{ id: "f1", name: "notes.txt", extension: "txt" }, { id: "f2", name: "new.txt" }])],
      maxBytes: 1024,
      maxFiles: 1,
    });
    assert.ok(result !== undefined);
    assert.equal(fetches, 1, "only the new file is fetched");
    assert.equal(readFileSync(result.notes.get("f1")?.path ?? "", "utf8"), "cached earlier");
    assert.ok(result.notes.get("f2")?.path !== undefined, "cap spent on the genuinely new file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: a failed download is an explicit per-file note, not a failed turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const result = await fetchAttachments({
      mm: fakeClient({ ok1: "fine" }),
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, [{ id: "gone", name: "deleted.txt" }, { id: "ok1", name: "a.txt" }])],
      maxBytes: 1024,
      maxFiles: 8,
    });
    assert.ok(result !== undefined);
    assert.match(result.notes.get("gone")?.note ?? "", /download failed: no such file gone/);
    assert.ok(result.notes.get("ok1")?.path !== undefined);
    assert.equal(result.anyReadable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneAttachments: removes thread dirs idle past the TTL, keeps active ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const staleDir = join(dir, "attachments", "stale");
    const freshDir = join(dir, "attachments", "fresh");
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(freshDir, { recursive: true });
    const old = (Date.now() - 31 * 24 * 60 * 60 * 1_000) / 1_000;
    utimesSync(staleDir, old, old);
    pruneAttachments(dir);
    assert.equal(existsSync(staleDir), false);
    assert.equal(existsSync(freshDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachmentsDirFor: a RELATIVE dataDir (the shipped ./data default) still yields an absolute dir", () => {
  // Regression (adversarial review): the path is handed to the subprocess as a Read target and a
  // Read(//dir/**) rule — both resolve against the SUBPROCESS cwd, so it must be absolute here.
  const dir = attachmentsDirFor("./data", "root1");
  assert.ok(dir.startsWith("/"), `expected absolute, got ${dir}`);
  assert.equal(dir, join(process.cwd(), "data", "attachments", "root1"));
});

test("fetchAttachments: one shared budget bounds fresh downloads across MULTIPLE calls of the same turn (rebuild regression)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    // bot.ts can call fetchAttachments up to three times in one turn (initial build, resume-error
    // rebuild, read_channel follow-up). The old per-call counter reset each time, so files the
    // first call had honestly noted as over-cap were downloaded anyway by the second.
    const budget = { fresh: 0 };
    const posts = [post("p1", 1, [{ id: "f1", name: "a.txt" }, { id: "f2", name: "b.txt" }])];
    const common = { mm: fakeClient({ f1: "one", f2: "two" }), dataDir: dir, threadKey: "root1", posts, maxBytes: 1024, maxFiles: 1, budget };

    const first = await fetchAttachments(common);
    assert.ok(first !== undefined);
    assert.equal([...first.notes.values()].filter((n) => n.path !== undefined).length, 1);

    const second = await fetchAttachments(common);
    assert.ok(second !== undefined);
    // The on-disk file from call 1 is free; the capped one must STAY capped, not sneak in.
    const freshPaths = [...second.notes.values()].filter((n) => n.path !== undefined).length;
    assert.equal(freshPaths, 1, "no second download beyond the shared 1-file budget");
    assert.equal(budget.fresh, 1);
    assert.ok([...second.notes.values()].some((n) => /over the 1-files-per-turn cap/.test(n.note ?? "")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: the per-file cap is forwarded to the client so it can refuse before buffering", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    let seenMaxBytes: number | undefined;
    const result = await fetchAttachments({
      mm: {
        async getFileBytes(id: string, maxBytes?: number): Promise<Uint8Array> {
          seenMaxBytes = maxBytes;
          return new TextEncoder().encode("ok");
        },
      },
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, [{ id: "f1", name: "a.txt" }])],
      maxBytes: 10,
      maxFiles: 8,
    });
    assert.ok(result !== undefined);
    assert.equal(seenMaxBytes, 10, "cap handed to getFileBytes for the Content-Length pre-check");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: a failed write leaves no .tmp behind, and .tmp leftovers never count as attachments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const threadDir = join(dir, "attachments", "root1");
    mkdirSync(threadDir, { recursive: true });

    // A crash between writeFileSync and renameSync leaves only junk: the dir must NOT count as
    // holding attachments (that would re-grant Read over it and keep it alive forever).
    writeFileSync(join(threadDir, `orphan.${process.pid}.tmp`), "truncated junk");
    assert.equal(existingAttachmentsDir(dir, "root1"), undefined, ".tmp-only dir is not 'existing attachments'");

    // A LIVE write failure (read-only dir) must clean its own tmp and surface as a per-file note.
    chmodSync(threadDir, 0o555);
    try {
      const result = await fetchAttachments({
        mm: fakeClient({ f1: "data" }),
        dataDir: dir,
        threadKey: "root1",
        posts: [post("p1", 1, [{ id: "f1", name: "a.txt" }])],
        maxBytes: 1024,
        maxFiles: 8,
      });
      assert.ok(result !== undefined);
      assert.match(result.notes.get("f1")?.note ?? "", /download failed/);
    } finally {
      chmodSync(threadDir, 0o755);
    }
    const leftovers = readdirSync(threadDir).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, [`orphan.${process.pid}.tmp`], "only the pre-existing orphan remains — the failed write cleaned up after itself");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAttachments: bumps the dir's idle clock BEFORE downloading (prune-race regression)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    const threadDir = join(dir, "attachments", "root1");
    mkdirSync(threadDir, { recursive: true });
    const old = (Date.now() - 40 * 24 * 60 * 60 * 1_000) / 1_000;
    utimesSync(threadDir, old, old);

    // Every download fails -> anyReadable false, so the OLD code's end-of-loop bump never ran and
    // the daily prune could sweep the dir out from under a mid-download turn.
    await fetchAttachments({
      mm: fakeClient({}),
      dataDir: dir,
      threadKey: "root1",
      posts: [post("p1", 1, [{ id: "gone", name: "x.txt" }])],
      maxBytes: 1024,
      maxFiles: 8,
    });
    assert.ok(statSync(threadDir).mtimeMs > Date.now() - 60_000, "mkdir path stamps the idle clock up front");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("existingAttachmentsDir: undefined for missing/empty dirs; returns the dir and bumps its mtime when files exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "ctm-att-"));
  try {
    assert.equal(existingAttachmentsDir(dir, "root1"), undefined, "no dir yet");
    const threadDir = join(dir, "attachments", "root1");
    mkdirSync(threadDir, { recursive: true });
    assert.equal(existingAttachmentsDir(dir, "root1"), undefined, "empty dir counts as no attachments");
    writeFileSync(join(threadDir, "f1.txt"), "x");
    const old = (Date.now() - 40 * 24 * 60 * 60 * 1_000) / 1_000;
    utimesSync(threadDir, old, old);
    assert.equal(existingAttachmentsDir(dir, "root1"), threadDir);
    // The mtime bump is what keeps pruneAttachments from deleting an actively-granted thread.
    pruneAttachments(dir);
    assert.equal(existsSync(threadDir), true, "freshly-granted dir must survive the prune");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
