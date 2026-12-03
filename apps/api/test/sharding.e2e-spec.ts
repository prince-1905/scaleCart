import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DataSource } from 'typeorm';
import { OrderLifecycle } from '../src/orders/order-lifecycle.js';
import { BUCKETS, bucketInOrderId, bucketOfUser, bucketSql, newOrderId } from '../src/orders/shards/buckets.js';
import { moveBucket } from '../src/orders/shards/move-bucket.js';
import { OrderShards, SHARD_BREAKER_FAILURES, SHARD_BREAKER_OPEN_MS } from '../src/orders/shards/order-shards.js';
import {
  createProduct,
  eventually,
  http,
  registerAdmin,
  registerUser,
  SERVICE_TOKEN,
  SHARDED_ENV,
  startApp,
  type TestUser,
} from './support.js';

/**
 * Phase 14: orders sharded by customer over two databases (scalecart_tshard_orders = shard 0 and
 * scalecart_tshard_orders_1 = shard 1, both on the test MySQL). Buckets 0-31 live on shard 0, 32-63 on shard 1.
 */
describe('orders sharded by customer (Phase 14)', () => {
  let app: INestApplication;
  let shards: OrderShards;
  let s0: DataSource;
  let s1: DataSource;
  let admin: TestUser;
  let productId: number;
  /** a: a customer on shard 0, b: a customer on shard 1. */
  let a: TestUser;
  let b: TestUser;

  const bearer = (u: TestUser) => ({ Authorization: `Bearer ${u.accessToken}` });
  const checkout = (u: TestUser, key: string = randomUUID()) =>
    http(app).post('/checkout').set(bearer(u)).set('Idempotency-Key', key).send({ buyNow: { productId, quantity: 1 } });
  const rows = async (db: DataSource, sql: string, params: unknown[]) => Number((await db.query(sql, params))[0].n);
  const ordersOn = (db: DataSource, orderId: string) => rows(db, 'SELECT COUNT(*) AS n FROM orders WHERE id = ?', [orderId]);
  /** A customer whose bucket is on the given shard (buckets 0-31 → 0, 32-63 → 1). */
  const customerOn = async (shard: 0 | 1): Promise<TestUser> => {
    for (;;) {
      const u = await registerUser(app);
      if ((bucketOfUser(u.id) >= BUCKETS / 2 ? 1 : 0) === shard) return u;
    }
  };

  beforeAll(async () => {
    app = await startApp('fastify', SHARDED_ENV);
    shards = app.get(OrderShards);
    await eventually(async () => shards.connected().length === 2);
    s0 = shards.db(0);
    s1 = shards.db(1);
    // Half the buckets on each shard; every fence open.
    await s0.query(`UPDATE shard_buckets SET shard = IF(bucket >= ${BUCKETS / 2}, 1, 0), state = 'active'`);
    await s0.query('UPDATE bucket_fence SET frozen = 0');
    await s1.query('UPDATE bucket_fence SET frozen = 0');
    await shards.refreshMap();
    admin = await registerAdmin(app);
    productId = await createProduct(app, admin, { stock: 100_000, priceCents: 500 });
    a = await customerOn(0);
    b = await customerOn(1);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('MySQL computes the same bucket as the app (the generated column agrees with bucketOfUser)', async () => {
    for (let i = 0; i < 20; i++) {
      const id = randomUUID();
      const [row] = await s0.query(`SELECT ${bucketSql('?')} AS bucket`, [id]);
      expect(Number(row.bucket)).toBe(bucketOfUser(id));
    }
  });

  it("a checkout writes everything (order, lines, key, event) on the customer's shard, and the id carries the bucket", async () => {
    const oa = (await checkout(a).expect(201)).body.id as string;
    const ob = (await checkout(b).expect(201)).body.id as string;

    expect(bucketInOrderId(oa)).toBe(bucketOfUser(a.id));
    expect(bucketInOrderId(ob)).toBe(bucketOfUser(b.id));
    expect([await ordersOn(s0, oa), await ordersOn(s1, oa)]).toEqual([1, 0]);
    expect([await ordersOn(s0, ob), await ordersOn(s1, ob)]).toEqual([0, 1]);
    for (const [db, other, id, user] of [[s0, s1, oa, a], [s1, s0, ob, b]] as const) {
      expect(await rows(db, 'SELECT COUNT(*) AS n FROM order_items WHERE order_id = ?', [id])).toBe(1);
      expect(await rows(db, 'SELECT COUNT(*) AS n FROM outbox WHERE aggregate_id = ?', [id])).toBe(1);
      expect(await rows(db, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE order_id = ?', [id])).toBe(1);
      expect(await rows(other, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = ?', [user.id])).toBe(0);
      // The stored generated column = the app's bucket.
      expect(Number((await db.query('SELECT bucket FROM orders WHERE id = ?', [id]))[0].bucket)).toBe(bucketOfUser(user.id));
    }

    // "My orders" reads only the customer's shard and finds it.
    const mine = (await http(app).get('/orders').set(bearer(b)).expect(200)).body.items.map((o: { id: string }) => o.id);
    expect(mine).toContain(ob);
    await http(app).get(`/orders/${ob}`).set(bearer(b)).expect(200);
    await http(app).get(`/orders/${ob}`).set(bearer(a)).expect(404);
  });

  it('a retry with the same Idempotency-Key on shard 1 gets the first answer, not a second order', async () => {
    const key = randomUUID();
    const first = await checkout(b, key).expect(201);
    const again = await checkout(b, key).expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(await rows(s1, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = ? AND idem_key = ?', [b.id, key])).toBe(1);
  });

  it('lookups by order id alone (payments service, webhooks) find the right shard; old ids without a real bucket too', async () => {
    const ob = (await checkout(b).expect(201)).body.id as string;
    const viaPayments = await http(app).get(`/internal/orders/${ob}`).set('X-Service-Token', SERVICE_TOKEN).expect(200);
    expect(viaPayments.body.userId).toBe(b.id);

    // An order made before Phase 14: its id's bits point at bucket 5 (shard 0), but it belongs to b (shard 1).
    const legacy = newOrderId(5);
    await s1.query(`INSERT INTO orders (id, user_id, status, total_cents) VALUES (?, ?, 'pending_payment', 500)`, [legacy, b.id]);
    expect((await http(app).get(`/internal/orders/${legacy}`).set('X-Service-Token', SERVICE_TOKEN).expect(200)).body.userId).toBe(b.id);
    // Changes go to where it really is, behind its real bucket's fence.
    expect(await app.get(OrderLifecycle).cancelIfUnpaid(legacy)).toBe(true);
    expect((await s1.query('SELECT status FROM orders WHERE id = ?', [legacy]))[0].status).toBe('cancelled');
  });

  it("a payment settles the order on its own shard", async () => {
    const ob = (await checkout(b).expect(201)).body.id as string;
    const lifecycle = app.get(OrderLifecycle);
    expect(await lifecycle.inOrderTransaction(ob, (m) => lifecycle.markPaid(ob, 'pay_test_1', m))).toBe('paid');
    expect((await s1.query('SELECT status, payment_id AS p FROM orders WHERE id = ?', [ob]))[0]).toEqual({ status: 'paid', p: 'pay_test_1' });
    expect(await lifecycle.inOrderTransaction(ob, (m) => lifecycle.markPaid(ob, 'pay_test_1', m))).toBe('already_paid');
  });

  it('admin list: every shard asked, merged newest first, pages line up; stats add up', async () => {
    for (let i = 0; i < 3; i++) {
      await checkout(a).expect(201);
      await checkout(b).expect(201);
    }
    const all = [
      ...(await s0.query('SELECT id FROM orders')),
      ...(await s1.query('SELECT id FROM orders')),
    ].map((r: { id: string }) => r.id).sort().reverse();

    const paged: string[] = [];
    let before: string | null = null;
    do {
      const res = await http(app)
        .get('/admin/orders')
        .query({ limit: 4, ...(before && { before }) })
        .set(bearer(admin))
        .expect(200);
      expect(res.body.unavailableShards).toEqual([]);
      paged.push(...res.body.items.map((o: { id: string }) => o.id));
      before = res.body.nextBefore;
    } while (before);
    expect(paged).toEqual(all);

    const stats = (await http(app).get('/admin/orders/stats').set(bearer(admin)).expect(200)).body;
    const counted = Object.values(stats.byStatus as Record<string, { orders: number }>).reduce((s, x) => s + x.orders, 0);
    expect(counted).toBe(all.length);
  });

  it("shard 1 down: its customers get 503, shard 0's customers carry on, admin pages say what is missing", async () => {
    // Same map, but shard 1's address leads nowhere.
    const broken = await startApp('fastify', { ...SHARDED_ENV, ORDER_SHARDS: '127.0.0.1:1/scalecart_tshard_orders_1' });
    try {
      const res = await http(broken).post('/checkout').set(bearer(b)).set('Idempotency-Key', randomUUID()).send({ buyNow: { productId, quantity: 1 } });
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('shard_unavailable');
      expect((await http(broken).get('/orders').set(bearer(b))).status).toBe(503);

      await http(broken).post('/checkout').set(bearer(a)).set('Idempotency-Key', randomUUID()).send({ buyNow: { productId, quantity: 1 } }).expect(201);
      await http(broken).get('/orders').set(bearer(a)).expect(200);

      const list = await http(broken).get('/admin/orders').set(bearer(admin)).expect(200);
      expect(list.body.unavailableShards).toEqual([1]);
      expect((await http(broken).get('/admin/orders/stats').set(bearer(admin)).expect(200)).body.unavailableShards).toEqual([1]);
      // The stale-stock cleanup must NOT read "no order" when a shard can't answer (it would release real orders' stock).
      await expect(broken.get(OrderLifecycle).statuses([newOrderId(40)])).rejects.toThrow();
    } finally {
      await broken.close();
    }
  });

  it('shard 1 slow (its tables locked): reads stop waiting after SHARD_READ_TIMEOUT_MS instead of hanging', async () => {
    const slow = await startApp('fastify', { ...SHARDED_ENV, SHARD_READ_TIMEOUT_MS: '500' });
    await eventually(async () => slow.get(OrderShards).connected().length === 2);
    await checkout(a).expect(201); // something on shard 0 to list
    // LOCK TABLES … WRITE blocks every other session's reads of these tables: a shard that answers nothing.
    const locker = s1.createQueryRunner();
    await locker.connect();
    await locker.query('LOCK TABLES orders WRITE, order_items WRITE');
    try {
      const started = performance.now();
      const list = await http(slow).get('/admin/orders').set(bearer(admin)).expect(200);
      expect(list.body.unavailableShards).toEqual([1]);
      expect(list.body.items.length).toBeGreaterThan(0); // shard 0's orders
      expect((await http(slow).get('/admin/orders/stats').set(bearer(admin)).expect(200)).body.unavailableShards).toEqual([1]);
      const mine = await http(slow).get('/orders').set(bearer(b));
      expect(mine.status).toBe(503);
      expect(mine.body.reason).toBe('slow');
      await http(slow).get('/orders').set(bearer(a)).expect(200);
      // Three slow answers, each after ~0.5 s: nowhere near "until the client gives up".
      expect(performance.now() - started).toBeLessThan(4_000);
    } finally {
      await locker.query('UNLOCK TABLES');
      await locker.release();
      await slow.close();
    }
  });

  it("shard 1 keeps failing: its breaker opens, its customers get 503 at once (checkout too), and it closes when shard 1 is back", async () => {
    const slow = await startApp('fastify', { ...SHARDED_ENV, SHARD_READ_TIMEOUT_MS: '300' });
    await eventually(async () => slow.get(OrderShards).connected().length === 2);
    const locker = s1.createQueryRunner();
    await locker.connect();
    await locker.query('LOCK TABLES orders WRITE, order_items WRITE');
    let unlocked = false;
    try {
      for (let i = 0; i < SHARD_BREAKER_FAILURES; i++) expect((await http(slow).get('/orders').set(bearer(b))).body.reason).toBe('slow');
      const t0 = performance.now();
      const read = await http(slow).get('/orders').set(bearer(b));
      expect([read.status, read.body.reason]).toEqual([503, 'circuit_open']);
      const buy = await http(slow).post('/checkout').set(bearer(b)).set('Idempotency-Key', randomUUID()).send({ buyNow: { productId, quantity: 1 } });
      expect([buy.status, buy.body.reason]).toEqual([503, 'circuit_open']);
      expect(performance.now() - t0).toBeLessThan(250); // refused, not waited for
      await http(slow).get('/orders').set(bearer(a)).expect(200); // shard 0 has its own breaker

      await locker.query('UNLOCK TABLES');
      unlocked = true;
      await sleep(SHARD_BREAKER_OPEN_MS);
      await http(slow).get('/orders').set(bearer(b)).expect(200); // the trial call works → closed
      await http(slow).post('/checkout').set(bearer(b)).set('Idempotency-Key', randomUUID()).send({ buyNow: { productId, quantity: 1 } }).expect(201);
    } finally {
      if (!unlocked) await locker.query('UNLOCK TABLES');
      await locker.release();
      await slow.close();
    }
  });

  it('a write already inside its transaction when a move starts is waited for, and lands in the copy (the fence)', async () => {
    // A customer on shard 1 in another bucket than b's (b's bucket moves in the next test).
    let c = await customerOn(1);
    while (bucketOfUser(c.id) === bucketOfUser(b.id)) c = await customerOn(1);
    const bucket = bucketOfUser(c.id);

    // A slow checkout: it passed the fence and wrote its order, but hasn't committed yet.
    const slow = s1.createQueryRunner();
    await slow.connect();
    await slow.startTransaction();
    const orderId = newOrderId(bucket);
    await shards.fence(slow.manager, bucket);
    await slow.query(`INSERT INTO orders (id, user_id, status, total_cents) VALUES (?, ?, 'pending_payment', 500)`, [orderId, c.id]);

    let finished = false;
    const move = moveBucket([s0, s1], bucket, 0, { settleMs: 300 }).finally(() => (finished = true));
    await sleep(1_500);
    expect(finished).toBe(false); // the freeze waits for the open write

    await slow.commitTransaction();
    await slow.release();
    await move;
    expect([await ordersOn(s0, orderId), await ordersOn(s1, orderId)]).toEqual([1, 0]);
    // A process with an old map that still writes this bucket on shard 1 is turned away for good.
    await expect(s1.transaction((m) => shards.fence(m, bucket))).rejects.toThrow(/moved/);
  });

  it('moving a bucket while its customer keeps checking out: every order ends up exactly once, on the new shard', async () => {
    const bucket = bucketOfUser(b.id);
    expect(shards.shardOfBucket(bucket)).toBe(1);

    let done = false;
    let refused = 0;
    const placed: string[] = [];
    /** Retries 503s (bucket moving) with the same key, like a well-behaved client. */
    const buy = async () => {
      const key = randomUUID();
      for (let attempt = 0; attempt < 100; attempt++) {
        const res = await checkout(b, key);
        if (res.status === 201) return res.body.id as string;
        if (res.status !== 503 && res.status !== 409) throw new Error(`checkout ${res.status}: ${JSON.stringify(res.body)}`);
        refused++;
        await sleep(100);
      }
      throw new Error('checkout never succeeded');
    };
    const writers = Array.from({ length: 4 }, async () => {
      while (!done) placed.push(await buy());
    });

    await sleep(300); // some orders before the move starts
    const moved = await moveBucket([s0, s1], bucket, 0, { settleMs: 1_200 });
    await sleep(300); // and some after
    done = true;
    await Promise.all(writers);

    expect(moved.from).toBe(1);
    expect(placed.length).toBeGreaterThan(5);
    expect(moved.orders).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0); // the freeze was felt (and retried), not skipped
    // Every order placed is on shard 0 exactly once, none left on shard 1.
    const on0 = new Set((await s0.query('SELECT id FROM orders WHERE user_id = ?', [b.id])).map((r: { id: string }) => r.id));
    expect(placed.filter((id) => !on0.has(id))).toEqual([]);
    expect(await rows(s1, 'SELECT COUNT(*) AS n FROM orders WHERE bucket = ?', [bucket])).toBe(0);
    expect(await rows(s1, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE bucket = ?', [bucket])).toBe(0);
    expect(Number((await s1.query('SELECT frozen FROM bucket_fence WHERE bucket = ?', [bucket]))[0].frozen)).toBe(1);

    // The app follows the map: "My orders" and new checkouts use shard 0 now.
    await eventually(async () => shards.shardOfBucket(bucket) === 0);
    const mine = (await http(app).get('/orders').query({ limit: 100 }).set(bearer(b)).expect(200)).body.items.map((o: { id: string }) => o.id);
    expect(mine).toEqual(expect.arrayContaining(placed.slice(-20)));
    const after = (await checkout(b).expect(201)).body.id as string;
    expect(await ordersOn(s0, after)).toBe(1);
  });

  it("a key still 'in progress' when its bucket moves is not copied: the customer's retry isn't stuck behind it", async () => {
    // E18d: a checkout claimed its key, then the move froze the bucket and copied the key as 'in_progress'; the
    // checkout's order step was refused (fence) and it deleted its key on the OLD shard only. The retry found the copy
    // on the new shard: 409 "still in progress" for 30 s. Once frozen, an in-progress key on the old shard can never
    // complete there, so only completed keys move.
    let c: TestUser;
    do c = await registerUser(app);
    while (shards.shardOfBucket(bucketOfUser(c.id)) !== 1);
    const bucket = bucketOfUser(c.id);
    const key = randomUUID();
    await s1.query(
      `INSERT INTO idempotency_keys (user_id, idem_key, request_hash, order_id, status, claimed_at) VALUES (?, ?, ?, ?, 'in_progress', NOW(3))`,
      [c.id, key, 'x'.repeat(64), newOrderId(bucket)],
    );
    const done = (await checkout(c).expect(201)).body.id as string; // a completed key, which must move

    await moveBucket([s0, s1], bucket, 0, { settleMs: 1_200 });
    await eventually(async () => shards.shardOfBucket(bucket) === 0);

    expect(await rows(s0, 'SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = ? AND idem_key = ?', [c.id, key])).toBe(0);
    expect(await ordersOn(s0, done)).toBe(1);
    expect(await rows(s0, "SELECT COUNT(*) AS n FROM idempotency_keys WHERE user_id = ? AND status = 'completed'", [c.id])).toBe(1);
    const retry = (await checkout(c, key).expect(201)).body.id as string;
    expect(await ordersOn(s0, retry)).toBe(1);
  });
});
