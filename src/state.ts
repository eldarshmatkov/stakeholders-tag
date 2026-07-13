// Durable JSON state under DATA_DIR/state.json:
//   per-thread  { joined, model?, lastActivity }   keyed by rootId
//   per-channel { defaultModel?, quiet, introPosted }
// Atomic-ish persistence: write temp file + rename. Loaded synchronously at
// startup. Thread entries idle for 30 days are pruned at load and daily (F14).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

export interface ThreadState {
  joined: boolean;
  model?: string;
  /** ms epoch of the last join/handled reply; feeds pruning and catch-up. */
  lastActivity?: number;
}

export interface ChannelState {
  defaultModel?: string;
  quiet: boolean;
  introPosted: boolean;
  /** True once the "not enabled in this channel" admin-policy notice has been posted (so repeats stay silent). */
  policyNotified?: boolean;
}

interface StateFile {
  threads: Record<string, ThreadState>;
  channels: Record<string, ChannelState>;
}

/**
 * The ONE idle-state TTL: thread state (here), session records (sessions.ts), and attachment dirs
 * (attachments.ts) all age out together — a thread idle this long has lost its session and its
 * files reference nothing. Three prunes, one clock; keep them coupled by importing this constant.
 */
export const IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

export function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/** Read + parse a JSON file; returns `fallback` when missing or corrupt. */
export function readJsonOr<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** 8-char hex id (crypto-random); shared by memory entries and routines. */
export function shortId(): string {
  return randomBytes(4).toString("hex");
}

export class StateStore {
  private file: string;
  private data: StateFile;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, "state.json");
    const parsed = readJsonOr<Partial<StateFile>>(this.file, {});
    this.data = {
      threads: parsed.threads ?? {},
      channels: parsed.channels ?? {},
    };
    this.pruneThreads();
    // Long-running daemons prune once a day; unref so tests/short runs exit.
    setInterval(() => this.pruneThreads(), 24 * 60 * 60 * 1_000).unref();
  }

  /** Drop thread entries idle for over 30 days (stamps legacy entries first). */
  pruneThreads(now = Date.now()): void {
    let changed = false;
    for (const [rootId, t] of Object.entries(this.data.threads)) {
      if (t.lastActivity === undefined) {
        t.lastActivity = now;
        changed = true;
      } else if (now - t.lastActivity > IDLE_TTL_MS) {
        delete this.data.threads[rootId];
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private persist(): void {
    atomicWriteJson(this.file, this.data);
  }

  getThread(rootId: string): ThreadState {
    return this.data.threads[rootId] ?? { joined: false };
  }

  /** Mark a thread joined and refresh its lastActivity (call on every handled reply too). */
  setThreadJoined(rootId: string): void {
    const t = this.getThread(rootId);
    this.data.threads[rootId] = { ...t, joined: true, lastActivity: Date.now() };
    this.persist();
  }

  setThreadModel(rootId: string, model: string): void {
    const t = this.getThread(rootId);
    this.data.threads[rootId] = { ...t, model };
    this.persist();
  }

  /** Root ids of joined threads, most recently active first, capped at `limit`. */
  recentJoinedThreads(limit: number): string[] {
    return Object.entries(this.data.threads)
      .filter(([, t]) => t.joined)
      .sort((a, b) => (b[1].lastActivity ?? 0) - (a[1].lastActivity ?? 0))
      .slice(0, limit)
      .map(([rootId]) => rootId);
  }

  getChannel(channelId: string): ChannelState {
    return this.data.channels[channelId] ?? { quiet: false, introPosted: false };
  }

  setChannelDefaultModel(channelId: string, model: string): void {
    this.data.channels[channelId] = { ...this.getChannel(channelId), defaultModel: model };
    this.persist();
  }

  setChannelQuiet(channelId: string, quiet: boolean): void {
    this.data.channels[channelId] = { ...this.getChannel(channelId), quiet };
    this.persist();
  }

  setChannelIntroPosted(channelId: string): void {
    this.data.channels[channelId] = { ...this.getChannel(channelId), introPosted: true };
    this.persist();
  }

  setChannelPolicyNotified(channelId: string): void {
    this.data.channels[channelId] = { ...this.getChannel(channelId), policyNotified: true };
    this.persist();
  }
}
