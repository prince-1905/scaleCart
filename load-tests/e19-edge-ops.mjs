// E19c–e: the CDN edge under special situations. Needs the lab admin (e15-admin@scalecart.local, LAB_ADMIN_PASSWORD in
// .env) and the API with RATE_LIMIT_ENABLED=false (all requests come from one IP).
//
//   node load-tests/e19-edge-ops.mjs stampede <edge-lock|edge-nolock|far> [n=200]
//       A product gets a brand-new photo; n shoppers ask for it at the same instant (each on its own connection).
//       How many resizes reach the origin, and how long do the shoppers wait?  (edge-nolock recreates cdn-edge with
//       EDGE_CACHE_LOCK=off and puts it back afterwards)
//   node load-tests/e19-edge-ops.mjs freshness [runs=6]
//       Change a product's price; how long until a shopper reading through the edge sees it? (price put back after)
//   node load-tests/e19-edge-ops.mjs outage [downSeconds=40]
//       Shoppers browse through the edge and through far-origin while the API is stopped for downSeconds.
//
// One JSON line per run → load-tests/results/e19-<mode>.jsonl
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = resolve(import.meta.dirname, '..');
const env = Object.fromEntries(
  readFileSync(resolve(ROOT, '.env'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const ORIGIN = 'http://localhost:8088'; // admin calls go straight to the origin
const EDGE = process.env.EDGE_URL ?? 'http://localhost:8098';
const FAR = process.env.FAR_URL ?? 'http://localhost:8097';
const [mode, arg] = process.argv.slice(2);

const dc = (args, extraEnv = {}) =>
  // RATE_LIMIT_ENABLED=false on every call: a compose `up` that recreated the API without it turned the limiter back on
  // (the first E19c runs got 429s).
  execSync(`docker compose ${args}`, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, RATE_LIMIT_ENABLED: 'false', ...extraEnv },
  });
const cpuUsec = () => Number(/usage_usec (\d+)/.exec(dc('exec -T api cat /sys/fs/cgroup/cpu.stat'))[1]);
const resizes = () =>
  Number(
    /media_resizes_total\{result="ok"\} (\d+)/.exec(
      dc(`exec -T api node -e "fetch('http://127.0.0.1:3000/metrics').then(r=>r.text()).then(t=>process.stdout.write(t))"`),
    )?.[1] ?? 0,
  );
const save = (name, row) => {
  appendFileSync(resolve(ROOT, `load-tests/results/e19-${name}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  console.log(JSON.stringify(row));
};
const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]) : null;
};

/** One GET on its own fresh connection (no keep-alive pool): like a separate shopper. */
function getOnce(url, { agent = false, headers = {} } = {}) {
  return new Promise((ok) => {
    const started = performance.now();
    const req = http.get(url, { agent, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        ok({ status: res.statusCode, cache: res.headers['x-cache-status'] ?? 'none', ms: performance.now() - started, body: Buffer.concat(chunks) }),
      );
    });
    req.on('error', (err) => ok({ status: 0, cache: 'error', ms: performance.now() - started, error: err.code }));
    req.setTimeout(30_000, () => req.destroy(new Error('timeout')));
  });
}

async function adminToken() {
  const res = await fetch(`${ORIGIN}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'e15-admin@scalecart.local', password: env.LAB_ADMIN_PASSWORD }),
  });
  const body = await res.json();
  if (!body.accessToken) throw new Error(`lab admin login failed: ${res.status}`);
  return body.accessToken;
}
const admin = (token, method, path, body) =>
  fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
    body: body && JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

async function listedProduct() {
  const items = await (await fetch(`${ORIGIN}/products/search?category=footwear&limit=5`)).json();
  return items[0];
}

async function waitForEdge() {
  for (let i = 0; i < 100; i++) {
    if ((await getOnce(`${EDGE}/products?limit=1`)).status === 200) return;
    await sleep(200);
  }
  throw new Error('edge not answering');
}

