import { Controller, Get, Injectable, NotFoundException, Param, Query } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { ReadReplica } from '../database/read-replica.js';
import { Roles } from '../common/auth.js';
import { UUID_PATTERN } from '../common/uuid.js';
import { UserDirectory } from '../identity/user-directory.js';
import { Order, OrderItem, type OrderStatus } from './order.entity.js';
import { OrderShards } from './shards/order-shards.js';

const STATUSES = ['pending_payment', 'paid', 'cancelled'] as const;

class AdminOrdersQuery {
  @IsOptional()
  @IsIn(STATUSES)
  status?: OrderStatus;

  @IsOptional()
  @Matches(UUID_PATTERN)
  before?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 25;
}

/**
 * Every customer's orders, for the shop's staff. Customers only ever see their own (OrdersService). Phase 13: from the
 * read replica (a moment old is fine for a dashboard; the stats scan no longer competes with checkout).
 *
 * Phase 14 (sharded): every question here is about ALL customers, so it asks every shard at once and merges the
 * answers (scatter-gather). That is the price of sharding: these get as slow as the slowest shard. A shard that is
 * down, or slower than SHARD_READ_TIMEOUT_MS, doesn't break the page: the answer lists it in `unavailableShards`.
 */
@Injectable()
export class OrdersAdmin {
  constructor(
    @InjectDataSource('orders') private readonly primary: DataSource,
    private readonly reads: ReadReplica,
    private readonly shards: OrderShards,
  ) {}

  /**
   * Newest first, keyset-paginated on the time-ordered UUIDv7 id (uses the primary key or ix_orders_status_created).
   * Sharded: each shard returns its newest `limit + 1` before the cursor; merged by id (= by time), the first `limit`
   * are the right page, because no shard can have a newer order that it didn't return.
   */
  async list(query: AdminOrdersQuery) {
    if (!this.shards.sharded) return { ...(await this.reads.read('orders', this.primary, (db) => this.listFrom(db, query))), unavailableShards: [] };
    const { results, unavailable } = await this.shards.scatter((db) => this.listFrom(db, query), undefined, { deadline: true });
    const merged = results.flatMap((r) => r.value.items).sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const more = merged.length > query.limit || results.some((r) => r.value.nextBefore !== null);
    const items = merged.slice(0, query.limit);
    return { items, nextBefore: more && items.length ? items[items.length - 1].id : null, unavailableShards: unavailable };
  }

  private async listFrom(db: DataSource, query: AdminOrdersQuery) {
    const qb = db.getRepository(Order).createQueryBuilder('o').orderBy('o.id', 'DESC').limit(query.limit + 1);
    if (query.status) qb.andWhere('o.status = :status', { status: query.status });
    if (query.before) qb.andWhere('o.id < :before', { before: query.before });
    const rows = await qb.getMany();
    const items = rows.slice(0, query.limit).map((o) => ({
      id: o.id,
      userId: o.userId,
      status: o.status,
      totalCents: o.totalCents,
      paymentId: o.paymentId,
      createdAt: o.createdAt.toISOString(),
    }));
    return { items, nextBefore: rows.length > query.limit ? items[items.length - 1].id : null };
  }

  /** Orders and money per status: all time, and the last 24 hours. */
  async stats() {
    if (!this.shards.sharded) return { ...(await this.reads.read('orders', this.primary, (db) => this.statsFrom(db))), unavailableShards: [] };
    // Sums add up across shards: each shard counts its own orders, the totals are the sum.
    const { results, unavailable } = await this.shards.scatter((db) => this.statsFrom(db), undefined, { deadline: true });
    const byStatus = Object.fromEntries(
      STATUSES.map((s) => [
        s,
        results.reduce(
          (sum, r) => {
            const x = r.value.byStatus[s];
            return { orders: sum.orders + x.orders, totalCents: sum.totalCents + x.totalCents, orders24h: sum.orders24h + x.orders24h, totalCents24h: sum.totalCents24h + x.totalCents24h };
          },
          { orders: 0, totalCents: 0, orders24h: 0, totalCents24h: 0 },
        ),
      ]),
    );
    return { byStatus, unavailableShards: unavailable };
  }

  private async statsFrom(db: DataSource) {
    const rows: { status: OrderStatus; orders: string; totalCents: string | null; orders24h: string; totalCents24h: string | null }[] =
      await db.query(
        `SELECT status, COUNT(*) AS orders, SUM(total_cents) AS totalCents,
                SUM(created_at >= NOW(3) - INTERVAL 1 DAY) AS orders24h,
                SUM(IF(created_at >= NOW(3) - INTERVAL 1 DAY, total_cents, 0)) AS totalCents24h
           FROM orders GROUP BY status`,
      );
    const byStatus = Object.fromEntries(
      STATUSES.map((s) => {
        const r = rows.find((row) => row.status === s);
        return [s, { orders: Number(r?.orders ?? 0), totalCents: Number(r?.totalCents ?? 0), orders24h: Number(r?.orders24h ?? 0), totalCents24h: Number(r?.totalCents24h ?? 0) }];
      }),
    );
    return { byStatus };
  }

  get(orderId: string) {
    if (!this.shards.sharded) return this.reads.read('orders', this.primary, (db) => this.getFrom(db, orderId));
    return this.shards.findByOrderId(orderId, (db) => this.getFrom(db, orderId));
  }

  private async getFrom(db: DataSource, orderId: string) {
    const order = await db.getRepository(Order).findOneBy({ id: orderId });
    if (!order) return null;
    const items = await db.getRepository(OrderItem).find({ where: { orderId }, order: { productId: 'ASC' } });
    return {
      id: order.id,
      userId: order.userId,
      status: order.status,
      totalCents: order.totalCents,
      paymentId: order.paymentId,
      createdAt: order.createdAt.toISOString(),
      updatedAt: order.updatedAt.toISOString(),
      items: items.map(({ productId, sku, name, unitPriceCents, quantity }) => ({ productId, sku, name, unitPriceCents, quantity })),
    };
  }
}

@Roles('admin')
@Controller('admin/orders')
export class OrdersAdminController {
  constructor(
    private readonly orders: OrdersAdmin,
    private readonly users: UserDirectory,
  ) {}

  @Get()
  async list(@Query() query: AdminOrdersQuery) {
    const page = await this.orders.list(query);
    // Emails come from the identity service (Phase 11). If it can't answer, the admin still sees the orders.
    const emails = await this.users.getEmails(page.items.map((o) => o.userId)).catch(() => null);
    return {
      ...page,
      emailsUnavailable: emails === null,
      items: page.items.map((o) => ({ ...o, email: emails?.get(o.userId) ?? null })),
    };
  }

  @Get('stats')
  stats() {
    return this.orders.stats();
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const order = UUID_PATTERN.test(id) ? await this.orders.get(id) : null;
    if (!order) throw new NotFoundException('order not found');
    const email = await this.users.getEmail(order.userId).catch(() => undefined);
    return { ...order, email: email ?? null, emailsUnavailable: email === undefined };
  }
}
