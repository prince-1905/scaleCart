// Phase 15: checks the CDN edge's rules against the running Compose stack (http://localhost:8098 → origin):
//   node infra/edge/check-edge.mjs
// Makes customer tokens with identity's key from the repo-root .env (never printed). Exits 1 if any check fails.
import { createSign, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');
const env = Object.fromEntries(
  readFileSync(resolve(ROOT, '.env'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const EDGE = process.env.EDGE_URL ?? 'http://localhost:8098';

const b64url = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const KEY = Buffer.from(env.IDENTITY_SIGNING_KEY ?? '', 'base64').toString();
function token(sub) {
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64url({ alg: 'RS256', typ: 'JWT', kid: env.IDENTITY_SIGNING_KEY_ID })}.${b64url({
    sub,
    iss: 'scalecart',
    aud: 'scalecart-api',
    role: 'customer',
    email: `edge-check-${sub}@scalecart.local`,
    iat: now,
    exp: now + 300,
  })}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(KEY).toString('base64url')}`;
}

async function get(path, auth) {
  const res = await fetch(EDGE + path, { headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  const body = await res.text();
  return { status: res.status, cache: res.headers.get('x-cache-status'), cc: res.headers.get('cache-control'), body };
}

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (${detail})`}`);
  if (!ok) failed++;
}

// A URL nobody asked for before = a key the edge has never seen (a random, valid `after` cursor; unknown query fields
// would be refused by the API).
const fresh = () => `/products?limit=3&after=${1_000_000_000 + Math.floor(Math.random() * 1_000_000_000)}`;

{
  const path = fresh();
  const first = await get(path);
  const second = await get(path);
  check('a public product read: first MISS, then HIT', first.cache === 'MISS' && second.cache === 'HIT', `${first.cache} → ${second.cache}`);
}
{
  // Layer 2 (the edge's own rule): a request with a login token never comes from, nor goes into, the cache.
  const path = fresh();
  const shopper = token(randomUUID());
  const withToken = await get(path, shopper);
  const anonymous = await get(path);
  const withTokenAgain = await get(path, shopper);
  check(
    'a request with a token is passed through (BYPASS), not stored: the next anonymous one is a MISS',
    withToken.cache === 'BYPASS' && anonymous.cache === 'MISS' && withTokenAgain.cache === 'BYPASS',
    `${withToken.cache}, ${anonymous.cache}, ${withTokenAgain.cache}`,
  );
}
{
  // Layer 1 (the origin's private, no-store) together with layer 2: one shopper's cart is never served to another.
  const alice = token(randomUUID());
  const bob = token(randomUUID());
  const a = await get('/cart', alice);
  const b = await get('/cart', bob);
  check(
    "a shopper's cart is private and never cached",
    a.status === 200 && a.cc === 'private, no-store' && a.cache !== 'HIT' && b.cache !== 'HIT',
    `status ${a.status}, cc ${a.cc}, cache ${a.cache}/${b.cache}`,
  );
  const noToken1 = await get('/cart');
  const noToken2 = await get('/cart');
  check('a refused request (401) is not cached', noToken1.status === 401 && noToken2.cache !== 'HIT', `${noToken1.status} ${noToken2.cache}`);
}
{
  const missing = `/products/9${Date.now() % 100000000}`;
  await get(missing);
  const again = await get(missing);
  check('a 404 is not cached (errors never come from the edge)', again.status === 404 && again.cache !== 'HIT', `${again.status} ${again.cache}`);
}
{
  const [product] = JSON.parse((await get('/products/search?category=footwear&limit=1')).body);
  if (!product?.imageVersion) {
    check('a product photo is cached', false, 'no footwear product with a photo: run dist/seed-images.js');
  } else {
    // A width nobody asked for yet on this edge is not guaranteed; check HIT on the second request.
    const url = `/media/products/${product.id}/${product.imageVersion}/320.webp`;
    await get(url);
    const second = await get(url);
    check('a product photo is cached (HIT on the second request)', second.cache === 'HIT' && second.status === 200, `${second.status} ${second.cache}`);
    const bad = await get(`/media/products/${product.id}/${product.imageVersion}/0320.webp`);
    check('a photo size that is not on the list is refused (400), not resized', bad.status === 400, `${bad.status}`);
  }
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall edge checks passed');
process.exit(failed ? 1 : 0);
