import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { CircuitBreaker, CircuitOpenError } from '../../common/circuit-breaker.js';
import { ENV, type Env } from '../../config/env.js';
import { mysqlErrorCode } from '../../database/database.js';
import { BUCKETS, bucketInOrderId, bucketOfUser } from './buckets.js';
import { shardDataSourceOptions } from './shard-sources.js';

/** How often every process re-reads the bucket → shard map (a moved bucket reaches every process within this). */
export const MAP_REFRESH_MS = 1_000;

/** 503: this customer's bucket is being moved to another server right now. A retry a second later works. */
export class BucketMovingError extends ServiceUnavailableException {
  constructor(readonly bucket: number) {
    super({
      statusCode: 503,
      error: 'bucket_moving',
      message: "this customer's orders are being moved to another server; retry in a second",
      retryAfterSeconds: 1,
    });
  }
}

/**
 * 503: the database server holding this customer's orders can't be reached (`unreachable`), or didn't answer a read
 * within SHARD_READ_TIMEOUT_MS (`slow`). Other customers are unaffected.
 */
export class ShardUnavailableError extends ServiceUnavailableException {
  constructor(
    readonly shard: number,
    /** unreachable: connection failed · slow: a read passed SHARD_READ_TIMEOUT_MS · circuit_open: refused at once (breaker) */
    readonly reason: 'unreachable' | 'slow' | 'circuit_open' = 'unreachable',
  ) {
    super({ statusCode: 503, error: 'shard_unavailable', reason, message: 'orders are temporarily unavailable; try again shortly' });
  }
}

export interface ShardCallOptions {
  /**
   * Give up waiting after SHARD_READ_TIMEOUT_MS (→ ShardUnavailableError 'slow'). For READS only: the query itself keeps
   * running on the server until it finishes; a write must never be abandoned halfway like that (a checkout's client
   * retries with the same idempotency key instead).
   */
  deadline?: boolean;
}

/** Errors that mean "the server is unreachable", not "the query was wrong". */
const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'ER_SERVER_SHUTDOWN', // E18c: queries running while the shard stops got this, and the customer a 500
]);

/**
 * Per shard: after this many failures in a row (unreachable, or reads past the deadline), refuse that shard's calls
 * at once for SHARD_BREAKER_OPEN_MS, then let one trial through. E18c/E18b: without it, every checkout of a dead or
 * crawling shard's customers queued for 10-60 s, and the queue was still draining 30 s after the shard came back.
 */
export const SHARD_BREAKER_FAILURES = 5;
export const SHARD_BREAKER_OPEN_MS = 5_000;
export const isConnectionError = (err: unknown) => CONNECTION_ERRORS.has(mysqlErrorCode(err) ?? '');

export interface Shard {
  index: number;
  db: DataSource;
}

export interface Scattered<T> {
  results: { shard: number; value: T }[];
  /** Shards that didn't answer: the caller decides whether a partial answer is acceptable. */
  unavailable: number[];
}

/**
 * Phase 14: where each customer's orders live.
 *
 *   customer ──hash──▶ bucket (0-63) ──map──▶ shard (a MySQL server)
 *   order id ──────▶ bucket (written into the id) ──map──▶ shard
 *
 * Shard 0 is the original `orders` connection on the main server; ORDER_SHARDS adds more. The map lives in shard 0's
 * `shard_buckets` table and is re-read every second, so moving a bucket needs no restart. With one shard nothing
 * here costs anything: every bucket maps to shard 0, there is no fence check, and the read replica works as in
 * Phase 13.
 */
