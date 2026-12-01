export const STORAGE_SERVICE = Symbol('STORAGE_SERVICE');

export interface StoredFile {
  key: string;
  /** Local absolute path (local driver only). */
  path?: string;
  size: number;
}

export interface StorageService {
  /** Persist bytes under a logical key (e.g. "videos/<user>/x.mp4"). */
  save(key: string, data: Buffer): Promise<StoredFile>;
  /** Read bytes back by key. */
  read(key: string): Promise<Buffer>;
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
}
