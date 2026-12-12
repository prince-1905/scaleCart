# E19 — A CDN in front of the shop

**Date:** 2026-12-03 and 2026-12-12 · **Phase:** 15 · **Status:** done

## What was built

```
shopper ──(next door)──▶ cdn-edge :8098 ──(+160 ms round trip)──▶ lb (NGINX) → Kong → API
shopper ──(next door)──▶ far-origin :8097 ─(+160 ms round trip)──▶ lb (NGINX) → Kong → API     "no CDN"
```

- **cdn-edge**: NGINX with `proxy_cache` (1 GB on tmpfs, so a restart = an empty "cold" edge). It keeps what the
  origin marks `public` and answers repeats itself. `X-Cache-Status` says HIT / MISS / STALE / BYPASS.
  - `proxy_cache_lock`: many misses for one URL → one request to the origin, the rest wait for its copy.
  - `proxy_cache_use_stale error timeout updating http_5xx` + background update: serve the old copy while refreshing
    it, or while the origin fails.
  - A request carrying a login token is never answered from, nor stored in, the cache (second safety layer).
  - Warm keep-alive connections to the origin (a miss costs one round trip, not a new handshake first).
- **far-origin**: the same distance, no cache: a plain TCP pass-through (one shopper connection = one origin
  connection), so the shopper pays every round trip, as if talking to the origin directly.
- **Distance**: `tc netem` delays every packet the edge (or far-origin) sends to the origin by 160 ms (≈ India ↔ US
  East). Packets to the shopper are not delayed: the shopper is "next door" to the edge.
- **Origin rules** (API): every response says `private, no-store` (set before any guard runs) unless its route is
  marked `@EdgeCache`:
  - product list, search, facets, product page: `public, max-age=0, s-maxage=30, stale-while-revalidate=30,
    stale-if-error=300` (the browser re-asks every time; a CDN may keep it 30 s);
  - product photos: `public, max-age=31536000, immutable` (the version is in the URL);
  - errors are never public, even on a cacheable route.
- **Product photos**: generated artwork per product (1600 px JPEG "original", ~126–154 KB, in a `media` volume standing
  in for S3), resized on request to WebP 320 / 640 / 1280 px (`/media/products/<id>/<version>/<width>.webp`; only these
  exact names, so nobody can create endless cache entries). A new photo = the next version = a new URL: nothing to purge.
  Seeded for the 35 listed products and the first 2,000 load-test products (2,035 photos, 1,239 s to draw).
- Sizes measured on two products: 320 px 3.3–4.4 KB, 640 px 7.8–9.9 KB, 1280 px 18.3–22.9 KB; one resize took
  39–42 ms (320), 85–123 ms (640) and 251–278 ms (1280) on the host. Real photos are bigger than this artwork.

## E19a — Home page for a new visitor far away

`load-tests/e19-page-load.mjs 5 5`: a browser-like visitor (HTTP/1.1, at most 6 connections, all new) loads `/shop/`,
its JS + CSS, the product list, then the first 8 photos (640 px) = 12 requests, 504 KB. Each round: empty the edge →
1 visitor through the edge (cold) → 5 more through the edge (warm) → 5 through far-origin. 5 rounds.

| Visitor | n | p50 total | min | max | errors |
|---|---|---|---|---|---|
| No CDN (far-origin) | 25 | **2,147 ms** | 1,992 | 2,721 | 0 |
| CDN, empty cache (first visitor in the region) | 5 | 2,142 ms | 2,113 | 2,213 | 0 |
| CDN, warm cache | 25 | **188 ms** | 170 | 342 | 0 |

(Clean run 2, 12:42:51–12:44:08 IST. Run 1 had two charger "power source change" events in it and gave the same
picture: 2,172 / 2,281 / 223 ms.)

- **11× faster for every visitor after the first.** No-CDN breakdown (p50): the page 311 ms, JS/CSS done at 1,071 ms,
  product list at 1,230 ms, photos at 2,147 ms: every step waits for round trips over the long link (new connections,
  TCP slow start for the 385 KB JS bundle).
