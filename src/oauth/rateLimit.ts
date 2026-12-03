export interface RateLimiterOptions {
  maxAttempts: number;
  windowMs: number;
  maxEntries?: number;
  now?: () => number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface RateLimitFailureResult {
  lockedOut: boolean;
  remaining: number;
}

export interface BoundedSourceMapOptions {
  maxPerSource: number;
  maxTotal: number;
  now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 1024;

export class AuthRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly failuresByKey = new Map<string, number[]>();

  constructor(options: RateLimiterOptions) {
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts <= 0) {
      throw new Error("maxAttempts must be a positive integer.");
    }
    if (!Number.isInteger(options.windowMs) || options.windowMs <= 0) {
      throw new Error("windowMs must be a positive integer.");
    }
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error("maxEntries must be a positive integer.");
    }

    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowMs;
    this.maxEntries = maxEntries;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.failuresByKey.size;
  }

  private pruneKey(key: string, currentMs: number): number[] {
    const existing = this.failuresByKey.get(key);
    if (!existing) {
      return [];
    }
    const cutoff = currentMs - this.windowMs;
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      this.failuresByKey.delete(key);
      return [];
    }
    if (recent.length !== existing.length) {
      this.failuresByKey.set(key, recent);
    }
    return recent;
  }

  check(key: string): RateLimitCheckResult {
    const currentMs = this.now();
    const recent = this.pruneKey(key, currentMs);
    if (recent.length >= this.maxAttempts) {
      const oldestInWindow = recent[0] ?? currentMs;
      const retryAfterMs = Math.max(0, oldestInWindow + this.windowMs - currentMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }
    return {
      allowed: true,
      remaining: this.maxAttempts - recent.length,
      retryAfterSeconds: 0,
    };
  }

  recordFailure(key: string): RateLimitFailureResult {
    const currentMs = this.now();
    const recent = this.pruneKey(key, currentMs);

    if (!this.failuresByKey.has(key) && this.failuresByKey.size >= this.maxEntries) {
      this.sweep();
      while (this.failuresByKey.size >= this.maxEntries) {
        const oldestKey = this.failuresByKey.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.failuresByKey.delete(oldestKey);
      }
    }

    recent.push(currentMs);
    if (recent.length > this.maxAttempts) {
      recent.splice(0, recent.length - this.maxAttempts);
    }
    // Re-insert to keep Map iteration ordered by most recently active key.
    this.failuresByKey.delete(key);
    this.failuresByKey.set(key, recent);

    return {
      lockedOut: recent.length >= this.maxAttempts,
      remaining: Math.max(0, this.maxAttempts - recent.length),
    };
  }

  reset(key: string): void {
    this.failuresByKey.delete(key);
  }

  sweep(): void {
    const currentMs = this.now();
    for (const key of Array.from(this.failuresByKey.keys())) {
      this.pruneKey(key, currentMs);
    }
  }
}

interface BoundedEntry<T> {
  sourceKey: string;
  value: T;
  expiresAtMs: number;
}

export class BoundedSourceMap<T> {
  private readonly maxPerSource: number;
  private readonly maxTotal: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, BoundedEntry<T>>();
  private readonly keysBySource = new Map<string, Set<string>>();

  constructor(options: BoundedSourceMapOptions) {
    if (!Number.isInteger(options.maxPerSource) || options.maxPerSource <= 0) {
      throw new Error("maxPerSource must be a positive integer.");
    }
    if (!Number.isInteger(options.maxTotal) || options.maxTotal <= 0) {
      throw new Error("maxTotal must be a positive integer.");
    }
    this.maxPerSource = options.maxPerSource;
    this.maxTotal = options.maxTotal;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs <= this.now()) {
      this.delete(key);
      return undefined;
    }
    return entry.value;
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) {
      return false;
    }
    this.entries.delete(key);
    const sourceKeys = this.keysBySource.get(entry.sourceKey);
    if (sourceKeys) {
      sourceKeys.delete(key);
      if (sourceKeys.size === 0) {
        this.keysBySource.delete(entry.sourceKey);
      }
    }
    return true;
  }

  set(key: string, sourceKey: string, value: T, expiresAtMs: number): boolean {
    const currentMs = this.now();
    if (this.entries.has(key)) {
      this.delete(key);
    }

    // Prune expired entries for this source before enforcing its per-source cap.
    const existingSourceKeys = this.keysBySource.get(sourceKey);
    if (existingSourceKeys) {
      for (const existingKey of Array.from(existingSourceKeys)) {
        const entry = this.entries.get(existingKey);
        if (!entry || entry.expiresAtMs <= currentMs) {
          this.delete(existingKey);
        }
      }
    }

    const activeSourceKeys = this.keysBySource.get(sourceKey);
    if (activeSourceKeys && activeSourceKeys.size >= this.maxPerSource) {
      // Evict only this source's oldest entry so one source cannot displace another.
      while (activeSourceKeys.size >= this.maxPerSource) {
        const oldestKey = activeSourceKeys.values().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.delete(oldestKey);
      }
    }

    if (this.entries.size >= this.maxTotal) {
      this.sweep();
      if (this.entries.size >= this.maxTotal) {
        return false;
      }
    }

    this.entries.set(key, { sourceKey, value, expiresAtMs });
    let sourceSet = this.keysBySource.get(sourceKey);
    if (!sourceSet) {
      sourceSet = new Set<string>();
      this.keysBySource.set(sourceKey, sourceSet);
    }
    sourceSet.add(key);
    return true;
  }

  sweep(): void {
    const currentMs = this.now();
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.expiresAtMs <= currentMs) {
        this.delete(key);
      }
    }
  }
}
