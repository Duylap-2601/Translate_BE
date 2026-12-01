import { describe, expect, it } from 'vitest';
import { ChunkLimiter } from './chunk-limiter.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('ChunkLimiter', () => {
  it('runs up to the concurrency limit in parallel', async () => {
    const limiter = new ChunkLimiter(2, 10);
    let running = 0;
    let peak = 0;

    const task = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await sleep(20);
      running -= 1;
    };

    await Promise.all(Array.from({ length: 6 }, () => limiter.run(task)));

    expect(peak).toBe(2);
  });

  it('drops work when the backlog is full', async () => {
    // 1 concurrent, 1 queued -> third call is dropped.
    const limiter = new ChunkLimiter(1, 1);
    let ran = 0;
    const task = async () => {
      await sleep(30);
      ran += 1;
    };

    const results = await Promise.all([
      limiter.run(task), // runs
      limiter.run(task), // queued
      limiter.run(task), // dropped
    ]);

    expect(results).toEqual([true, true, false]);
    expect(ran).toBe(2);
  });

  it('is idle once everything finishes', async () => {
    const limiter = new ChunkLimiter(2, 4);
    await Promise.all(
      Array.from({ length: 4 }, () =>
        limiter.run(async () => {
          await sleep(5);
        }),
      ),
    );
    expect(limiter.isIdle).toBe(true);
  });
});
