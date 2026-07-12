// Per-thread Claude CLI session registry: DATA_DIR/sessions.json, keyed by thread rootId.
//
// The registry is the daemon's HALF of session continuity — the other half is the CLI's own
// jsonl under ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl, which the daemon never touches.
// The Mattermost thread stays the source of truth: losing this file (or the CLI's jsonl — its
// cleanupPeriodDays GC deletes old sessions) costs one full-transcript rebuild, never data.
//
// Verified live against claude CLI 2.1.207 (see docs/DESIGN.md):
//   - `--session-id <uuid>` creates a session under our chosen id; reusing an id errors
//     ("Session ID ... is already in use"), so every create mints a fresh UUID.
//   - `--resume <id>` finds sessions ONLY under the same cwd slug — that's why `cwd` is stored
//     here and a cwd mismatch (workspace rebind) invalidates the record up front.

import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { atomicWriteJson, readJsonOr } from "./state.ts";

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
}

interface SessionsFile {
  threads: Record<string, SessionRecord>;
}

/** Matches the thread-state TTL (state.ts) — a thread idle this long has lost its session anyway
 * (the claude CLI's own cleanupPeriodDays defaults to 30 days too). */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

/** Fresh v4 UUID for `--session-id`; never reuse an old id (verified: reuse is a hard CLI error). */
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
    this.data = { threads: parsed.threads ?? {} };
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
