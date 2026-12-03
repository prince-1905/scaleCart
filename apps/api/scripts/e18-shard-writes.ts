/**
 * E18a — do two orders servers take more checkouts per second than one?
 *
 * Runs exactly what a sharded checkout does in the orders database, nothing else (no HTTP, catalog, stock or cart):
 *   tx 1: fence check + INSERT idempotency key (the claim)
 *   tx 2: fence check + INSERT order + 2 order lines + outbox event + UPDATE key → completed
 * as fast as CONCURRENCY workers can, for SECONDS, for customers spread over all 64 buckets.
 *
 *   node scripts/e18-shard-writes.ts one [seconds=30] [concurrency=64]   every bucket on mysql (shard 0)
 *   node scripts/e18-shard-writes.ts two [seconds=30] [concurrency=64]   buckets 0-31 on mysql, 32-63 on mysql-orders-1
 *
 * Own databases (scalecart_e18_orders on both servers), so the shop's orders are never touched. Both servers have the
 * same limits in docker-compose.yml (2 CPUs, 1 GB). Prints throughput, latency and the servers' CPU during the run.
 * Needs `npm run build` (imports dist/) and `docker compose up -d mysql mysql-orders-1`. Reads .env at the repo root.
 *
 * Better: run it INSIDE the Docker network, so Docker Desktop's port forwarder isn't in the way (no CPU column then;
 * sample `docker stats` from the host):
 *   docker compose run --rm -T -v ./apps/api/scripts:/app/scripts -e E18_HOSTS=mysql:3306,mysql-orders-1:3306 migrate  *     node scripts/e18-shard-writes.ts two
 */
