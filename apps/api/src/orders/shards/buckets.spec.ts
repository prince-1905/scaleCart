import { randomUUID } from 'node:crypto';
import { UUID_PATTERN, uuidv7 } from '../../common/uuid.js';
import { BUCKETS, bucketInOrderId, bucketOfUser, newOrderId } from './buckets.js';

describe('order shard buckets (Phase 14)', () => {
  it('a customer always lands in the same bucket, 0-63', () => {
    const user = randomUUID();
    expect(bucketOfUser(user)).toBe(bucketOfUser(user));
    expect(bucketOfUser(user)).toBeGreaterThanOrEqual(0);
    expect(bucketOfUser(user)).toBeLessThan(BUCKETS);
  });

  it('spreads customers evenly over the buckets', () => {
    const counts: number[] = Array.from({ length: BUCKETS }, () => 0);
    for (let i = 0; i < 64_000; i++) counts[bucketOfUser(randomUUID())]++;
    // 1,000 expected per bucket; random spread stays well inside ±20%.
    expect(Math.min(...counts)).toBeGreaterThan(800);
    expect(Math.max(...counts)).toBeLessThan(1_200);
  });

  it('an order id carries its bucket and is still a time-ordered UUIDv7', () => {
    for (let bucket = 0; bucket < BUCKETS; bucket++) {
      const id = newOrderId(bucket);
      expect(id).toMatch(UUID_PATTERN);
      expect(id[14]).toBe('7');
      expect(['8', '9', 'a', 'b']).toContain(id[19]);
      expect(bucketInOrderId(id)).toBe(bucket);
    }
    const t = 1_700_000_000_000;
    expect(uuidv7(t, 63) < uuidv7(t + 1, 0)).toBe(true);
  });

  it('a known user id maps to the bucket MySQL computes for it (checked against SHA2 in the e2e tests too)', () => {
    // SHA-256("00000000-0000-0000-0000-000000000000") starts with 12b9377c → 0x12b9377c % 64 = 60
    expect(bucketOfUser('00000000-0000-0000-0000-000000000000')).toBe(0x12b9377c % 64);
  });
});
