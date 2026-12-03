import { Injectable } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { WriteResult } from '../database/database.js';
import { OrderShards } from './shards/order-shards.js';

const BATCH = 1_000;

/** Housekeeping on the orders database (every shard that answers), run by the worker's cleanup jobs. */
@Injectable()
export class OrdersMaintenance {
  constructor(private readonly shards: OrderShards) {}

  /** Nobody retries a click from yesterday: forget keys older than `hours`. */
  deleteIdempotencyKeysOlderThan(hours: number): Promise<number> {
    return this.deleteInBatches(
      `DELETE FROM idempotency_keys WHERE created_at < NOW(3) - INTERVAL ? HOUR LIMIT ${BATCH}`,
      [hours],
    );
  }

  /** Published events are only kept for debugging for a while. */
  deletePublishedOutboxOlderThan(days: number): Promise<number> {
    return this.deleteInBatches(
      `DELETE FROM outbox WHERE published_at < NOW(3) - INTERVAL ? DAY LIMIT ${BATCH}`,
      [days],
    );
  }

  /** Small batches keep each DELETE's locks short, so checkout isn't blocked behind cleanup. */
  private async deleteInBatches(sql: string, params: unknown[]): Promise<number> {
    const { results } = await this.shards.scatter((db) => this.deleteOn(db, sql, params));
    return results.reduce((sum, r) => sum + r.value, 0);
  }

  private async deleteOn(db: DataSource, sql: string, params: unknown[]): Promise<number> {
    let total = 0;
    for (;;) {
      const result: WriteResult = await db.query(sql, params);
      total += result.affectedRows;
      if (result.affectedRows < BATCH) return total;
    }
  }
}
