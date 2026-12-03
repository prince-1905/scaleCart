/**
 * E18b/c/d — the shop under steady traffic while something happens to the orders shards.
 *
 * Traffic (via NGINX :8088), from 40 logged-in customers, each in the "low" half (buckets 0-31, shard 0) or the
 * "high" half (buckets 32-63, shard 1) when the run starts:
 *   checkout  CHECKOUT_RATE/s (default 20)  "Buy now" of 1 unit of one of PRODUCTS (20) products made for this run. A 503 is retried with
 *                                           the SAME Idempotency-Key after 1 s (up to 15 times), like a careful client.
 *   history   10/s                          "My orders" (one shard)
 *   admin     2/s                           admin order list (every shard, merged)
 *
 *   node load-tests/e18-shard-ops.mjs down   stop mysql-orders-1 for 30 s, then start it            (E18c)
 *   node load-tests/e18-shard-ops.mjs slow   shard 1 limited to SLOW_CPUS (default 0.2) for 30 s       (E18b)
 *   node load-tests/e18-shard-ops.mjs move   move buckets 32-39 to shard 0 and back, under traffic   (E18d)
 *
 * At the end: every order the shop answered 201 for is looked up in both shard databases: each must exist exactly
 * once (lost = 0, duplicated = 0). Run with RATE_LIMIT_ENABLED=false on api + identity (one IP, many requests).
 */
import { exec } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(resolve(ROOT, 'apps/api/package.json'));
const { createConnection } = require('mysql2/promise');
const BASE = 'http://localhost:8088';
const mode = process.argv[2];
if (!['down', 'slow', 'move'].includes(mode)) {
  console.error('usage: node load-tests/e18-shard-ops.mjs <down|slow|move>');
  process.exit(2);
}
const CHECKOUT_RATE = Number(process.env.CHECKOUT_RATE ?? 20);
const SLOW_CPUS = process.env.SLOW_CPUS ?? '0.2';
const PRODUCTS = Number(process.env.PRODUCTS ?? 20);
const env = Object.fromEntries(
  readFileSync(resolve(ROOT, '.env'), 'utf8').split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const t0 = performance.now();
const at = () => (performance.now() - t0) / 1000;
const log = (...a) => console.log(`${at().toFixed(1).padStart(6)} s  ${new Date().toISOString().slice(11, 23)}`, ...a);
const sh = (cmd) =>
  new Promise((ok, fail) => exec(cmd, { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => (err ? fail(err) : ok(`${stdout}${stderr}`.trim()))));
const bucketOf = (token) => parseInt(createHash('sha256').update(JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub).digest('hex').slice(0, 8), 16) % 64;
const post = (path, token, body, headers = {}) =>
  fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });

// ── setup: customers of both halves, the lab admin, a product with plenty of stock
const users = [];
for (let n = 100; users.length < 40 && n < 600; n++) {
  const r = await post('/auth/login', null, { email: `loadtest+${n}@scalecart.local`, password: env.SEED_USER_PASSWORD });
  const token = r.ok ? (await r.json()).accessToken : null;
  if (token) users.push({ token, half: bucketOf(token) < 32 ? 'low' : 'high', bucket: bucketOf(token) });
}
const admin = (await (await post('/auth/login', null, { email: 'e15-admin@scalecart.local', password: env.LAB_ADMIN_PASSWORD })).json()).accessToken;
// Several products: with one, every checkout queues on ONE stock row on the main server (the E3e/E6 hot row), and that,
// not the orders shards, decides the latency (seen in the first E18b runs).
const products = [];
for (let i = 0; i < PRODUCTS; i++) {
  const product = await (await post('/products', admin, { sku: `E18-${Date.now()}-${i}`, name: `E18 shard test item ${i}`, priceCents: 100, description: 'E18' })).json();
  await fetch(`${BASE}/inventory/${product.id}`, { method: 'PUT', headers: { 'content-type': 'application/json', authorization: `Bearer ${admin}` }, body: JSON.stringify({ available: 1_000_000 }) });
  products.push(product.id);
}
log(`products ${products[0]}..${products.at(-1)}; customers low=${users.filter((u) => u.half === 'low').length} high=${users.filter((u) => u.half === 'high').length}`);

