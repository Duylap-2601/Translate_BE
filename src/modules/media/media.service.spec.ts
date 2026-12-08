import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { MediaService } from './media.service.js';

describe('MediaService.splitAudio', () => {
  it('returns the original file when it fits under the STT threshold', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'linguaflow-media-'));
    const audioPath = join(directory, 'audio.mp3');
    await writeFile(audioPath, Buffer.alloc(1024));

    try {
      const parts = await new MediaService().splitAudio(audioPath, {
        maxBytes: 2048,
      });

      expect(parts).toEqual([{ path: audioPath, offsetMs: 0, split: false }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
