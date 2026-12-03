import { createHash } from 'node:crypto';
import { uuidv7 } from '../../common/uuid.js';

/**
 * Phase 14: every customer belongs to one of 64 buckets, and a bucket → server map says where each bucket lives.
 *
 * Why buckets and not `hash % servers`? With `% servers`, going from 2 servers to 3 changes the home of about two
 * thirds of all customers. With buckets the hash never changes: adding a server means moving a few buckets to it.
 * (Redis Cluster does the same with 16,384 "slots".) 64 buckets = at most 64 servers, plenty for this shop.
 */
export const BUCKETS = 64;

/** The customer's bucket: the first 32 bits of SHA-256(user id), modulo 64. Must match BUCKET_SQL exactly. */
export function bucketOfUser(userId: string): number {
  return parseInt(createHash('sha256').update(userId).digest('hex').slice(0, 8), 16) % BUCKETS;
}

/**
 * The same formula in MySQL, for the generated `bucket` columns (so moving a bucket can find its rows by index and
 * nobody can store a row with the wrong bucket). The e2e tests check that both sides agree.
 */
export const bucketSql = (column: string) => `(CAST(CONV(LEFT(SHA2(${column}, 256), 8), 16, 10) AS UNSIGNED) % ${BUCKETS})`;

/** A new order id for this bucket: a normal time-ordered UUIDv7 with the bucket in 6 of its random bits. */
export function newOrderId(bucket: number): string {
  return uuidv7(Date.now(), bucket);
}

/**
 * The bucket written into an order id (byte 8 of the UUID, after the 2 variant bits). Ids made before Phase 14 have
 * random bits there: for them this is only a guess, so lookups by id fall back to asking every shard.
 */
export function bucketInOrderId(orderId: string): number {
  return parseInt(orderId.slice(19, 21), 16) & 0x3f;
}
