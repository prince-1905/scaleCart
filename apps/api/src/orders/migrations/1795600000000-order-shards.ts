import type { MigrationInterface, QueryRunner } from 'typeorm';
import { BUCKETS, bucketSql } from '../shards/buckets.js';

/**
 * Phase 14 (sharding). Runs on every orders shard.
 *
 * - `bucket` on orders and idempotency_keys: computed by MySQL from user_id (a STORED generated column), indexed, so a
 *   bucket's rows can be found and copied when the bucket moves to another server.
 * - `shard_buckets`: the bucket → shard map. Only shard 0's copy is used (the original server keeps the map, like a
 *   tiny config service). Starts with every bucket on shard 0 = exactly how things were before.
 * - `bucket_fence`: "may this server take writes for this bucket?" Every write transaction reads its bucket's row
 *   FOR SHARE; a bucket move sets `frozen = 1`, which waits for in-flight writes and then turns away new ones.
 */
export class OrderShards1795600000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      ALTER TABLE orders
        ADD COLUMN bucket TINYINT UNSIGNED AS ${bucketSql('user_id')} STORED NOT NULL,
        ADD INDEX ix_orders_bucket (bucket)`);
    await q.query(`
      ALTER TABLE idempotency_keys
        ADD COLUMN bucket TINYINT UNSIGNED AS ${bucketSql('user_id')} STORED NOT NULL,
        ADD INDEX ix_idempotency_keys_bucket (bucket)`);
    await q.query(`
      CREATE TABLE shard_buckets (
        bucket     TINYINT UNSIGNED NOT NULL,
        shard      TINYINT UNSIGNED NOT NULL DEFAULT 0,
        state      ENUM('active', 'moving') NOT NULL DEFAULT 'active',
        updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (bucket)
      ) ENGINE = InnoDB`);
    await q.query(`
      CREATE TABLE bucket_fence (
        bucket TINYINT UNSIGNED NOT NULL,
        frozen TINYINT(1) NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket)
      ) ENGINE = InnoDB`);
    const all = Array.from({ length: BUCKETS }, (_, b) => `(${b})`).join(', ');
    await q.query(`INSERT INTO shard_buckets (bucket) VALUES ${all}`);
    await q.query(`INSERT INTO bucket_fence (bucket) VALUES ${all}`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE bucket_fence');
    await q.query('DROP TABLE shard_buckets');
    await q.query('ALTER TABLE idempotency_keys DROP INDEX ix_idempotency_keys_bucket, DROP COLUMN bucket');
    await q.query('ALTER TABLE orders DROP INDEX ix_orders_bucket, DROP COLUMN bucket');
  }
}