@Injectable()
export class OrderShards implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(OrderShards.name);
  private readonly sources: DataSource[];
  private readonly ready: boolean[];
  /** bucket → shard index, and whether the bucket is being moved. */
  private readonly map = new Uint8Array(BUCKETS);
  private readonly moving = new Uint8Array(BUCKETS);
  private timer?: NodeJS.Timeout;
  private closed = false;
  private readonly readTimeoutMs: number;
  private readonly breakers: CircuitBreaker[];

  constructor(
    @InjectDataSource('orders') main: DataSource,
    @Inject(ENV) env: Env,
  ) {
    const extra = env.db.orderShards.map((target) => new DataSource({ ...shardDataSourceOptions(env.db, target), migrations: [] }));
    this.sources = [main, ...extra];
    this.ready = this.sources.map((_, i) => i === 0);
    this.readTimeoutMs = env.db.shardReadTimeoutMs;
    this.breakers = this.sources.map(
      (_, i) =>
        new CircuitBreaker({ failureThreshold: SHARD_BREAKER_FAILURES, openMs: SHARD_BREAKER_OPEN_MS }, (state) =>
          this.logger.warn(`orders shard ${i}: breaker ${state}`),
        ),
    );
  }

  /** More than one shard? (Only then: fence checks, scatter-gather, no read replica for orders.) */
  get sharded(): boolean {
    return this.sources.length > 1;
  }

  get count(): number {
    return this.sources.length;
  }

  async onModuleInit() {
    if (!this.sharded) return;
    // A shard that is down at startup must not stop the shop: its customers get 503 until it is reachable.
    for (let i = 1; i < this.sources.length; i++) void this.connect(i);
    await this.refreshMap().catch((err) => this.logger.error(`cannot read the shard map: ${(err as Error).message}`));
    this.timer = setInterval(() => void this.refreshMap().catch(() => {}), MAP_REFRESH_MS);
    this.timer.unref();
  }

  async onApplicationShutdown() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.all(this.sources.slice(1).filter((ds) => ds.isInitialized).map((ds) => ds.destroy().catch(() => {})));
  }

  private async connect(index: number) {
    for (let attempt = 1; !this.closed; attempt++) {
      try {
        await this.sources[index].initialize();
        this.ready[index] = true;
        this.logger.log(`orders shard ${index} connected`);
        return;
      } catch (err) {
        if (attempt === 1) this.logger.warn(`orders shard ${index} unreachable, retrying: ${(err as Error).message}`);
        await new Promise((r) => setTimeout(r, Math.min(5_000, 500 * attempt)).unref());
      }
    }
  }

  /** Re-reads the bucket map from shard 0. On failure the last known map stays in use. */
  async refreshMap(): Promise<void> {
    const rows: { bucket: number; shard: number; state: string }[] = await this.sources[0].query(
      'SELECT bucket, shard, state FROM shard_buckets',
    );
    for (const r of rows) {
      this.map[r.bucket] = r.shard;
      this.moving[r.bucket] = r.state === 'moving' ? 1 : 0;
    }
  }

  shardOfBucket(bucket: number): number {
    return this.map[bucket];
  }

  /** The DataSource of a shard; 503 if that server hasn't been reachable yet. */
  db(index: number): DataSource {
    const ds = this.sources[index];
    if (!ds || !this.ready[index]) throw new ShardUnavailableError(index);
    return ds;
  }

  /** Where a customer's orders are (for reads). */
  forUser(userId: string): Shard & { bucket: number } {
    const bucket = bucketOfUser(userId);
    const index = this.map[bucket];
    return { index, bucket, db: this.db(index) };
  }

  /** Where a customer's orders are, for a write: refused at once (503) while their bucket is being moved. */
  forWrite(userId: string): Shard & { bucket: number } {
    const target = this.forUser(userId);
    if (this.sharded && this.moving[target.bucket]) throw new BucketMovingError(target.bucket);
    return target;
  }

  /** Where the order with this id should be, judging by the bucket in its id. */
  forOrderId(orderId: string): Shard & { bucket: number } {
    const bucket = bucketInOrderId(orderId);
    const index = this.map[bucket];
    return { index, bucket, db: this.db(index) };
  }

  /**
   * Inside a write transaction on a shard: may this server take writes for this bucket? Reads the fence row FOR
   * SHARE, so a bucket move (which sets `frozen = 1`) waits until this transaction has finished, and every
   * transaction after that is refused. That is what makes the copy complete: no write can land behind it.
   */
  async fence(m: EntityManager, bucket: number): Promise<void> {
    if (!this.sharded) return;
    const [row]: { frozen: number }[] = await m.query('SELECT frozen FROM bucket_fence WHERE bucket = ? FOR SHARE', [bucket]);
    if (!row || row.frozen) throw new BucketMovingError(bucket);
  }

  /**
   * Runs `fn` on one shard, turning "server unreachable" (or, with `deadline`, "too slow") into a 503 for this shard
   * only. Sharded: through the shard's circuit breaker, so a shard that keeps failing is refused in microseconds.
   */
  async on<T>(shard: number, fn: (db: DataSource) => Promise<T>, options: ShardCallOptions = {}): Promise<T> {
    const db = this.db(shard);
    const call = async () => {
      try {
        const work = fn(db);
        return await (options.deadline && this.sharded ? this.withDeadline(work, shard) : work);
      } catch (err) {
        if (isConnectionError(err)) throw new ShardUnavailableError(shard);
        throw err;
      }
    };
    if (!this.sharded) return call();
    // Only "this shard is in trouble" counts as a breaker failure; a duplicate key or a moving bucket doesn't.
    let other: { err: unknown } | undefined;
    try {
      const result = await this.breakers[shard].run(async () => {
        try {
          return await call();
        } catch (err) {
          if (err instanceof ShardUnavailableError) throw err;
          other = { err };
          return undefined as T;
        }
      });
      if (other) throw other.err;
      return result;
    } catch (err) {
      if (err instanceof CircuitOpenError) throw new ShardUnavailableError(shard, 'circuit_open');
      throw err;
    }
  }

  /** E18b: one shard at 0.05 CPU made "my orders" and the admin page hang until the client gave up (10 s). */
  private withDeadline<T>(work: Promise<T>, shard: number): Promise<T> {
    work.catch(() => {}); // it may still fail after we stopped waiting: not an unhandled rejection
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ShardUnavailableError(shard, 'slow')), this.readTimeoutMs);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Finds something by order id: first on the shard the id points to; if it isn't there (ids made before Phase 14
   * carry no real bucket), on every other shard at once.
   */
  async findByOrderId<T>(orderId: string, fn: (db: DataSource, shard: number) => Promise<T | null>): Promise<T | null> {
    const hinted = this.map[bucketInOrderId(orderId)];
    let hintedFailed = false;
    try {
      const found = await this.on(hinted, (db) => fn(db, hinted));
      if (found !== null || !this.sharded) return found;
    } catch (err) {
      if (!(err instanceof ShardUnavailableError) || !this.sharded) throw err;
      hintedFailed = true;
    }
    const others = this.sources.map((_, i) => i).filter((i) => i !== hinted);
    const scattered = await this.scatter((db, shard) => fn(db, shard), others);
    const hit = scattered.results.find((r) => r.value !== null);
    if (hit) return hit.value;
    if (hintedFailed) throw new ShardUnavailableError(hinted);
    if (scattered.unavailable.length) throw new ShardUnavailableError(scattered.unavailable[0]);
    return null;
  }

  /** Runs `fn` on every shard (or the given ones) in parallel. Unreachable shards are listed, not thrown. */
  async scatter<T>(fn: (db: DataSource, shard: number) => Promise<T>, shards?: number[], options: ShardCallOptions = {}): Promise<Scattered<T>> {
    const indexes = shards ?? this.sources.map((_, i) => i);
    const settled = await Promise.allSettled(indexes.map((i) => this.on(i, (db) => fn(db, i), options)));
    const out: Scattered<T> = { results: [], unavailable: [] };
    settled.forEach((s, k) => {
      if (s.status === 'fulfilled') out.results.push({ shard: indexes[k], value: s.value });
      else if (s.reason instanceof ShardUnavailableError) out.unavailable.push(indexes[k]);
      else throw s.reason;
    });
    return out;
  }

  /** Every shard that is connected (jobs that sweep each shard: outbox relay, expiry, cleanup). */
  connected(): Shard[] {
    return this.sources.map((db, index) => ({ index, db })).filter((s) => this.ready[s.index]);
  }
}
