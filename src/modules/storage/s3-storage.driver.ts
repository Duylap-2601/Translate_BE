import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StorageService, StoredFile } from './storage.interface.js';

/**
 * Stores files in any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO,
 * Backblaze B2). Remote objects are downloaded to a temp path on demand so
 * ffmpeg can still operate on them, then released after processing.
 */
@Injectable()
export class S3StorageDriver implements StorageService {
  private readonly logger = new Logger(S3StorageDriver.name);
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly cacheDir: string;

  constructor(config: ConfigService) {
    this.bucket = config.get<string>('s3.bucket')!;
    const uploadDir = config.get<string>('storage.uploadDir') ?? './uploads';
    this.cacheDir = join(process.cwd(), uploadDir, 'cache');
    this.client = new S3Client({
      region: config.get<string>('s3.region') ?? 'us-east-1',
      endpoint: config.get<string>('s3.endpoint'),
      forcePathStyle: config.get<boolean>('s3.forcePathStyle') ?? false,
      credentials: {
        accessKeyId: config.get<string>('s3.accessKey') ?? '',
        secretAccessKey: config.get<string>('s3.secretKey') ?? '',
      },
    });
  }

  /** Deterministic temp path per key so releaseLocalPath can find it again. */
  private cachePath(key: string): string {
    const hashed = createHash('sha1').update(key).digest('hex');
    return join(this.cacheDir, hashed, 'object');
  }

  async save(key: string, data: Buffer): Promise<StoredFile> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
      }),
    );
    return { key, size: data.length };
  }

  async read(key: string): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const bytes = await response.Body!.transformToByteArray();
    return Buffer.from(bytes);
  }

  async remove(key: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (error) {
      this.logger.warn(`Failed to delete s3 key ${key}: ${String(error)}`);
    }
  }

  async getLocalPath(key: string): Promise<string> {
    const buffer = await this.read(key);
    const target = this.cachePath(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, buffer);
    return target;
  }

  async releaseLocalPath(key: string): Promise<void> {
    await rm(dirname(this.cachePath(key)), { recursive: true, force: true });
  }
}
