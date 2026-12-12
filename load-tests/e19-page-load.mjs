// E19a: how long the shop's home page takes for a NEW visitor far from our servers, without and with the CDN edge.
//
//   node load-tests/e19-page-load.mjs [rounds=5] [warmVisits=5]
//
// A visitor is modelled like a browser over HTTP/1.1: fresh connections (at most 6 per site), then
//   1. the page (/shop/ = index.html)          2. its JS and CSS (in parallel)
//   3. the product list the page asks for       4. the photos of the first IMAGES products (in parallel, 640 px)
// Simplified: no route chunks, fonts or favicon; no TLS (a real CDN also saves the TLS handshakes, not measured here).
//
// Each round: restart cdn-edge (empty cache) → 1 visit through the edge (cold: the first visitor in the region) →
// `warmVisits` more through the edge (warm) → `warmVisits` through far-origin (no CDN, same distance).
// Writes one JSON line per visit to load-tests/results/e19a-page-load.jsonl and prints medians.
import { execSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ROUNDS = Number(process.argv[2] ?? 5);
const WARM = Number(process.argv[3] ?? 5);
const IMAGES = Number(process.env.IMAGES ?? 8); // a desktop grid shows ~2 rows of 4 above the fold (lazy loading)
const EDGE = process.env.EDGE_URL ?? 'http://localhost:8098';
const FAR = process.env.FAR_URL ?? 'http://localhost:8097';
const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(ROOT, 'load-tests/results/e19a-page-load.jsonl');
mkdirSync(resolve(ROOT, 'load-tests/results'), { recursive: true });

async function visit(base) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  const requests = [];
  const t0 = performance.now();
  const get = (path) =>
    new Promise((ok, fail) => {
      const started = performance.now();
      http
        .get(base + path, { agent }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            requests.push({ path, status: res.statusCode, cache: res.headers['x-cache-status'] ?? null, ms: performance.now() - started, bytes: body.length });
            ok({ status: res.statusCode, body });
          });
        })
        .on('error', fail);
    });

  const html = await get('/shop/');
  const htmlMs = performance.now() - t0;
  const assets = [...html.body.toString().matchAll(/(?:src|href)="(\/shop\/assets\/[^"]+)"/g)].map((m) => m[1]);
  await Promise.all(assets.map(get));
  const assetsMs = performance.now() - t0;
  const list = await get('/products?limit=20');
  const dataMs = performance.now() - t0;
  const items = JSON.parse(list.body.toString()).items.filter((p) => p.imageVersion);
  await Promise.all(items.slice(0, IMAGES).map((p) => get(`/media/products/${p.id}/${p.imageVersion}/640.webp`)));
  const totalMs = performance.now() - t0;
  agent.destroy();
  const bad = requests.filter((r) => r.status !== 200);
  return {
    htmlMs: Math.round(htmlMs),
    assetsMs: Math.round(assetsMs),
    dataMs: Math.round(dataMs),
    totalMs: Math.round(totalMs),
    requests: requests.length,
    kb: Math.round(requests.reduce((s, r) => s + r.bytes, 0) / 1024),
    errors: bad.length,
    cache: requests.reduce((m, r) => ((m[r.cache ?? 'none'] = (m[r.cache ?? 'none'] ?? 0) + 1), m), {}),
  };
}

async function restartEdge() {
  execSync('docker compose restart cdn-edge', { cwd: ROOT, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      await new Promise((ok, fail) => http.get(`${EDGE}/static-ok-edge-probe`, (r) => (r.resume(), ok())).on('error', fail));
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error('edge did not come back');
}

const results = { cold: [], warm: [], far: [] };
const record = (mode, round, r) => {
  results[mode].push(r);
  appendFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), mode, round, ...r }) + '\n');
  console.log(`${mode.padEnd(4)} round ${round}: total ${r.totalMs} ms (html ${r.htmlMs}, js/css ${r.assetsMs}, data ${r.dataMs}) ${r.requests} req ${r.kb} KB errors ${r.errors} ${JSON.stringify(r.cache)}`);
};

for (let round = 1; round <= ROUNDS; round++) {
  await restartEdge();
  await sleep(500);
  record('cold', round, await visit(EDGE));
  for (let i = 0; i < WARM; i++) record('warm', round, await visit(EDGE));
  for (let i = 0; i < WARM; i++) record('far', round, await visit(FAR));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : Math.round((s[s.length / 2 - 1] + s[s.length / 2]) / 2);
};
console.log('\nmedians (ms)          total   html  js/css   data   n');
for (const [mode, label] of [['far', 'no CDN (far-origin)'], ['cold', 'CDN, empty cache'], ['warm', 'CDN, warm cache']]) {
  const r = results[mode];
  console.log(
    `${label.padEnd(20)} ${String(median(r.map((x) => x.totalMs))).padStart(6)} ${String(median(r.map((x) => x.htmlMs))).padStart(6)} ` +
      `${String(median(r.map((x) => x.assetsMs))).padStart(7)} ${String(median(r.map((x) => x.dataMs))).padStart(6)} ${String(r.length).padStart(3)}`,
  );
}
