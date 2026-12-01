import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StorageService, StoredFile } from './storage.interface.js';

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

  async read(key: string): Promise<Buffer> {
    return readFile(this.resolvePath(key));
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
