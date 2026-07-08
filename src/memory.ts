// Per-channel memory store: DATA_DIR/memory/<channelId>.json
// Entries: [{ id (short), text, createdAt }]. A curated note, not a transcript;
// nothing is attributed to individuals (enforced by prompt guidance).

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, readJsonOr, shortId } from "./state.ts";

export interface MemoryEntry {
  id: string;
  text: string;
  createdAt: string;
}

function safeName(channelId: string): string {
  return channelId.replace(/[^A-Za-z0-9_-]/g, "_");
}

export class MemoryStore {
  private dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "memory");
    mkdirSync(this.dir, { recursive: true });
  }

  private fileFor(channelId: string): string {
    return join(this.dir, `${safeName(channelId)}.json`);
  }

  list(channelId: string): MemoryEntry[] {
    const parsed = readJsonOr<unknown>(this.fileFor(channelId), []);
    return Array.isArray(parsed) ? (parsed as MemoryEntry[]) : [];
  }

  add(channelId: string, text: string): MemoryEntry {
    const entries = this.list(channelId);
    let id = shortId();
    while (entries.some((e) => e.id === id)) id = shortId();
    const entry: MemoryEntry = { id, text, createdAt: new Date().toISOString() };
    entries.push(entry);
    atomicWriteJson(this.fileFor(channelId), entries);
    return entry;
  }

  /** Remove an entry by id. Returns true if something was removed. */
  remove(channelId: string, id: string): boolean {
    const entries = this.list(channelId);
    const next = entries.filter((e) => e.id !== id);
    if (next.length === entries.length) return false;
    atomicWriteJson(this.fileFor(channelId), next);
    return true;
  }
}