- **The first visitor gains nothing** (2,142 vs 2,147 ms): every request is a miss and still crosses the ocean.
- Warm: 11 of 12 requests were HITs. The 12th, the page itself (`index.html`), is `no-cache` and always comes from the
  origin (165–169 ms). That one request is most of the remaining 188 ms; caching it for a few seconds at the edge would
  be the next step (trade-off: a deploy shows up that much later).
- Not measured: TLS. A real CDN also ends TLS next to the shopper, which saves one or two more long round trips per
  new connection.

## E19b — Browsing load: what reaches the origin

`load-tests/e19-browse.js` (k6, open model) + `e19-browse-run.mjs`: visitors arrive at a fixed rate; each one loads a
product list page (Zipf popularity over 100 pages), the 8 first photos (640 px), one product page and its 1280 px
photo = 11 requests. Origin cost = the API container's CPU (cgroup), its resizes and requests (/metrics). API 1 CPU,
512 MB. Rate limiting off (one IP).

### First run: the origin fell over

Two rounds back to back (`results/e19b-browse-before-bulkhead.jsonl`):

| Run | Failed | Photo p50 / p95 | Origin CPU |
|---|---|---|---|
| Round 1, no CDN, 1 visitor/s | 0% | 3.9 s / 7.5 s | 1.04 cores |
| Round 1, no CDN, 2 visitors/s | 6.8% | 19.8 s / 28.5 s | 1.06 |
| Round 1, CDN 20 visitors/s | 4.7% | 2 ms / 1.4 s | 1.02 |
| **Round 2, every run** | **72–75%** | **~28 s (timeouts)** | 0.85–1.04 |

- The API's memory sat at **507–550 MB from the first minute against its 512 MB limit**, and the kernel finally
  **killed it (OOMKilled, exit 137)**. Its log also showed `connect ETIMEDOUT` to MySQL: the thread pool was full of
  resizes, so even carts would have failed.
- Why: (1) libvips (sharp) uses one thread per CPU it can *see* (16 on this laptop, although the container may use 1)
  and keeps a cache of decoded images; (2) nothing limited how many resizes ran at once, so every miss started another
  1600 px decode; (3) the gateway gave up after ~30 s but the API kept resizing for shoppers who were gone, so the
  backlog never drained. Round 2 started already backlogged and never recovered: even the CDN runs failed, because
  failures are never cached and every miss joined the queue.

### Fix: a bulkhead on resizing

At most `MEDIA_RESIZE_CONCURRENCY=2` resizes at once, at most `MEDIA_RESIZE_QUEUE=16` waiting, the rest a quick
**503 `media_busy`** (never cached); `sharp.concurrency(1)` and `sharp.cache(false)`. Test: 12 requests at once with
1 + 2 → exactly 3 served, 9 × 503, then served again (mutation without the limit: caught).

### After the fix (two rounds, `results/e19b-browse.jsonl`)

| Run (60 s each) | Hit ratio | Failed | Photo p50 / p95 | Big photo p50 | Origin: requests · resizes · CPU · max memory |
|---|---|---|---|---|---|
| No CDN, 1 visitor/s | – | 2.8% · 0% | 1,204 / 2,444 · 655 / 1,122 ms | 1.4 · 1.0 s | 671 · 530 · 0.97 · 411 MB / 660 · 540 · 0.93 |
| No CDN, 2 visitors/s | – | **51% · 38%** (503 busy) | 576 / 3,828 · 950 / 2,426 ms | 1.3 · 2.0 s | 1,300 · 396 · 0.84 / 1,320 · 574 · 1.02 |
| CDN 2/s, 1st minute (cold) | 49% · 51% | 7.4% · 4.1% | 16 / 2,441 · 9 / 2,079 ms | 1.9 · 1.0 s | 680 · 419 · 0.98 / 650 · 430 · 0.85 |
| CDN 2/s, 2nd minute | 69% · 69% | 0% · 0% | 5 / 692 · 4 / 658 ms | 556 · 471 ms | 413 · 259 · 0.66 / 410 · 249 · 0.55 |
| CDN 2/s, 3rd minute | 80% · 73% | 0% · 0% | 5 / 259 · 3 / 505 ms | 523 · 475 ms | 265 · 114 · 0.45 / 366 · 196 · 0.43 |
| CDN **20/s**, warm | 82% · 83% | 9.2% · 8.2% (busy) | 4 / 516 · 5 / 1,648 ms | 161 · 192 ms | 2,316 · 211 · 0.93 · 423 MB / 2,016 · 171 · 0.94 |

