// E19b: browsing load, without and with the CDN edge (open model: visitors arrive at RATE per second, however slow
// the site is).
//
//   k6 run -e BASE=http://localhost:8098 -e RATE=2 -e DURATION=60s load-tests/e19-browse.js
//
// One visitor: a product list page (20 products), the photos of the first 8 (640 px), then one product's page and its
// big photo (1280 px) = 11 requests. Popular pages are more popular (Zipf: page k is visited ~1/k as often), over the
// 100 pages that have photos (products 2-2001, seeded by dist/seed-images.js with SEED_IMAGES_UNLISTED=2000).
import http from 'k6/http';
import { Counter, Rate } from 'k6/metrics';

const BASE = __ENV.BASE ?? 'http://localhost:8098';
const PAGES = 100;

export const options = {
  discardResponseBodies: false,
  scenarios: {
    visitors: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE ?? 2),
      timeUnit: '1s',
      duration: __ENV.DURATION ?? '60s',
      preAllocatedVUs: 100,
      maxVUs: 3000,
    },
  },
  summaryTrendStats: ['p(50)', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    // Only so the summary lists these per request type.
    'http_req_duration{type:list}': ['max>=0'],
    'http_req_duration{type:product}': ['max>=0'],
    'http_req_duration{type:photo}': ['max>=0'],
    'http_req_duration{type:bigphoto}': ['max>=0'],
    ...Object.fromEntries(['HIT', 'MISS', 'EXPIRED', 'STALE', 'UPDATING', 'BYPASS', 'none'].map((c) => [`edge_status{cache:${c}}`, ['count>=0']])),
  },
};

const edgeStatus = new Counter('edge_status');
const failed = new Rate('failed_requests');

// Zipf(1) over the pages: cumulative weights 1/1, 1/2, ... 1/100.
const weights = Array.from({ length: PAGES }, (_, k) => 1 / (k + 1));
const total = weights.reduce((a, b) => a + b, 0);
function popularPage() {
  let r = Math.random() * total;
  for (let k = 0; k < PAGES; k++) {
    r -= weights[k];
    if (r <= 0) return k;
  }
  return PAGES - 1;
}

function note(res) {
  edgeStatus.add(1, { cache: res.headers['X-Cache-Status'] ?? 'none' });
  failed.add(res.status !== 200);
}

export default function () {
  const after = 1 + popularPage() * 20; // products 2..2001 have photos
  const list = http.get(`${BASE}/products?limit=20&after=${after}`, { tags: { type: 'list' } });
  note(list);
  if (list.status !== 200) return;
  const items = list.json('items').filter((p) => p.imageVersion);
  const photos = http.batch(
    items.slice(0, 8).map((p) => ['GET', `${BASE}/media/products/${p.id}/${p.imageVersion}/640.webp`, null, { tags: { type: 'photo' } }]),
  );
  photos.forEach(note);
  if (items.length === 0) return;
  const p = items[Math.floor(Math.random() * items.length)];
  note(http.get(`${BASE}/products/${p.id}`, { tags: { type: 'product' } }));
  note(http.get(`${BASE}/media/products/${p.id}/${p.imageVersion}/1280.webp`, { tags: { type: 'bigphoto' } }));
}
