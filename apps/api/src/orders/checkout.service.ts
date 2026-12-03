import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ReadReplica } from '../database/read-replica.js';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { CartService } from '../cart/cart.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { uuidv7 } from '../common/uuid.js';
import { newOrderId } from './shards/buckets.js';
import { isConnectionError, OrderShards, ShardUnavailableError, type Shard } from './shards/order-shards.js';
import { ENV, type Env, type NotifyMode } from '../config/env.js';
import { isDuplicateKey, type WriteResult } from '../database/database.js';
import { DropsService, type DropClaim } from '../drops/drops.service.js';
import { UserDirectory } from '../identity/user-directory.js';
import { InventoryService, OutOfStockError } from '../inventory/inventory.service.js';
import { MailerService } from '../notifications/mailer.service.js';
import { MetricsService } from '../observability/metrics.service.js';
import type { CheckoutDto } from './checkout.dto.js';
import { ORDER_CREATED, type OrderCreatedEvent } from './events.js';
import { IdempotencyKey } from './idempotency-key.entity.js';
import { Order, OrderItem, type OrderStatus } from './order.entity.js';
import { currentTraceparent } from '../common/trace-context.js';
import { OutboxEvent } from './outbox.entity.js';

export interface OrderView {
  id: string;
  status: OrderStatus;
  totalCents: number;
  items: { productId: number; sku: string; name: string; unitPriceCents: number; quantity: number }[];
  createdAt: string;
}

export interface CheckoutResult {
  /** True when this is a stored answer to an earlier request with the same key. */
  replayed: boolean;
  order: OrderView;
}

/**
 * An in-progress claim older than this is treated as abandoned (its request crashed)
 * and may be taken over. Matches the load balancer's 30 s timeout: a request still
 * running after that has already been given up on by the client.
 */
const STALE_CLAIM_SECONDS = 30;

/** The customer's orders shard for this checkout (Phase 14). */
type Target = Shard & { bucket: number };