// ── traffic
const answers = [];
const createdIds = [];
let phase = 'before';
const phases = [];
const mark = (name) => {
  phase = name;
  phases.push([name, at()]);
  log(`── ${name}`);
};
const pick = (n) => users[n % users.length];
let sent = 0;

async function checkout() {
  const n = sent++;
  const u = pick(n);
  const productId = products[n % products.length];
  const p = phase;
  const key = randomUUID();
  const s = performance.now();
  let retries = 0;
  const codes = [];
  for (let attempt = 1; attempt <= 15; attempt++) {
    let status = 0;
    try {
      const res = await post('/checkout', u.token, { buyNow: { productId, quantity: 1 } }, { 'idempotency-key': key });
      status = res.status;
      const body = await res.json().catch(() => ({}));
      if (status === 201) {
        createdIds.push(body.id);
        answers.push({ phase: p, kind: 'checkout', half: u.half, status, ms: performance.now() - s, retries, codes });
        return;
      }
    } catch {
      status = 0;
    }
    if (status !== 503 && status !== 409 && status !== 0) {
      answers.push({ phase: p, kind: 'checkout', half: u.half, status, ms: performance.now() - s, retries, codes });
      return;
    }
    retries++;
    codes.push(status);
    await sleep(1_000);
  }
  answers.push({ phase: p, kind: 'checkout', half: u.half, status: 'gave_up', ms: performance.now() - s, retries, codes });
}

async function read(kind) {
  const u = pick(sent++);
  const p = phase;
  const s = performance.now();
  const url = kind === 'history' ? '/orders?limit=20' : '/admin/orders?limit=25';
  try {
    const res = await fetch(`${BASE}${url}`, { headers: { authorization: `Bearer ${kind === 'history' ? u.token : admin}` }, signal: AbortSignal.timeout(10_000) });
    const body = await res.json().catch(() => ({}));
    const partial = kind === 'admin' && body.unavailableShards?.length > 0;
    answers.push({ phase: p, kind, half: kind === 'history' ? u.half : 'all', status: partial ? 'partial' : res.status, ms: performance.now() - s });
  } catch {
    answers.push({ phase: p, kind, half: kind === 'history' ? u.half : 'all', status: 0, ms: performance.now() - s });
  }
}

let running = true;
const inflight = new Set();
const fire = (promise) => {
  inflight.add(promise);
  promise.finally(() => inflight.delete(promise));
};
async function traffic() {
  // Every 10 ms: checkouts at CHECKOUT_RATE/s, history 10/s, admin 2/s. Busy-wait free, catch-up on late ticks.
  const start = performance.now();
  const due = { checkout: 0, history: 0, admin: 0 };
  const rates = { checkout: CHECKOUT_RATE, history: 10, admin: 2 };
  while (running) {
    const elapsed = (performance.now() - start) / 1000;
    for (const k of Object.keys(rates)) {
      while (due[k] < elapsed * rates[k]) {
        due[k]++;
        fire(k === 'checkout' ? checkout() : read(k));
      }
    }
    await sleep(10);
  }
}

// ── the experiment
const since = new Date().toISOString();
mark('before');
const flow = traffic();
await sleep(20_000);
const moves = [];
if (mode === 'down') {
  mark('shard 1 stopped');
  await sh('docker compose stop mysql-orders-1');
  await sleep(30_000);
  mark('shard 1 starting');
  await sh('docker compose start mysql-orders-1');
  await sleep(30_000);
} else if (mode === 'slow') {
  mark(`shard 1 slow (${SLOW_CPUS} CPU)`);
  await sh(`docker update --cpus ${SLOW_CPUS} scalecart-mysql-orders-1-1`);
  await sleep(30_000);
  mark('shard 1 back to 2 CPUs');
  await sh('docker update --cpus 2 scalecart-mysql-orders-1-1');
  await sleep(20_000);
} else {
  mark('moving buckets 32-39 to shard 0');
  moves.push(await sh('docker compose run --rm -T migrate node dist/move-bucket.js --buckets 32-39 --to 0'));
  mark('moving them back to shard 1');
  moves.push(await sh('docker compose run --rm -T migrate node dist/move-bucket.js --buckets 32-39 --to 1'));
  mark('after');
  await sleep(20_000);
}
running = false;
await flow;
mark('draining');
await Promise.all([...inflight]);

