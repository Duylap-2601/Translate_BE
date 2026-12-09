import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import {
  AbortMultipartUploadDto,
  CompleteMultipartUploadDto,
  MAX_UPLOAD_ID_LENGTH,
  PresignUploadPartDto,
} from './multipart-upload.dto.js';

describe('multipart-upload.dto', () => {
  it('accepts Cloudflare R2 uploadIds longer than 200 characters across presign, complete, and abort DTOs', async () => {
    const r2LikeUploadId = 'A'.repeat(280);

    const presign = plainToInstance(PresignUploadPartDto, {
      key: 'videos/u1/sample.mp4',
      uploadId: r2LikeUploadId,
      partNumber: 2,
    });
    const complete = plainToInstance(CompleteMultipartUploadDto, {
      key: 'videos/u1/sample.mp4',
      uploadId: r2LikeUploadId,
      parts: [{ partNumber: 1, etag: '"d41d8cd98f00b204e9800998ecf8427e"' }],
      targetLanguage: 'vi',
    });
    const abort = plainToInstance(AbortMultipartUploadDto, {
      key: 'videos/u1/sample.mp4',
      uploadId: r2LikeUploadId,
    });

    expect(await validate(presign)).toHaveLength(0);
    expect(await validate(complete)).toHaveLength(0);
    expect(await validate(abort)).toHaveLength(0);
  });

  it('rejects empty or oversized uploadIds', async () => {
    const empty = plainToInstance(PresignUploadPartDto, {
      key: 'videos/u1/sample.mp4',
      uploadId: '',
      partNumber: 1,
    });
    const tooLong = plainToInstance(AbortMultipartUploadDto, {
      key: 'videos/u1/sample.mp4',
      uploadId: 'B'.repeat(MAX_UPLOAD_ID_LENGTH + 1),
    });

    expect((await validate(empty)).length).toBeGreaterThan(0);
    expect((await validate(tooLong)).length).toBeGreaterThan(0);
  });
});
