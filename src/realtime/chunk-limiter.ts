/**
 * Bounded concurrency limiter used to process meeting audio chunks.
 *
 * It caps how many chunks run at once (so we don't hammer the AI provider) and
 * caps the backlog (so a slow provider can't grow memory without bound). When
 * the backlog is full, `run()` reports that the chunk was dropped instead of
 * queueing it forever.
 */
export class ChunkLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
  ) {}

  get isIdle(): boolean {
    return this.active === 0 && this.queue.length === 0;
  }

  /**
   * Run `task` when a slot is free. Returns `false` (and does not run the task)
   * when both the concurrency limit and the queue are full.
   */
  async run(task: () => Promise<void>): Promise<boolean> {
    if (this.active >= this.maxConcurrent && this.queue.length >= this.maxQueued) {
      return false;
    }

    await this.acquire();
    try {
      await task();
      return true;
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  private release(): void {
    this.active -= 1;
    this.queue.shift()?.();
  }
}
