export interface LockHandle {
  /** Extends the lock; false when it was lost (expired or taken). */
  renew(ttlMs: number): Promise<boolean>;
  release(): Promise<void>;
}

export interface LockPort {
  /** Null when someone else holds the lock. */
  acquire(key: string, ttlMs: number): Promise<LockHandle | null>;
}
