// Per-thread backend CLI session registry: DATA_DIR/sessions.json, keyed by thread rootId.
//
// The registry is the daemon's HALF of session continuity — the other half is the CLI's own
// storage (claude: jsonl under ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl; opencode: its
// SQLite store), which the daemon never touches. The Mattermost thread stays the source of
// truth: losing this file (or the CLI's own copy — claude's cleanupPeriodDays GC deletes old
// sessions) costs one full-transcript rebuild, never data. `sessionId` is an opaque string:
// a daemon-minted UUID on claude, a CLI-minted `ses_…` id on opencode (reported back via
// BackendResult.sessionId).
//
// Verified live against claude CLI 2.1.207 (see docs/DESIGN.md):
//   - `--session-id <uuid>` creates a session under our chosen id; reusing an id errors
//     ("Session ID ... is already in use"), so every create mints a fresh UUID.
//   - `--resume <id>` finds sessions ONLY under the same cwd slug — that's why `cwd` is stored
//     here and a cwd mismatch (workspace rebind) invalidates the record up front. (opencode's
//     `--session` is cwd-scoped too — a foreign-cwd resume HANGS; see backend/opencode.ts.)

import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicWriteJson, readJsonOr, IDLE_TTL_MS } from "./state.ts";

export interface SessionWatermark {
  /** create_at (ms epoch) of the newest post already sent into the session. */
  lastSentCreateAt: number;
  /** Post ids AT that exact timestamp — ms ties happen; without this a same-ms post would be dropped. */
  lastSentIds: string[];
}

export interface SessionRecord extends SessionWatermark {
  sessionId: string;
  /** cwd the session was created under; `--resume` is cwd-scoped, so a mismatch means "start over". */
  cwd: string;
  /** ms epoch of the last successful use; feeds the 30-day prune. */
  updatedAt: number;
  /**
   * Bot-authored post ids the next DELTA turn must force-include despite the "no bot posts in
   * deltas" rule: a read_channel turn's REAL answer is delivered by a deliberately stateless
   * follow-up call, so the session's own assistant turn is only the pre-fetch "checking…" reply —
   * replaying the delivered post reconciles the session with what the thread actually saw.
   * Cleared when the turn that consumed it persists its watermark.
   */
  pendingReplay?: string[];
}

interface SessionsFile {
  threads: Record<string, SessionRecord>;
}

/** The shared idle TTL (state.ts) — a thread idle this long has lost its session anyway
 * (the claude CLI's own cleanupPeriodDays defaults to 30 days too). */
const SESSION_TTL_MS = IDLE_TTL_MS;

/**
 * Shape-check one loaded record: sessions.json is external input (older builds, partial writes,
 * hand edits), and a record with, say, a missing lastSentIds would otherwise throw a TypeError
 * inside the delta build EVERY turn — before the backend call, so the SessionResumeError recovery
 * can never fire and the record is never cleared. Malformed records are dropped at load; the
 * thread just rebuilds its session from the transcript (the source of truth). Exported for tests.
 */
export function isValidSessionRecord(value: unknown): value is SessionRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.sessionId === "string" &&
    r.sessionId !== "" &&
    typeof r.cwd === "string" &&
    r.cwd !== "" &&
    typeof r.updatedAt === "number" &&
    Number.isFinite(r.updatedAt) &&
    typeof r.lastSentCreateAt === "number" &&
    Number.isFinite(r.lastSentCreateAt) &&
    Array.isArray(r.lastSentIds) &&
    r.lastSentIds.every((id) => typeof id === "string") &&
    (r.pendingReplay === undefined ||
      (Array.isArray(r.pendingReplay) && r.pendingReplay.every((id) => typeof id === "string")))
  );
}

/** Fresh v4 UUID for claude's `--session-id`; never reuse an old id (verified: reuse is a hard
 * CLI error). On opencode this minted id is unused — the CLI mints its own and bot.ts persists
 * the id reported in BackendResult.sessionId instead. */
export function newSessionId(): string {
  return randomUUID();
}