(Two numbers = round 1 · round 2. Round 2's "no CDN 1/s" overlapped charger power events; round 1 was clean.)

- **Without a CDN, this origin's ceiling is about 1 visitor per second** (~9 resizes/s on 1 CPU). At 2/s it sheds
  38–51% of requests as quick 503s, instead of falling over like before the fix.
- **With the CDN, the same origin served 20 visitors/s** (~210 requests/s) at ~0.94 CPU, with 82–83% of requests
  answered by the edge. The remaining ~8–9% failures are misses on rarely visited pages, refused by the bulkhead.
- **The edge warms up**: hit ratio 49–51% → 69% → 73–80% in three minutes at 2/s, and origin CPU falls 0.85–0.98 →
  0.43–0.45 cores. The long tail (100 pages × 20 products × 2 sizes ≈ 4,900 URLs) is why it is not higher sooner.
- **Memory stayed at 411–423 MB** (was 507–550 MB and an OOM kill).
- The product page (`/products/:id`) stays ~160–190 ms: its p50 is a miss crossing the long link (the k6 visitors pick
  one of 20 products at random, so most product pages are seen for the first time).

## E19c — A brand-new photo, 200 shoppers at the same instant (stampede)

`load-tests/e19-edge-ops.mjs stampede <edge-lock|edge-nolock|far> 200`: the admin gives product 1 a new photo (new
version = a URL nobody has asked for), 200 connections are opened first, then all 200 ask for the 1280 px photo at
once. 3 rounds, 2026-12-12 11:17–11:20 IST (no power events), bulkhead on (2 resizing + 16 waiting).

| | Served | Refused (503 busy) | Resizes at the origin | Origin CPU | Wait p50 / p95 |
|---|---|---|---|---|---|
| CDN, cache lock on | **200, 200, 200** | 0 | **1, 1, 1** | 0.33–0.50 s | 964–1,072 / 977–1,082 ms |
| CDN, cache lock off | 22, 19, 19 | 178, 181, 181 | 22, 19, 19 | 4.6–4.8 s (24.4 s once) | 490–8,413 / 2.6–23.3 s |
| No CDN | 18, 18, 18 | 182, 182, 182 | 18, 18, 18 | 4.3–5.0 s | 293–414 / 2.9–3.1 s |

- **With the lock, one request goes to the origin and 199 wait for its copy**: everyone is served in ~1 s (one long
  round trip + one 1280 px resize), and the origin does one resize.
- **Without the lock the edge is no help at all**: all 200 are misses and go to the origin, exactly like no CDN. Only
  the bulkhead keeps the origin alive: it resizes ~20 and refuses the other ~180 at once. Without the bulkhead that
  would be 200 resizes at once (the E19b crash).
- The lock-off round 1 (CPU 24.4 s, p50 8.4 s) was the first request after recreating the edge container; rounds 2–3
  match the no-CDN numbers. Not investigated.
- The first attempt (2026-12-03, `results/e19-stampede-invalid.jsonl`) is not used: it opened 200 new connections in the
  same instant (Docker's port forwarder refused 27–122 of them), recreating the edge had also recreated the API with
  rate limiting on (429s), and the laptop slept during one run. It already showed 1 resize with the lock vs 19–21
  without.

## E19d — A price change: how long until shoppers see it?

`e19-edge-ops.mjs freshness 6`: the edge holds a fresh copy of product 1's page; the admin changes the price at a random
moment of the copy's 30 s life; a shopper asks the edge every 100 ms until the new price appears (2026-12-12
11:21–11:30 IST; charger events at 11:25–11:28 do not matter here: this measures cache timing, not CPU).

| Run | Price changed … after the edge stored its copy | Edge showed the new price after | Sum |
|---|---|---|---|
| 1 | 1.4 s | 29.6 s | 31.0 s |
| 2 | 13.2 s | 18.0 s | 31.2 s |
| 3 | 23.6 s | 7.2 s | 30.8 s |
| 4 | 1.1 s | 29.7 s | 30.8 s |
| 5 | 3.0 s | 27.9 s | 30.9 s |
| 6 | 22.0 s | 9.0 s | 31.0 s |

- **The origin showed the new price at once every time** (the API drops its Redis copy on an edit).
- **The edge showed the old price until its copy was 30 s old** (`s-maxage=30`): 7–30 s here, always "30 s after the
  copy was made" (+0.8–1.2 s). Worst case ≈ 30 s.
- Each time exactly one answer was `STALE` (the old copy, served once while one background request fetched the new
  one: stale-while-revalidate) and then the new price. With steady traffic nobody waits for that refresh.
- Trade-off: a shorter `s-maxage` = fresher prices but more traffic to the origin. Money is never at risk: checkout and
  the cart read prices from MySQL, never through the CDN. Real CDNs can also purge a URL or a tag the moment it changes
  (NGINX open source can't; not built).

## E19e — The API is down: can shoppers still browse?

`e19-edge-ops.mjs outage 40`: 4 shoppers browse through the edge and 4 through far-origin (30 list pages and 4 photos
each, warmed into the edge first); after 15 s the API is stopped for 40 s, then started again. 2 runs.

| | Before | **While the API was down** | After it was back |
|---|---|---|---|
| Through the CDN | 100% (537, 537 requests) | **100% (612, 747)**: STALE 100 / 129, the rest HIT | 100% |
| No CDN | 100% (176, 164) | **0.5%, 0.2%** (500 × 256 / 84, 503 × 127 / 377) | 100% |

- **Browsing through the CDN didn't notice the outage**: photos are fresh for a year (HIT), and the list pages, already
  older than 30 s, were served from the expired copies (STALE, `proxy_cache_use_stale error ... http_503`).
- Without a CDN almost every request failed.
- What still breaks: anything not in the cache (a page nobody had asked for), and everything private: cart, checkout,
  login, "My orders". The CDN keeps the shop window open, not the till.

## Tests

- `apps/api/test/cdn.e2e-spec.ts` (15, both adapters): public vs private `Cache-Control` on every kind of route,
  errors and 401s private, photo sizes are WebP of that width with `immutable`, new photo = new version and the old URL
  still works, exact size names only, admin-only replace, the resize bulkhead.
- `infra/edge/check-edge.mjs` (7 checks against the running edge): MISS then HIT, a request with a token is BYPASS and
  not stored, a shopper's cart is private and never cached, 401 and 404 not cached, photo cached, odd size refused.
- `apps/web`: `ProductArt.test.tsx` (srcset, lazy, emoji fallback), anonymous catalog reads send no token.

Mutations (each must make a test fail):

| Mutation | Caught by |
|---|---|
| No default `private, no-store` | 6 e2e tests |
| `public` set before the handler (errors would be public) | 4 e2e tests |
| Size names not exact (`0640.webp` accepted) | 2 e2e tests |
| No limit on waiting resizes | the bulkhead test |
| Edge without the "token → never cache" rule | `check-edge.mjs` (a logged-in request filled the cache; the next anonymous one was a HIT). The cart stayed private anyway: the origin's `private, no-store` is the first layer |
