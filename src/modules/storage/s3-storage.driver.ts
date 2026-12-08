import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type {
  MultipartUploadedPart,
  StorageService,
  StorageStreamResult,
  StoredFile,
  StoredObjectHead,
} from './storage.interface.js';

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

  async saveFile(key: string, localPath: string): Promise<StoredFile> {
    const info = await stat(localPath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: createReadStream(localPath),
        ContentLength: info.size,
      }),
    );
    return { key, size: info.size };
  }

  async read(key: string): Promise<Buffer> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    const bytes = await response.Body!.transformToByteArray();
    return Buffer.from(bytes);
  }

  async openStream(
    key: string,
    rangeHeader?: string,
  ): Promise<StorageStreamResult> {
    try {
      const response = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ...(rangeHeader ? { Range: rangeHeader } : {}),
        }),
      );
      const body = response.Body;
      if (!body) {
        throw new NotFoundException('Video file is empty or missing in S3');
      }

      const stream: NodeJS.ReadableStream =
        typeof (body as { pipe?: unknown }).pipe === 'function'
          ? (body as unknown as NodeJS.ReadableStream)
          : Readable.fromWeb(
              body.transformToWebStream() as unknown as NodeWebReadableStream,
            );

      return {
        stream,
        contentLength: response.ContentLength,
        contentRange: response.ContentRange,
        contentType: response.ContentType,
      };
    } catch (error) {
      const name = (error as { name?: string })?.name;
      const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      if (name === 'NoSuchKey' || status === 404) {
        throw new NotFoundException('Video file not found in S3 storage');
      }
      throw error;
    }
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
    const target = this.cachePath(key);
    await mkdir(dirname(target), { recursive: true });
    const { stream } = await this.openStream(key);
    await pipeline(stream, createWriteStream(target));
    return target;
  }

  async releaseLocalPath(key: string): Promise<void> {
    await rm(dirname(this.cachePath(key)), { recursive: true, force: true });
  }

  async createMultipartUpload(
    key: string,
    contentType?: string,
  ): Promise<{ uploadId: string }> {
    const response = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ...(contentType ? { ContentType: contentType } : {}),
      }),
    );

    if (!response.UploadId) {
      throw new Error(`S3 did not return an uploadId for ${key}`);
    }

    return { uploadId: response.UploadId };
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds = 3600,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: MultipartUploadedPart[],
  ): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: parts
            .slice()
            .sort((left, right) => left.partNumber - right.partNumber)
            .map((part) => ({
              ETag: part.etag,
              PartNumber: part.partNumber,
            })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === 'NoSuchUpload') {
        return;
      }
      throw error;
    }
  }

  async headObject(key: string): Promise<StoredObjectHead | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        size: response.ContentLength ?? 0,
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
      };
    } catch (error) {
      const name = (error as { name?: string })?.name;
      const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      if (name === 'NotFound' || name === 'NoSuchKey' || status === 404) {
        return null;
      }
      throw error;
    }
  }

  async presignGet(key: string, expiresInSeconds = 3600): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }
}
