import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ReadReplica } from '../database/read-replica.js';
import type { OrderView } from './checkout.service.js';
import { Order, OrderItem } from './order.entity.js';
import { OrderShards } from './shards/order-shards.js';

/**
 * The orders module's read side: a customer's own orders only. Phase 13: read from the replica when it has the
 * customer's recent writes (read-your-writes), else from the primary. Phase 14 (sharded): all of a customer's orders are
 * on their shard (old ones were moved there with their bucket), so this reads that one shard.
 */
@Injectable()
export class OrdersService {
  constructor(
    @InjectDataSource('orders') private readonly primary: DataSource,
    private readonly reads: ReadReplica,
    private readonly shards: OrderShards,
  ) {}

  /** Not sharded: as in Phase 13 (replica when it is safe). Sharded: the customer's own shard. */
  private readOwn<T>(userId: string, run: (db: DataSource) => Promise<T>): Promise<T> {
    if (!this.shards.sharded) return this.reads.readForUser('orders', this.primary, userId, run);
    return this.shards.on(this.shards.forUser(userId).index, run, { deadline: true });
  }

  /** Newest first, keyset-paginated on the time-ordered UUIDv7 id. */
  list(userId: string, limit: number, before?: string) {
    return this.readOwn(userId, (db) => this.listFrom(db, userId, limit, before));
  }

  private async listFrom(db: DataSource, userId: string, limit: number, before?: string) {
    const qb = db
      .getRepository(Order)
      .createQueryBuilder('o')
      .where('o.userId = :userId', { userId })
      .orderBy('o.id', 'DESC')
      .limit(limit + 1);
    if (before) qb.andWhere('o.id < :before', { before });

    const rows = await qb.getMany();
    const items = rows.slice(0, limit).map((o) => ({
      id: o.id,
      status: o.status,
      totalCents: o.totalCents,
      createdAt: o.createdAt.toISOString(),
    }));
    return { items, nextBefore: rows.length > limit ? items[items.length - 1].id : null };
  }

  get(userId: string, orderId: string): Promise<OrderView | null> {
    return this.readOwn(userId, (db) => this.getFrom(db, userId, orderId));
  }

  private async getFrom(db: DataSource, userId: string, orderId: string): Promise<OrderView | null> {
    // Filtering by user_id too: another customer's order id simply "doesn't exist".
    const order = await db.getRepository(Order).findOneBy({ id: orderId, userId });
    if (!order) return null;
    const items = await db
      .getRepository(OrderItem)
      .find({ where: { orderId }, order: { productId: 'ASC' } });
    return {
      id: order.id,
      status: order.status,
      totalCents: order.totalCents,
      items: items.map(({ productId, sku, name, unitPriceCents, quantity }) => ({
        productId,
        sku,
        name,
        unitPriceCents,
        quantity,
      })),
      createdAt: order.createdAt.toISOString(),
    };
  }
}
