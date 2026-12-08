export const STORAGE_SERVICE = Symbol('STORAGE_SERVICE');

export interface StoredFile {
  key: string;
  /** Local absolute path (local driver only). */
  path?: string;
  size: number;
}

export interface StorageStreamResult {
  stream: NodeJS.ReadableStream;
  contentLength?: number;
  contentRange?: string;
  totalSize?: number;
  contentType?: string;
}

export interface MultipartUploadPartUrl {
  url: string;
  partNumber: number;
}

export interface MultipartUploadedPart {
  partNumber: number;
  etag: string;
}

export interface StoredObjectHead {
  size: number;
  contentType?: string;
}

export interface StorageService {
  /** Persist bytes under a logical key (e.g. "videos/<user>/x.mp4"). */
  save(key: string, data: Buffer): Promise<StoredFile>;
  /** Stream a local file directly into storage without buffering it in memory. */
  saveFile?(key: string, localPath: string): Promise<StoredFile>;
  /** Read bytes back by key. */
  read(key: string): Promise<Buffer>;
  /** Open a readable stream for media playback (supports HTTP byte Range). */
  openStream?(key: string, rangeHeader?: string): Promise<StorageStreamResult>;
  /** Remove a key; must not throw if it is already gone. */
  remove(key: string): Promise<void>;
  /**
   * Resolve a key to a local filesystem path when the driver stores files
   * locally (needed by ffmpeg). Remote drivers download to a temp path.
   */
  getLocalPath(key: string): Promise<string>;
  /**
   * Release a path previously obtained from getLocalPath. For the local driver
   * this is a no-op (the real file must stay); for remote drivers it removes
   * the downloaded temp copy. Call this in a finally block after processing.
   */
  releaseLocalPath(key: string): Promise<void>;

  // --- Optional S3-style capabilities (direct-to-bucket uploads) ---

  /**
   * Start a multipart upload for a key. Drivers that cannot upload directly
   * from a browser omit this and the API keeps the multipart `POST /videos`
   * fallback.
   */
  createMultipartUpload?(key: string, contentType?: string): Promise<{ uploadId: string }>;
  /** Presign a single `PUT` for one part of an in-progress multipart upload. */
  presignUploadPart?(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds?: number,
  ): Promise<string>;
  /** Finish a multipart upload from the ETags the browser collected. */
  completeMultipartUpload?(
    key: string,
    uploadId: string,
    parts: MultipartUploadedPart[],
  ): Promise<void>;
  /** Abort an in-progress multipart upload and discard its parts. */
  abortMultipartUpload?(key: string, uploadId: string): Promise<void>;
  /** Object metadata, or null when the key does not exist. */
  headObject?(key: string): Promise<StoredObjectHead | null>;
  /**
   * Short-lived URL an external process (ffmpeg/ffprobe) or the browser can
   * read without proxying bytes through the API.
   */
  presignGet?(key: string, expiresInSeconds?: number): Promise<string>;
}
