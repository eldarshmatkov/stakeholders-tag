import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
