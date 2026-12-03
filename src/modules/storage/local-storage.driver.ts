import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createReadStream } from 'node:fs';
import { readFile, copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  StorageService,
  StorageStreamResult,
  StoredFile,
} from './storage.interface.js';

function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): { start: number; end: number } | null {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
    return null;
  }
  const [rawStart, rawEnd] = rangeHeader.slice(6).split(',')[0]!.split('-');
  if (!rawStart && !rawEnd) return null;

  if (!rawStart && rawEnd) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const start = Math.max(0, totalSize - suffix);
    return { start, end: totalSize - 1 };
  }

  const start = Number.parseInt(rawStart ?? '', 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null;

  const parsedEnd = rawEnd ? Number.parseInt(rawEnd, 10) : totalSize - 1;
  const end = Number.isFinite(parsedEnd)
    ? Math.min(parsedEnd, totalSize - 1)
    : totalSize - 1;
  return start <= end ? { start, end } : null;
}

/** Stores files on the local filesystem (dev / single-VM deployment). */
@Injectable()
export class LocalStorageDriver implements StorageService {
  private readonly logger = new Logger(LocalStorageDriver.name);
  private readonly uploadDir: string;

  constructor(config: ConfigService) {
    this.uploadDir = config.get<string>('storage.uploadDir') ?? './uploads';
  }

  resolvePath(key: string): string {
    return join(process.cwd(), this.uploadDir, key);
  }

  async save(key: string, data: Buffer): Promise<StoredFile> {
    const target = this.resolvePath(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    return { key, path: target, size: data.length };
  }

  async saveFile(key: string, localPath: string): Promise<StoredFile> {
    const target = this.resolvePath(key);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(localPath, target);
    const info = await stat(target);
    return { key, path: target, size: info.size };
  }

  async read(key: string): Promise<Buffer> {
    return readFile(this.resolvePath(key));
  }

  async openStream(
    key: string,
    rangeHeader?: string,
  ): Promise<StorageStreamResult> {
    const filePath = this.resolvePath(key);
    let info;
    try {
      info = await stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new NotFoundException('Video file not found in storage');
      }
      throw error;
    }

    const totalSize = info.size;
    const range = parseByteRange(rangeHeader, totalSize);
    if (range) {
      return {
        stream: createReadStream(filePath, { start: range.start, end: range.end }),
        contentLength: range.end - range.start + 1,
        contentRange: `bytes ${range.start}-${range.end}/${totalSize}`,
        totalSize,
      };
    }

    return {
      stream: createReadStream(filePath),
      contentLength: totalSize,
      totalSize,
    };
  }

  async remove(key: string): Promise<void> {
    try {
      await rm(this.resolvePath(key), { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT: already gone. EBUSY/EPERM: another process (e.g. ffmpeg in a
      // worker) still has the file open; deletion is best-effort so we log and
      // move on rather than failing the request.
      if (code === 'ENOENT') {
        return;
      }
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        this.logger.warn(
          `Could not delete ${key} (${code}); it may still be in use.`,
        );
        return;
      }
      throw error;
    }
  }

  async getLocalPath(key: string): Promise<string> {
    return this.resolvePath(key);
  }

  async releaseLocalPath(): Promise<void> {
    // The real file lives on the volume for this driver; never delete it.
  }
}
