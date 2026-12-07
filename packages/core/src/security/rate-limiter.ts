export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface BucketEntry {
  timestamps: number[];
  expiresAt: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly nowMsFn: () => number;
  private checkCounter = 0;

  constructor(nowMsFn: () => number = () => Date.now()) {
    this.nowMsFn = nowMsFn;
  }

  private pruneExpired(now: number): void {
    for (const [k, entry] of this.buckets.entries()) {
      if (entry.expiresAt <= now) {
        this.buckets.delete(k);
      }
    }
  }

  getTrackedKeyCount(): number {
    return this.buckets.size;
  }

  check(key: string, limit: number, windowMs: number): RateLimitResult {
    const now = this.nowMsFn();
    this.checkCounter++;
    if (this.checkCounter % 256 === 0 || this.buckets.size > 1000) {
      this.pruneExpired(now);
    }

    const cutoff = now - windowMs;
    const prev = this.buckets.get(key)?.timestamps ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= limit) {
      const oldest = active[0] ?? now;
      const latest = active[active.length - 1] ?? now;
      this.buckets.set(key, { timestamps: active, expiresAt: latest + windowMs });
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    active.push(now);
    this.buckets.set(key, { timestamps: active, expiresAt: now + windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, limit - active.length),
      retryAfterSeconds: 0,
    };
  }
}