export class SessionStore {
  private file: string;
  private data: SessionsFile;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "sessions.json");
    const parsed = readJsonOr<Partial<SessionsFile>>(this.file, {});
    // Per-record validation: a malformed record (older build, partial write) is dropped here,
    // never allowed to throw mid-turn where nothing would ever clear it.
    this.data = { threads: {} };
    for (const [rootId, rec] of Object.entries(parsed.threads ?? {})) {
      if (isValidSessionRecord(rec)) this.data.threads[rootId] = rec;
    }
    this.prune();
    setInterval(() => this.prune(), 24 * 60 * 60 * 1_000).unref();
  }

  /** Drop records idle for over 30 days (their jsonl is likely GC'd by the CLI by then anyway). */
  prune(now = Date.now()): void {
    let changed = false;
    for (const [rootId, rec] of Object.entries(this.data.threads)) {
      if (now - rec.updatedAt > SESSION_TTL_MS) {
        delete this.data.threads[rootId];
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private persist(): void {
    atomicWriteJson(this.file, this.data);
  }

  get(rootId: string): SessionRecord | undefined {
    return this.data.threads[rootId];
  }

  set(rootId: string, record: SessionRecord): void {
    this.data.threads[rootId] = record;
    this.persist();
  }

  /** Forget a thread's session (resume failed / cwd changed); the next turn rebuilds fresh. */
  delete(rootId: string): void {
    if (this.data.threads[rootId] === undefined) return;
    delete this.data.threads[rootId];
    this.persist();
  }

  /**
   * Queue bot-authored post ids for force-inclusion in the thread's next delta (see
   * SessionRecord.pendingReplay). No-op when the thread has no session — a full rebuild
   * carries the whole thread including bot posts, so nothing needs replaying there.
   */
  markReplay(rootId: string, postIds: string[]): void {
    const record = this.data.threads[rootId];
    if (record === undefined || postIds.length === 0) return;
    // Clone, never mutate in place: callers hold references to records they read earlier (bot.ts
    // passes one through a whole turn), and an in-place write would leak pendingReplay into any
    // later spread of that stale reference.
    this.data.threads[rootId] = {
      ...record,
      pendingReplay: [...new Set([...(record.pendingReplay ?? []), ...postIds])],
    };
    this.persist();
  }
}

/**
 * The delta filter: posts NOT yet sent into the session — strictly newer than the watermark,
 * plus same-ms posts whose id isn't recorded. Pure; bot.ts applies it after its usual
 * system/foreign-bot/placeholder filtering.
 */
export function postsAfterWatermark<T extends { id: string; create_at: number }>(
  posts: T[],
  watermark: SessionWatermark,
): T[] {
  return posts.filter(
    (p) =>
      p.create_at > watermark.lastSentCreateAt ||
      (p.create_at === watermark.lastSentCreateAt && !watermark.lastSentIds.includes(p.id)),
  );
}

/** Watermark over the posts actually included in a prompt (max create_at + the ids tied at it). */
export function watermarkOf<T extends { id: string; create_at: number }>(posts: T[]): SessionWatermark | undefined {
  if (posts.length === 0) return undefined;
  const max = Math.max(...posts.map((p) => p.create_at));
  return { lastSentCreateAt: max, lastSentIds: posts.filter((p) => p.create_at === max).map((p) => p.id) };
}

/**
 * Combine a resumed session's stored watermark with the turn's own: the LATER one wins, and a tie
 * unions the ids. A resumed turn may legitimately send an OLD post (the force-included trigger of
 * a queued-behind turn whose delta was empty) — overwriting with that turn's watermark would move
 * the high-water mark BACKWARD and make the next turn re-send everything in between (found by the
 * adversarial review; pinned by tests). Never used on session creation, where the session content
 * is exactly this turn's transcript.
 */
export function mergeWatermarks(a: SessionWatermark, b: SessionWatermark): SessionWatermark {
  if (a.lastSentCreateAt > b.lastSentCreateAt) return a;
  if (b.lastSentCreateAt > a.lastSentCreateAt) return b;
  return { lastSentCreateAt: a.lastSentCreateAt, lastSentIds: [...new Set([...a.lastSentIds, ...b.lastSentIds])] };
}