if (mode === 'stampede') {
  const variant = arg ?? 'edge-lock';
  const n = Number(process.argv[4] ?? 200);
  if (variant === 'edge-nolock') {
    dc('up -d --no-deps --force-recreate cdn-edge', { EDGE_CACHE_LOCK: 'off' });
    await waitForEdge();
  }
  try {
    const token = await adminToken();
    const product = await listedProduct();
    const set = await admin(token, 'POST', `/products/${product.id}/image`);
    const base = variant === 'far' ? FAR : EDGE;
    const url = `${base}/media/products/${product.id}/${set.body.imageVersion}/1280.webp`;
    // Open the n connections BEFORE the burst (one cheap request each, all at once): n brand-new connections in the same
    // instant are refused by Docker Desktop's port forwarder (status 0 in the first E19c runs), which is not what we
    // measure here.
    const agent = new http.Agent({ keepAlive: true, maxSockets: n, maxFreeSockets: n });
    const warm = await Promise.all(Array.from({ length: n }, () => getOnce(`${base}/products?limit=1`, { agent })));
    const notOk = warm.filter((r) => r.status !== 200).length;
    if (notOk) throw new Error(`could not open ${n} connections (${notOk} failed)`);
    await sleep(500);
    const r0 = resizes();
    const c0 = cpuUsec();
    const t0 = performance.now();
    const results = await Promise.all(Array.from({ length: n }, () => getOnce(url, { agent })));
    agent.destroy();
    const wallMs = performance.now() - t0;
    await sleep(1000); // let late resizes finish before reading the counter
    const ms = results.map((r) => r.ms);
    save('stampede', {
      variant,
      n,
      product: product.id,
      version: set.body.imageVersion,
      ok: results.filter((r) => r.status === 200).length,
      statuses: results.reduce((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {}),
      cache: results.reduce((m, r) => ((m[r.cache] = (m[r.cache] ?? 0) + 1), m), {}),
      originResizes: resizes() - r0,
      originCpuSeconds: +((cpuUsec() - c0) / 1e6).toFixed(2),
      p50: pct(ms, 50),
      p95: pct(ms, 95),
      max: Math.round(Math.max(...ms)),
      wallMs: Math.round(wallMs),
    });
  } finally {
    if (variant === 'edge-nolock') {
      dc('up -d --no-deps --force-recreate cdn-edge', { EDGE_CACHE_LOCK: 'on' });
      await waitForEdge();
    }
  }
} else if (mode === 'freshness') {
  const runs = Number(arg ?? 6);
  const token = await adminToken();
  const product = await listedProduct();
  const original = product.priceCents;
  const path = `/products/${product.id}`;
  try {
    for (let run = 1; run <= runs; run++) {
      // Make sure the edge holds a copy, then change the price at a random moment within its 30 s lifetime.
      await getOnce(EDGE + path);
      const cachedAt = performance.now();
      const delay = Math.random() * 30_000;
      await sleep(delay);
      const newPrice = original + run * 100;
      const changed = performance.now();
      const res = await admin(token, 'PATCH', path, { priceCents: newPrice });
      if (res.status !== 200) throw new Error(`price change failed: ${res.status}`);
      const originSeesIt = JSON.parse((await getOnce(ORIGIN + path)).body).priceCents === newPrice;
      const seen = {};
      let staleMs = null;
      while (performance.now() - changed < 120_000) {
        const r = await getOnce(EDGE + path);
        seen[r.cache] = (seen[r.cache] ?? 0) + 1;
        if (r.status === 200 && JSON.parse(r.body).priceCents === newPrice) {
          staleMs = Math.round(performance.now() - changed);
          break;
        }
        await sleep(100);
      }
      save('freshness', {
        run,
        product: product.id,
        changedAfterCachedMs: Math.round(changed - cachedAt),
        originShowsNewPriceAtOnce: originSeesIt,
        edgeShowsNewPriceAfterMs: staleMs,
        edgeAnswersSeen: seen,
      });
      await sleep(31_000); // let the copy expire before the next run, so each run starts from a fresh copy
    }
  } finally {
    await admin(token, 'PATCH', path, { priceCents: original });
  }
} else if (mode === 'outage') {
  const downSeconds = Number(arg ?? 40);
  // The pages shoppers browse: the first 30 list pages (with photos) and their first 4 photos each.
  const urls = [];
  for (let page = 0; page < 30; page++) {
    const list = JSON.parse((await getOnce(`${ORIGIN}/products?limit=20&after=${1 + page * 20}`)).body);
    urls.push(`/products?limit=20&after=${1 + page * 20}`);
    for (const p of list.items.slice(0, 4)) urls.push(`/media/products/${p.id}/${p.imageVersion}/640.webp`);
  }
  // Warm the edge: every URL once.
  for (const u of urls) await getOnce(EDGE + u);
  const agentEdge = new http.Agent({ keepAlive: true, maxSockets: 20 });
  const agentFar = new http.Agent({ keepAlive: true, maxSockets: 20 });
  const timeline = [];
  const started = performance.now();
  const second = () => Math.floor((performance.now() - started) / 1000);
  let stop = false;
  const shopper = async (base, agent, label) => {
    while (!stop) {
      const u = urls[Math.floor(Math.random() * urls.length)];
      const r = await getOnce(base + u, { agent });
      timeline.push({ s: second(), path: label, ok: r.status === 200, status: r.status, cache: r.cache, list: u.startsWith('/products') });
      await sleep(100);
    }
  };
  const shoppers = [
    ...Array.from({ length: 4 }, () => shopper(EDGE, agentEdge, 'edge')),
    ...Array.from({ length: 4 }, () => shopper(FAR, agentFar, 'far')),
  ];
  await sleep(15_000);
  const downAt = second();
  dc('stop api');
  await sleep(downSeconds * 1000);
  const upAt = second();
  dc('start api');
  await sleep(30_000);
  stop = true;
  await Promise.all(shoppers);
  agentEdge.destroy();
  agentFar.destroy();
  const during = (x) => x.s >= downAt + 2 && x.s < upAt; // 2 s for the stop to take effect
  const summary = (rows) => ({
    requests: rows.length,
    okPct: rows.length ? +((100 * rows.filter((r) => r.ok).length) / rows.length).toFixed(1) : null,
    statuses: rows.reduce((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {}),
    cache: rows.reduce((m, r) => ((m[r.cache] = (m[r.cache] ?? 0) + 1), m), {}),
  });
  save('outage', {
    downSeconds,
    downAt,
    upAt,
    edgeWhileDown: summary(timeline.filter((x) => x.path === 'edge' && during(x))),
    farWhileDown: summary(timeline.filter((x) => x.path === 'far' && during(x))),
    edgeBefore: summary(timeline.filter((x) => x.path === 'edge' && x.s < downAt)),
    farBefore: summary(timeline.filter((x) => x.path === 'far' && x.s < downAt)),
    edgeAfterUp: summary(timeline.filter((x) => x.path === 'edge' && x.s >= upAt + 15)),
    farAfterUp: summary(timeline.filter((x) => x.path === 'far' && x.s >= upAt + 15)),
  });
} else {
  console.error('usage: node load-tests/e19-edge-ops.mjs <stampede|freshness|outage> ...');
  process.exit(2);
}
