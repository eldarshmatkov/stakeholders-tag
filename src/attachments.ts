// Mattermost post attachments → local files the model can read.
//
// The daemon downloads attachments of prompt-visible posts into a PER-THREAD directory
// (DATA_DIR/attachments/<threadKey>/) and hands the directory to the backend; each backend
// delivers its content differently — claude grants Read scoped to exactly that dir
// (backend/claude.ts), opencode attaches the dir's files to the message via `-f`
// (backend/opencode.ts, which shares this module's isWriteLeftover rule). The model never fetches
// anything itself; file content enters its context the same way message text does — as
// semi-trusted data. Files persist for the thread's lifetime so a resumed session can re-see an
// older attachment; pruneAttachments GCs idle thread dirs on the same 30-day TTL as sessions.
//
// On-disk names are DAEMON-derived (<fileId><sanitized ext>), never the user-supplied filename —
// a name like "../../etc/passwd" or "a/b.png" must not influence the path. The original name is
// shown to the model only as a transcript label.

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MmPost } from "./mattermost.ts";
import { IDLE_TTL_MS } from "./state.ts";

/** The shared 30-day idle TTL (state.ts) — an idle thread's files go with its session. */
export const ATTACHMENTS_TTL_MS = IDLE_TTL_MS;

/** The one MattermostClient method this module needs (narrow for tests, like OpsMattermostClient).
 * `maxBytes` lets the client reject an over-cap body BEFORE buffering it (Content-Length check). */
export interface AttachmentsClient {
  getFileBytes(fileId: string, maxBytes?: number): Promise<Uint8Array>;
}

/** Per-file outcome, keyed by Mattermost file id and rendered into the transcript by prompt.ts:
 * `path` when the file is on disk for the model to Read, otherwise `note` saying why not. */
export type AttachmentNote = { path: string; note?: undefined } | { path?: undefined; note: string };

export interface AttachmentsResult {
  /** Absolute per-thread directory the backend delivers from (claude: scoped Read grant; opencode: -f). */
  dir: string;
  /** file id -> outcome for every attachment on the given posts. */
  notes: Map<string, AttachmentNote>;
  /** True when at least one file is on disk (only then is the attachment delivery worth doing). */
  anyReadable: boolean;
}

function safeName(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]/g, "_");
}

/**
 * The per-thread attachments directory, ALWAYS absolute (`resolve` against the daemon cwd):
 * DATA_DIR defaults to the relative "./data", but this path is handed to the model as a Read
 * target and to the backend's `Read(//dir/**)` rule — both resolve against the SUBPROCESS cwd
 * (DATA_DIR/claude-cwd or a workspace root), so a relative path here would silently deny every
 * read. Caught by the adversarial review; pinned by a test.
 */
export function attachmentsDirFor(dataDir: string, threadKey: string): string {
  return resolve(join(dataDir, "attachments", safeName(threadKey)));
}

/**
 * True for a crashed-write leftover — the temp shape is `<path>.<pid>.tmp` (see the download
 * below), so only a `.<digits>.tmp` SUFFIX is junk. A user file legitimately named `report.tmp`
 * (stored as `<fileId>.tmp`) is NOT a leftover and must be kept. Shared with backend/opencode.ts's
 * `-f` enumeration so the two never diverge (a bare `.tmp` test dropped real uploads).
 */
export function isWriteLeftover(name: string): boolean {
  return /\.\d+\.tmp$/.test(name);
}

/**
 * The thread's attachments dir when it already holds files from earlier turns, else undefined.
 * Used by delta (resumed-session) turns whose new posts carry no files: the session transcript
 * still references the earlier paths, so the Read grant must persist. Touches the dir's mtime —
 * that mtime is pruneAttachments' idle clock, and an actively-granted thread must never age out
 * while its session can still reference the files.
 */
export function existingAttachmentsDir(dataDir: string, threadKey: string): string | undefined {
  const dir = attachmentsDirFor(dataDir, threadKey);
  try {
    // Ignore crashed-write leftovers (a write that died between writeFileSync and renameSync): they
    // are not attachments, and counting them would re-grant access over a dir holding only junk —
    // and keep bumping its mtime so the prune could never collect it.
    if (readdirSync(dir).filter((name) => !isWriteLeftover(name)).length === 0) return undefined;
    const now = new Date();
    utimesSync(dir, now, now);
    return dir;
  } catch {
    return undefined; // no dir -> no earlier attachments
  }
}

/** ".png"-style extension from the (untrusted) filename or metadata: lowercased, [a-z0-9] only,
 * max 8 chars, "" when there's nothing usable. Never contains a path separator by construction. */
export function safeExt(name: string, metadataExt?: string): string {
  const fromMeta = (metadataExt ?? "").trim().toLowerCase();
  if (/^[a-z0-9]{1,8}$/.test(fromMeta)) return `.${fromMeta}`;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = name.slice(dot + 1).trim().toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? `.${ext}` : "";
}

function fmtMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Ensure the attachments of `posts` exist under the thread's directory, newest posts first.
 * Returns undefined when the posts carry no attachments at all (no dir is created, no Read grant).
 *
 * Caps (explicit, never silent — a capped/failed file gets a transcript note naming the reason):
 *   - maxBytes per file, checked against metadata size BEFORE downloading, against Content-Length
 *     before buffering (getFileBytes), and against the actual byte count after (metadata is
 *     server-authored but cheap to distrust).
 *   - maxFiles FRESH downloads per `budget` — callers share ONE budget object across every call
 *     of the same turn (bot.ts can build up to three times per turn: initial, resume-error
 *     rebuild, read_channel follow-up), so the cap bounds the TURN, not each call. Files already
 *     on disk from earlier turns are free and always listed, so a resumed session can keep
 *     referencing them. Omitting `budget` gives the call its own (single-call turn).
 */
export async function fetchAttachments(args: {
  mm: AttachmentsClient;
  dataDir: string;
  threadKey: string;
  posts: MmPost[];
  maxBytes: number;
  maxFiles: number;
  budget?: { fresh: number };
}): Promise<AttachmentsResult | undefined> {
  const withFiles = args.posts.filter((p) => (p.metadata?.files?.length ?? 0) > 0);
  if (withFiles.length === 0) return undefined;

  const dir = attachmentsDirFor(args.dataDir, args.threadKey);
  mkdirSync(dir, { recursive: true });
  // Stamp the idle clock BEFORE the awaited downloads below: mkdirSync on an existing dir does
  // not touch its mtime, so the daily prune sweep could otherwise race this very fetch and
  // remove the dir mid-download on a thread that just came back after ~30 idle days.
  const start = new Date();
  utimesSync(dir, start, start);

  const notes = new Map<string, AttachmentNote>();
  const budget = args.budget ?? { fresh: 0 };
  // Newest posts first: when the count cap bites, it's the OLDER files that drop out.
  const newestFirst = [...withFiles].sort((a, b) => b.create_at - a.create_at || b.id.localeCompare(a.id));
  for (const post of newestFirst) {
    for (const f of post.metadata?.files ?? []) {
      if (notes.has(f.id)) continue; // same file attached twice
      const path = join(dir, `${safeName(f.id)}${safeExt(f.name, f.extension)}`);
      if (existsSync(path)) {
        notes.set(f.id, { path });
        continue;
      }
      if (typeof f.size === "number" && f.size > args.maxBytes) {
        notes.set(f.id, { note: `not fetched: ${fmtMb(f.size)} exceeds the ${fmtMb(args.maxBytes)} per-file cap` });
        continue;
      }
      if (budget.fresh >= args.maxFiles) {
        notes.set(f.id, { note: `not fetched: over the ${args.maxFiles}-files-per-turn cap` });
        continue;
      }
      try {
        const bytes = await args.mm.getFileBytes(f.id, args.maxBytes);
        if (bytes.byteLength > args.maxBytes) {
          notes.set(f.id, { note: `not fetched: ${fmtMb(bytes.byteLength)} exceeds the ${fmtMb(args.maxBytes)} per-file cap` });
          continue;
        }
        // tmp + rename so a crash mid-write can't leave a truncated file that later turns reuse;
        // a FAILED write must remove its tmp too, or the junk entry keeps the dir looking like it
        // holds real attachments (see existingAttachmentsDir) and lives inside the Read grant.
        const tmp = `${path}.${process.pid}.tmp`;
        try {
          writeFileSync(tmp, bytes);
          renameSync(tmp, path);
        } catch (writeErr) {
          rmSync(tmp, { force: true });
          throw writeErr;
        }
        budget.fresh++;
        notes.set(f.id, { path });
      } catch (err) {
        notes.set(f.id, { note: `download failed: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
  }

  const anyReadable = [...notes.values()].some((n) => n.path !== undefined);
  if (anyReadable) {
    // Keep the prune clock honest: reused files write nothing, but this thread is actively
    // referencing its attachments — bump the dir mtime so pruneAttachments never ages it out
    // from under a live session.
    const now = new Date();
    utimesSync(dir, now, now);
  }
  return { dir, notes, anyReadable };
}

/** Remove per-thread attachment dirs idle (dir mtime — bumped by every new download) past the TTL. */
export function pruneAttachments(dataDir: string, now = Date.now()): void {
  const root = join(dataDir, "attachments");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) {
    const dir = join(root, entry);
    try {
      if (statSync(dir).isDirectory() && now - statSync(dir).mtimeMs > ATTACHMENTS_TTL_MS) {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      /* raced with a concurrent write — next sweep gets it */
    }
  }
}
