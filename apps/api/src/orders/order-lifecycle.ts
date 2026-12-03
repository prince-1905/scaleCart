import { Injectable } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { WriteResult } from '../database/database.js';
import type { OrderStatus } from './order.entity.js';
import { OrderShards, ShardUnavailableError } from './shards/order-shards.js';

export interface OrderSummary {
  id: string;
  userId: string;
  status: OrderStatus;
  totalCents: number;
  paymentId: string | null;
  createdAt: Date;
}

/**
 * paid            this payment just paid the order
 * already_paid    this same payment paid it before (a repeat: webhook + browser, or a redelivery)
 * paid_by_other   another payment paid it first: this one must be refunded
 * cancelled       the order timed out before the money arrived: refund
 */
export type MarkPaidResult = 'paid' | 'already_paid' | 'paid_by_other' | 'cancelled' | 'not_found';

/** Where an order is stored: its shard, and its bucket (from the row: ids made before Phase 14 don't carry it). */
export interface OrderLocation {
  shard: number;
  bucket: number;
}

/**
 * The order's state machine: pending_payment → paid | cancelled, nothing else.
 *
 * Every change is ONE conditional UPDATE (`WHERE status = 'pending_payment'`). When a
 * late payment and the timeout job race for the same order, InnoDB lets exactly one
 * of them change the row; the loser sees 0 affected rows and knows it lost. The order
 * row is the single place that decides, so "paid AND cancelled" can't happen.
 *
 * Phase 14: orders live on several shards. Lookups by id go to the shard the id points to (OrderShards); changes run
 * in a transaction on the order's shard that first passes its bucket's fence.
 */
@Injectable()
export class OrderLifecycle {
  constructor(private readonly shards: OrderShards) {}

  /** `m`: inside the caller's transaction on the order's shard. Without it: found by id on whichever shard has it. */
  async get(orderId: string, m?: EntityManager): Promise<OrderSummary | null> {
    if (m) return this.getOn(m, orderId);
    return this.shards.findByOrderId(orderId, (db) => this.getOn(db.manager, orderId));
  }

  private async getOn(m: EntityManager, orderId: string): Promise<OrderSummary | null> {
    const [row] = await m.query(
      `SELECT id, user_id AS userId, status, total_cents AS totalCents, payment_id AS paymentId, created_at AS createdAt
         FROM orders WHERE id = ?`,
      [orderId],
    );
    return row ?? null;
  }

  /** Which shard holds this order, or null if none does. */
  locate(orderId: string): Promise<OrderLocation | null> {
    return this.shards.findByOrderId(orderId, async (db, shard) => {
      const [row]: { bucket: number }[] = await db.query('SELECT bucket FROM orders WHERE id = ?', [orderId]);
      return row ? { shard, bucket: row.bucket } : null;
    });
  }

  /**
   * Runs `fn` in a transaction on the order's shard, after its bucket's fence. Not found anywhere → runs on the shard
   * the id points to, where `fn` sees "not found". The payment consumer writes its reply event in the same transaction.
   */
  async inOrderTransaction<T>(orderId: string, fn: (m: EntityManager) => Promise<T>): Promise<T> {
    if (!this.shards.sharded) return this.shards.on(0, (db) => db.transaction(fn));
    const at = await this.locate(orderId);
    const shard = at?.shard ?? this.shards.forOrderId(orderId).index;
    return this.shards.on(shard, (db: DataSource) =>
      db.transaction(async (m) => {
        if (at) await this.shards.fence(m, at.bucket);
        return fn(m);
      }),
    );
  }

  /** `m`: inside a transaction on the order's shard (see inOrderTransaction). */
  async markPaid(orderId: string, paymentId: string, m: EntityManager): Promise<MarkPaidResult> {
    const result: WriteResult = await m.query(
      `UPDATE orders SET status = 'paid', payment_id = ? WHERE id = ? AND status = 'pending_payment'`,
      [paymentId, orderId],
    );
    if (result.affectedRows === 1) return 'paid';

    // Lost (or repeated): find out why. The row can't go back to pending, so this read is stable.
    const order = await this.getOn(m, orderId);
    if (!order) return 'not_found';
    if (order.status === 'cancelled') return 'cancelled';
    return order.paymentId === paymentId ? 'already_paid' : 'paid_by_other';
  }

  /** Cancels an order that is still unpaid. False = it was paid (or cancelled) in the meantime. */
  async cancelIfUnpaid(orderId: string): Promise<boolean> {
    return this.inOrderTransaction(orderId, async (m) => {
      const result: WriteResult = await m.query(
        `UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'`,
        [orderId],
      );
      return result.affectedRows === 1;
    });
  }

  /**
   * Unpaid orders past their payment deadline, oldest first, from every shard that answers (a shard that is down
   * simply waits for the next round). Database clock, like checkout.
   */
  async overdue(olderThanSeconds: number, limit = 100): Promise<string[]> {
    const { results } = await this.shards.scatter(
      (db) =>
        db.query(
          `SELECT id, created_at AS createdAt FROM orders
            WHERE status = 'pending_payment' AND created_at < NOW(3) - INTERVAL ? SECOND
            ORDER BY created_at LIMIT ?`,
          [olderThanSeconds, limit],
        ) as Promise<{ id: string; createdAt: Date }[]>,
    );
    return results
      .flatMap((r) => r.value)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .slice(0, limit)
      .map((r) => r.id);
  }

  /**
   * Status of each of these orders; missing ids aren't in the map. Asks every shard, and THROWS if one can't answer:
   * the caller (stale-reservation cleanup) treats "no order" as "release the stock", so a partial answer would give
   * away stock that belongs to real orders.
   */
  async statuses(ids: string[]): Promise<Map<string, OrderStatus>> {
    if (ids.length === 0) return new Map();
    const { results, unavailable } = await this.shards.scatter(
      (db) => db.query('SELECT id, status FROM orders WHERE id IN (?)', [ids]) as Promise<{ id: string; status: OrderStatus }[]>,
    );
    if (unavailable.length) throw new ShardUnavailableError(unavailable[0]);
    return new Map(results.flatMap((r) => r.value).map((row) => [row.id, row.status]));
  }
}
