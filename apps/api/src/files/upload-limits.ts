import { Inject, Injectable } from '@nestjs/common';
import { ApiException } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { RedisService } from './redis.service';

/** Review M7: uploads one user may have in progress at once (per API process). */
export const UPLOADS_IN_FLIGHT_PER_USER = 2;
/** Review M7: images decoded/re-encoded at once per API process (each sharp pipeline also uses SHARP_THREADS). */
export const IMAGE_PROCESSING_CONCURRENCY = 2;
/** Uploads waiting for an image slot; more → 503 (the client retries). */
export const IMAGE_PROCESSING_QUEUE_MAX = 32;
/** libvips threads per pipeline (`sharp.concurrency`). */
export const SHARP_THREADS = 2;

/**
 * Review M7: per-user limits checked BEFORE multer reads the body (UploadInterceptor): the upload rate limit
 * (UPLOAD_RATE_LIMIT_MAX per 10 min, Redis, shared by all instances) and an in-flight counter, so one user cannot
 * make the API buffer many 15 MB bodies at once.
 */
@Injectable()
export class UploadLimiter {
  private readonly inFlight = new Map<string, number>();

  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Counts the upload and takes an in-flight slot; call the returned function once the request is done. */
  async acquire(userId: string): Promise<() => void> {
    const n = this.inFlight.get(userId) ?? 0;
    if (n >= UPLOADS_IN_FLIGHT_PER_USER) {
      throw new ApiException(429, 'RATE_LIMITED', 'Another upload is still in progress. Wait for it to finish and try again.');
    }
    const l = this.config.uploadRateLimit;
    await this.redis.rateLimit(`upload:${userId}`, l.max, l.windowSeconds);
    this.inFlight.set(userId, (this.inFlight.get(userId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.inFlight.get(userId) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(userId);
      else this.inFlight.set(userId, left);
    };
  }

  inFlightFor(userId: string): number {
    return this.inFlight.get(userId) ?? 0;
  }
}

/** A counting semaphore with a bounded queue. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  /** Highest number of tasks seen running at once (tests). */
  peak = 0;

  constructor(
    readonly max: number,
    readonly maxQueue: number,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiting.length >= this.maxQueue) throw new ApiException(503, 'STORAGE_UNAVAILABLE', 'The server is busy processing photos. Try again in a moment.');
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    this.peak = Math.max(this.peak, this.active);
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // the slot passes straight to the next task
      else this.active--;
    }
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }
}

/** Process-wide limit on image decoding/encoding (photos, signatures, logos). */
export const imageProcessing = new Semaphore(IMAGE_PROCESSING_CONCURRENCY, IMAGE_PROCESSING_QUEUE_MAX);
