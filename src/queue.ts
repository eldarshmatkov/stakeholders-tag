// Per-key task serialization (F2): tasks enqueued under the same key run
// strictly one after another; different keys run concurrently. Used by the bot
// to serialize all work per thread (key = rootId; intros use channelId), so a
// slow response can never overlap with the next one in the same thread.

export class KeyedQueue {
  /** Tail of each key's chain. Stored promises never reject. */
  private chains = new Map<string, Promise<void>>();

  /**
   * Enqueue `task` after everything already queued for `key`. Returns the
   * task's own completion (including its rejection); a rejected task never
   * poisons the chain — later tasks still run.
   */
  run(key: string, task: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const result = prev.then(task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(key, tail);
    // Cleanup: drop the map entry once this tail settles, unless a newer task
    // was appended in the meantime.
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key);
    });
    return result;
  }

  /** Number of keys with an unsettled chain (for tests/diagnostics). */
  get size(): number {
    return this.chains.size;
  }
}