import { execFile } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { DataSource } from 'typeorm';
import { loadDbConfig } from '../dist/config/env.js';
import { bucketOfUser, newOrderId } from '../dist/orders/shards/buckets.js';
import { shardDataSourceOptions } from '../dist/orders/shards/shard-sources.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const envFile = resolve(ROOT, '.env');
const env: Record<string, string> = !existsSync(envFile) ? { ...process.env } as Record<string, string> : Object.fromEntries(
  readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const MODE = process.argv[2];
if (MODE !== 'one' && MODE !== 'two') {
  console.error('usage: node scripts/e18-shard-writes.ts one|two [seconds=30] [concurrency=64]');
  process.exit(2);
}
const SECONDS = Number(process.argv[3] ?? 30);
const CONCURRENCY = Number(process.argv[4] ?? 64);
const DATABASE = 'scalecart_e18_orders';
const hosts = process.env.E18_HOSTS?.split(',').map((h) => h.split(':'));
const SERVERS = [
  { name: 'mysql', container: 'scalecart-mysql-1', host: hosts?.[0][0] ?? '127.0.0.1', port: Number(hosts?.[0][1] ?? env.MYSQL_PORT ?? 3307) },
  { name: 'mysql-orders-1', container: 'scalecart-mysql-orders-1-1', host: hosts?.[1][0] ?? '127.0.0.1', port: Number(hosts?.[1][1] ?? env.MYSQL_ORDERS_1_PORT ?? 3309) },
];

const db = loadDbConfig({ DB_HOST: SERVERS[0].host, DB_PORT: String(SERVERS[0].port), DB_PASSWORD: env.DB_PASSWORD, DB_POOL_SIZE: String(CONCURRENCY) });

// Fresh databases on both servers, with the orders schema (all migrations, Phase 14 included).
const shards: DataSource[] = [];
for (const server of SERVERS) {
  const admin = await createConnection({ host: server.host, port: server.port, user: db.user, password: db.password });
  await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.end();
  const ds = new DataSource(shardDataSourceOptions(db, { host: server.host, port: server.port, database: DATABASE }, CONCURRENCY));
  await ds.initialize();
  await ds.runMigrations();
  shards.push(ds);
}

const users = Array.from({ length: 2_000 }, () => {
  const id = randomUUID();
  const bucket = bucketOfUser(id);
  return { id, bucket, shard: MODE === 'two' && bucket >= 32 ? 1 : 0 };
});

const fence = async (m: { query: DataSource['query'] }, bucket: number) => {
  const [row] = await m.query('SELECT frozen FROM bucket_fence WHERE bucket = ? FOR SHARE', [bucket]);
  if (!row || row.frozen) throw new Error('bucket moving');
};

async function checkoutWrites(user: (typeof users)[number]) {
  const ds = shards[user.shard];
  const key = randomUUID();
  const orderId = newOrderId(user.bucket);
  await ds.transaction(async (m) => {
    await fence(m, user.bucket);
    await m.query(
      `INSERT INTO idempotency_keys (user_id, idem_key, request_hash, order_id, status, claimed_at) VALUES (?, ?, ?, ?, 'in_progress', NOW(3))`,
      [user.id, key, randomBytes(32).toString('hex'), orderId],
    );
  });
  const items = [
    { productId: 1 + Math.floor(Math.random() * 1000), sku: 'SKU-A', name: 'E18 item A', unitPriceCents: 1999, quantity: 1 },
    { productId: 2000 + Math.floor(Math.random() * 1000), sku: 'SKU-B', name: 'E18 item B', unitPriceCents: 500, quantity: 2 },
  ];
  const order = { id: orderId, status: 'pending_payment', totalCents: 2999, items, createdAt: new Date().toISOString() };
  await ds.transaction(async (m) => {
    await fence(m, user.bucket);
    await m.query(`INSERT INTO orders (id, user_id, status, total_cents) VALUES (?, ?, 'pending_payment', 2999)`, [orderId, user.id]);
    await m.query('INSERT INTO order_items (order_id, product_id, sku, name, unit_price_cents, quantity) VALUES ?', [
      items.map((i) => [orderId, i.productId, i.sku, i.name, i.unitPriceCents, i.quantity]),
    ]);
    await m.query('INSERT INTO outbox (id, event_type, aggregate_id, payload) VALUES (?, ?, ?, ?)', [
      randomUUID(),
      'order.created',
      orderId,
      JSON.stringify({ schemaVersion: 1, orderId, userId: user.id, email: `e18-${user.id}@test.local`, ...order }),
    ]);
    await m.query(`UPDATE idempotency_keys SET status = 'completed', response_body = ? WHERE user_id = ? AND idem_key = ?`, [
      JSON.stringify(order),
      user.id,
      key,
    ]);
  });
}

/** CPU % of both MySQL containers, sampled once in the middle of the run. */
async function cpu(): Promise<Record<string, string>> {
  const { stdout } = await promisify(execFile)('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}', ...SERVERS.map((s) => s.container)]);
  return Object.fromEntries(stdout.trim().split('\n').map((l) => l.trim().split(' ')));
}

const latencies: number[] = [];
const perShard = [0, 0];
let errors = 0;
const warmupEnd = Date.now() + 3_000;
const end = warmupEnd + SECONDS * 1000;
const cpuSample = new Promise<Record<string, string>>((r) => setTimeout(() => cpu().then(r, () => r({})), 3_000 + (SECONDS * 1000) / 2));

await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (Date.now() < end) {
      const user = users[Math.floor(Math.random() * users.length)];
      const t0 = performance.now();
      try {
        await checkoutWrites(user);
      } catch {
        errors++;
        continue;
      }
      if (Date.now() >= warmupEnd) {
        latencies.push(performance.now() - t0);
        perShard[user.shard]++;
      }
    }
  }),
);

latencies.sort((x, y) => x - y);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))].toFixed(1);
console.log(
  JSON.stringify({
    mode: MODE,
    seconds: SECONDS,
    concurrency: CONCURRENCY,
    checkoutsPerSecond: Math.round(latencies.length / SECONDS),
    perShard,
    errors,
    latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99) },
    cpu: await cpuSample,
  }),
);
await Promise.all(shards.map((s) => s.destroy()));