// ── results
const q = (ms, p) => (ms.length ? ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)].toFixed(0) : '-');
console.log('\n| phase | what | half | requests | ok | not ok (status:count) | ok p50 / p95 / max ms |');
console.log('|---|---|---|---|---|---|---|');
for (const [name] of phases.filter(([n]) => n !== 'draining')) {
  for (const kind of ['checkout', 'history', 'admin']) {
    for (const half of kind === 'admin' ? ['all'] : ['low', 'high']) {
      const list = answers.filter((a) => a.phase === name && a.kind === kind && a.half === half);
      if (!list.length) continue;
      const okStatus = kind === 'checkout' ? 201 : 200;
      const ok = list.filter((a) => a.status === okStatus);
      const bad = list.filter((a) => a.status !== okStatus);
      const kinds = Object.entries(Object.groupBy(bad, (a) => a.status)).map(([s, l]) => `${s}:${l.length}`).join(' ');
      const retried = kind === 'checkout' ? list.filter((a) => a.retries > 0).length : 0;
      const retryCodes = Object.entries(Object.groupBy(list.flatMap((a) => a.codes ?? []), (c) => c)).map(([c, l]) => `${c}×${l.length}`).join(' ');
      const ms = ok.map((a) => a.ms).sort((x, y) => x - y);
      console.log(
        `| ${name} | ${kind} | ${half} | ${list.length} | ${ok.length}${retried ? ` (${retried} after retries: ${retryCodes})` : ''} | ${bad.length}${kinds ? ` (${kinds})` : ''} | ${q(ms, 0.5)} / ${q(ms, 0.95)} / ${ms.length ? ms.at(-1).toFixed(0) : '-'} |`,
      );
    }
  }
}

// Every 201 must be exactly one row, on one shard.
const counts = new Map(createdIds.map((id) => [id, 0]));
for (const port of [Number(env.MYSQL_PORT ?? 3307), Number(env.MYSQL_ORDERS_1_PORT ?? 3309)]) {
  const c = await createConnection({ host: '127.0.0.1', port, user: 'scalecart', password: env.DB_PASSWORD, database: 'scalecart_orders' });
  for (let i = 0; i < createdIds.length; i += 1000) {
    const [rows] = await c.query('SELECT id FROM orders WHERE id IN (?)', [createdIds.slice(i, i + 1000)]);
    for (const r of rows) counts.set(r.id, counts.get(r.id) + 1);
  }
  await c.end();
}
const lost = [...counts.values()].filter((n) => n === 0).length;
const duplicated = [...counts.values()].filter((n) => n > 1).length;
console.log(`\norders answered 201: ${createdIds.length}; found exactly once: ${createdIds.length - lost - duplicated}; lost: ${lost}; on two shards: ${duplicated}`);
if (moves.length) console.log('\nmove-bucket summaries:\n' + moves.map((m) => m.split('\n').filter((l) => l.startsWith('moved')).join('')).join('\n'));
if (moves.length) console.log('\nmove-bucket lines:\n' + moves.map((m) => m.split('\n').filter((l) => l.startsWith('{')).join('\n')).join('\n'));
const shopLog = (await sh(`docker compose logs api worker --since ${since}`)).split(/\r?\n/).filter((l) => /shard/i.test(l)).slice(0, 20);
console.log('\nshop log (shard lines):\n' + shopLog.join('\n'));