type Claim =
  | { kind: 'claimed'; orderId: string }
  | { kind: 'replay'; order: OrderView }
  | { kind: 'in_progress' }
  | { kind: 'mismatch' };

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * Checkout = turn the cart into an order without overselling or double-charging.
 *
 *   1. Claim the Idempotency-Key (INSERT; the primary key lets only one request win).
 *   2. Price the cart from the catalog (never trust client prices).
 *   3. Reserve stock in the inventory module (atomic conditional UPDATE).
 *   4. In ONE orders-database transaction: insert the order, its lines, the
 *      "order.created" event (outbox) and the stored response for the key.
 *      Either all of it exists or none of it.
 *   5. If step 4 fails, release the stock from step 3 (compensation).
 *
 * Steps 3 and 4 touch different modules' databases, so no single transaction can
 * cover both. That gap is closed by compensation now, and by a reservation
 * expiry sweeper / saga in Phases 3-4.
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  private readonly notifyMode: NotifyMode;

  constructor(
    @InjectDataSource('orders') private readonly db: DataSource,
    private readonly cart: CartService,
    private readonly catalog: CatalogService,
    private readonly inventory: InventoryService,
    private readonly metrics: MetricsService,
    private readonly users: UserDirectory,
    private readonly mailer: MailerService,
    private readonly drops: DropsService,
    private readonly reads: ReadReplica,
    private readonly shards: OrderShards,
    @Inject(ENV) env: Env,
  ) {
    this.notifyMode = env.notifyMode;
  }

  /** `email`: the customer's address from their access token, carried in the order.created event (E14b). */
  async checkout(userId: string, key: string, dto: CheckoutDto, email?: string): Promise<CheckoutResult> {
    // The waiting-room pass is left out of the fingerprint: a retry may carry a freshly issued pass.
    const { dropPass: _pass, ...request } = dto;
    // Phase 14: everything this checkout writes (key, order, lines, event) belongs to this customer, so it all goes to
    // their shard, in one ordinary transaction. A bucket being moved right now → 503 before any work.
    const target = this.shards.forWrite(userId);
    let claim: Claim;
    try {
      // Through the shard's breaker: while this shard keeps failing, its customers get 503 at once instead of queueing.
      claim = await this.shards.on(target.index, () => this.claim(target, userId, key, sha256(JSON.stringify(request))));
    } catch (err) {
      throw this.shardError(err, target);
    }
    switch (claim.kind) {
      case 'replay':
        this.count('replayed');
        return { replayed: true, order: claim.order };
      case 'in_progress':
        this.count('in_progress');
        throw new ConflictException(
          'a checkout with this Idempotency-Key is still being processed; retry shortly',
        );
      case 'mismatch':
        this.count('key_reused');
        throw new UnprocessableEntityException(
          'this Idempotency-Key was already used for a different request',
        );
    }

    let order: OrderView;
    try {
      order = await this.placeOrder(target, userId, key, claim.orderId, dto, email);
    } catch (err) {
      // Free the key: nothing was sold, so the client may retry with the same key.
      await this.releaseClaim(target, userId, key).catch((e) =>
        this.logger.error({ err: e, userId, key }, 'could not release idempotency claim'),
      );
      if (err instanceof OutOfStockError) {
        this.count('out_of_stock');
        throw new ConflictException({
          statusCode: 409,
          error: 'out_of_stock',
          message: err.message,
          productId: err.productId,
        });
      }
      const failure = this.shardError(err, target);
      this.count(failure instanceof ShardUnavailableError ? 'shard_unavailable' : failure instanceof HttpException ? 'rejected' : 'error');
      throw failure;
    }

    this.count('created');
    // Phase 13: "My orders" must show this order at once, even if the read replica is a moment behind. (Sharded: orders
    // reads go to the shard itself, no replica involved.)
    if (!this.shards.sharded) {
      await this.reads
        .rememberWrite(userId, this.db)
        .catch((err) => this.logger.warn({ err, userId }, 'could not remember the write for read-your-writes'));
    }
    // After the order is safe. If this fails, a leftover cart line is harmless.
    // "Buy now" never came from the cart, so the cart stays exactly as it was.
    if (!dto.buyNow) {
      await this.cart
        .removeProducts(userId, order.items.map((i) => i.productId))
        .catch((err) => this.logger.warn({ err, userId }, 'could not clear purchased cart lines'));
    }
    return { replayed: false, order };
  }

  private async placeOrder(
    target: Target,
    userId: string,
    key: string,
    orderId: string,
    dto: CheckoutDto,
    email?: string,
  ): Promise<OrderView> {
    // "Buy now" buys one item on its own: other things in the cart are neither bought nor touched.
    const lines = dto.buyNow
      ? [{ productId: dto.buyNow.productId, quantity: dto.buyNow.quantity }]
      : await this.cart.getLines(userId);
    if (lines.length === 0) throw new BadRequestException('cart is empty');

    // Drops first, before any other database work. The rules (limit, pass) need no database,
    // and the Redis door counter answers "sold out" in about a millisecond. In E6 the counter
    // sat after pricing and the purchase INSERT, so every sold-out buyer still made two MySQL
    // writes, and "sold out" was no faster than a real purchase.
    const drops = await this.drops.checkRules(userId, lines, dto.dropPass);
    let gated: DropClaim[] = [];
    let claimed = false;
    let items: OrderView['items'];
    let totalCents: number;
    try {
      gated = await this.drops.takeFromGate(drops);

      const products = await this.catalog.getByIds(lines.map((l) => l.productId));
      items = lines.map((l) => {
        const p = products.get(l.productId);
        if (!p) throw new ConflictException(`product ${l.productId} is no longer sold`);
        return {
          productId: p.id,
          sku: p.sku,
          name: p.name,
          unitPriceCents: p.priceCents,
          quantity: l.quantity,
        };
      });
      totalCents = items.reduce((sum, i) => sum + i.unitPriceCents * i.quantity, 0);
      if (dto.expectedTotalCents !== undefined && dto.expectedTotalCents !== totalCents) {
        throw new ConflictException({
          statusCode: 409,
          error: 'price_changed',
          message: 'the cart total changed since it was shown; review the cart and retry',
          totalCents,
        });
      }

      // One purchase per customer per drop (a primary key), then the stock: MySQL decides.
      await this.drops.claimPurchases(userId, orderId, drops);
      claimed = true;
      await this.inventory.reserve(orderId, lines);
    } catch (err) {
      await this.returnToGate(gated);
      if (claimed) await this.releaseDrops(userId, orderId, drops); // e.g. sold out: they didn't buy, so they may try again
      if (err instanceof OutOfStockError) await this.freePlaces(drops); // nothing left to wait for: next in line
      throw err;
    }

    const order: OrderView = {
      id: orderId,
      status: 'pending_payment',
      totalCents,
      items,
      createdAt: new Date().toISOString(),
    };
    try {
      await target.db.transaction(async (m) => {
        // Phase 14: may this server still take writes for this customer's bucket? (A bucket move waits for us, then
        // turns later checkouts away, so its copy can't miss an order.)
        await this.shards.fence(m, target.bucket);
        await m.insert(Order, { id: orderId, userId, status: order.status, totalCents });
        await m.insert(
          OrderItem,
          items.map((i) => ({ orderId, ...i })),
        );
        if (this.notifyMode === 'outbox') {
          // Same transaction as the order: the event exists if and only if the order does.
          const event: OrderCreatedEvent = {
            schemaVersion: 1,
            eventId: uuidv7(),
            occurredAt: order.createdAt,
            orderId,
            userId,
            // Event-carried state (E14b): the address travels with the event, so the email doesn't depend on identity.
            ...(email && { email }),
            totalCents,
            items: items.map(({ productId, name, unitPriceCents, quantity }) => ({
              productId,
              name,
              unitPriceCents,
              quantity,
            })),
          };
          await m.insert(OutboxEvent, {
            id: event.eventId,
            eventType: ORDER_CREATED,
            aggregateId: orderId,
            payload: event,
            traceParent: currentTraceparent(),
          });
        }
        const done = await m.update(
          IdempotencyKey,
          { userId, key, status: 'in_progress' },
          { status: 'completed', responseBody: order },
        );
        if (done.affected !== 1) throw new Error('lost the idempotency claim during checkout');
      });
    } catch (err) {
      // A duplicate order id means another attempt with this key already created the
      // order; its stock must stay reserved. Otherwise undo the reservation.
      if (!isDuplicateKey(err)) {
        await this.inventory.release(orderId).catch((e) =>
          this.logger.error({ err: e, orderId }, 'COMPENSATION FAILED: stock stays reserved'),
        );
        await this.releaseDrops(userId, orderId, drops);
        await this.returnToGate(gated);
      }
      throw err;
    }
    // Bought: this buyer's place at the counter goes to the next ticket ("one out, one in").
    await this.freePlaces(drops);

    if (this.notifyMode === 'sync') {
      // LAB ONLY (experiment E3): the "obvious" way. The customer waits for the mail
      // server, and if it fails, they get an error for an order that WAS created and
      // will never get its email: two systems written without a shared transaction.
      const to = await this.users.getEmail(userId);
      if (to) await this.mailer.sendOrderConfirmation({ to, orderId, totalCents, items });
    }
    return order;
  }

  /**
   * Claims the key for this request, or explains why not. The INSERT is the lock:
   * of two identical requests arriving together, the primary key lets one through.
   * Timestamps come from the database clock (NOW) so app servers' clocks don't matter.
   */
  private async claim(target: Target, userId: string, key: string, requestHash: string): Promise<Claim> {
    // Phase 14: the id carries the customer's bucket, so a payment webhook (which only knows the order id) finds the
    // right shard without asking all of them.
    const orderId = this.shards.sharded ? newOrderId(target.bucket) : uuidv7();
    const insert = (q: (sql: string, params: unknown[]) => Promise<unknown>) =>
      q(
        `INSERT INTO idempotency_keys (user_id, idem_key, request_hash, order_id, status, claimed_at)
         VALUES (?, ?, ?, ?, 'in_progress', NOW(3))`,
        [userId, key, requestHash, orderId],
      );
    try {
      if (this.shards.sharded) {
        await target.db.transaction(async (m) => {
          await this.shards.fence(m, target.bucket);
          await insert((sql, params) => m.query(sql, params));
        });
      } else {
        await insert((sql, params) => target.db.query(sql, params));
      }
      return { kind: 'claimed', orderId };
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }

    const existing = await target.db.getRepository(IdempotencyKey).findOneBy({ userId, key });
    // Gone already: the first request just failed and released it. Retrying is safe.
    if (!existing) return { kind: 'in_progress' };
    if (existing.requestHash !== requestHash) return { kind: 'mismatch' };
    if (existing.status === 'completed') return { kind: 'replay', order: existing.responseBody as OrderView };

    // Still in progress. Take it over only if it looks abandoned; reusing its order id
    // makes the inventory reservation (keyed by order id) a no-op if it already happened.
    const takeover: WriteResult = await target.db.query(
      `UPDATE idempotency_keys SET claimed_at = NOW(3)
        WHERE user_id = ? AND idem_key = ? AND status = 'in_progress'
          AND claimed_at < NOW(3) - INTERVAL ${STALE_CLAIM_SECONDS} SECOND`,
      [userId, key],
    );
    return takeover.affectedRows === 1
      ? { kind: 'claimed', orderId: existing.orderId }
      : { kind: 'in_progress' };
  }

  private async returnToGate(gated: DropClaim[]) {
    if (gated.length === 0) return;
    // If this fails, the counter stays a little low until the next reset (we'd sell fewer for a moment, never more).
    await this.drops.returnToGate(gated).catch((e) => this.logger.warn({ err: e }, 'could not give units back to the stock gate'));
  }

  private async freePlaces(drops: DropClaim[]) {
    if (drops.length === 0) return;
    await this.drops.freePlaces(drops).catch((e) =>
      this.logger.warn({ err: e }, 'could not free waiting-room places: they free themselves when the lease ends'),
    );
  }

  private async releaseDrops(userId: string, orderId: string, drops: DropClaim[]) {
    await this.drops.releasePurchases(userId, orderId, drops).catch((e) =>
      this.logger.error({ err: e, orderId }, 'could not release drop purchase claims: the customer cannot retry this drop'),
    );
  }

  private async releaseClaim(target: Target, userId: string, key: string) {
    await target.db
      .getRepository(IdempotencyKey)
      .delete({ userId, key, status: 'in_progress' });
  }

  /** "The customer's shard is unreachable" becomes a 503 for this customer; anything else stays as it was. */
  private shardError(err: unknown, target: Target): unknown {
    return isConnectionError(err) ? new ShardUnavailableError(target.index) : err;
  }

  private count(outcome: string) {
    this.metrics.checkouts.inc({ outcome });
  }
}
