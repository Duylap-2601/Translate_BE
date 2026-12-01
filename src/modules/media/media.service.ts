import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdir, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface MediaProbeResult {
  durationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
  format?: string;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  async probe(inputPath: string): Promise<MediaProbeResult> {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      inputPath,
    ]);

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{ codec_type?: string }>;
    };

    const streams = parsed.streams ?? [];
    const durationSeconds = Number(parsed.format?.duration ?? 0);

    return {
      durationMs: Number.isFinite(durationSeconds)
        ? Math.round(durationSeconds * 1000)
        : 0,
      hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
      hasVideo: streams.some((stream) => stream.codec_type === 'video'),
      format: parsed.format?.format_name,
    };
  }

  /**
   * Extract audio as 16 kHz mono MP3 (ideal for speech-to-text APIs).
   */
  async extractAudio(inputPath: string, outputPath: string): Promise<void> {
    await mkdir(dirname(outputPath), { recursive: true });

    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '64k',
      '-f',
      'mp3',
      outputPath,
    ]);

    this.logger.log(`Extracted audio to ${outputPath}`);
  }

  async removeFile(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}
