# Interview notes — Phase 15: a CDN in front of the shop

Evidence: [E19](../experiments/E19-cdn.md). Plan: [phase-15-cdn.md](../plans/phase-15-cdn.md). Code:
`apps/api/src/common/edge-cache.ts` (who may cache), `apps/api/src/catalog/media/` (photos, resize, bulkhead),
`apps/api/src/seed-images.ts`, `infra/edge/` (edge NGINX, delay script, far-origin, `check-edge.mjs`), test
`apps/api/test/cdn.e2e-spec.ts`, experiments `load-tests/e19-*.{js,mjs}`.

---

## 1. The 30-second version

> "Every product page and photo came from one origin, however far away the shopper was. I put an edge cache in front of
> it, and made the distance real: every packet from the edge to the origin waits 160 ms, about India to the US. A
> second path with the same delay and no cache is my 'no CDN' baseline. A new visitor's home page went from 2.1 s to
> 0.19 s once the edge was warm. The API decides what may be cached: everything is private by default, only public
> product data and versioned photos opt in, and the edge also never caches a request with a login token. Load tests
> found that resizing photos on every miss ran my API out of memory, so I added a bulkhead. With the CDN the same
> origin served 20 visitors a second instead of 1, and kept the shop browsable for 40 s with the API stopped."

---

## 2. Key concepts

| Term | Meaning | Analogy |
|---|---|---|
| **CDN / edge** | Servers near the shoppers that keep copies of responses and answer repeats themselves | A local shop that keeps the popular items on the shelf |
| **Origin** | Our own servers, where the real answers come from | The factory |
| **Hit / miss** | The edge had a copy / had to ask the origin | On the shelf / call the factory |
| **Hit ratio** | Share of requests the edge answered itself | How often the shop doesn't call the factory |
| **`Cache-Control`** | The response header that says who may keep a copy and for how long | The label on the box: "keep 30 s", "never share" |
| **`s-maxage`** | How long a *shared* cache (the CDN) may keep it; `max-age` is for the browser | Shelf life for the shop vs for your fridge |
| **`private, no-store`** | Nobody but the user's own browser may keep it, and not even that | "Personal, do not copy" |
| **Cache busting (versioned URLs)** | A changed file gets a new URL, so old copies are never asked for again | A new edition gets a new ISBN |
| **stale-while-revalidate** | Serve the old copy once more while fetching a new one in the background | Sell yesterday's paper while the new one is on the way |
| **stale-if-error** | Origin failing → serve the last copy instead of an error | The shop keeps selling what's on the shelf while the factory is closed |
| **Cache lock (request collapsing)** | Many misses for one URL → one request to the origin, the rest wait for it | One phone call to the factory for the whole queue |
| **Bulkhead** | A fixed limit on one kind of work; the rest is refused quickly | A ship's watertight compartments |

---

## 3. The story ⭐

- **Why:** distance and repeated work. Every shopper's every request crossed the ocean, and the origin resized the same
  photo again and again.
- **Setup:** `cdn-edge` (NGINX `proxy_cache`) and `far-origin` (no cache, plain TCP pass-through), both reaching the
  origin over a link where `tc netem` adds 160 ms per round trip. Same distance, so the only difference is the cache.
- **Photos:** generated artwork (no copyright), a big original in a volume (stand-in for S3), resized on request to 3
  WebP widths. The version is in the URL → `immutable`, cached for a year, a new photo = a new URL, nothing to purge.
  Only the exact names `320/640/1280.webp` exist, so nobody can create endless cache entries.
- **Safety:** the API sets `private, no-store` on every response before any guard runs; routes opt in with
  `@EdgeCache`, and only on success (errors never cached). The edge also bypasses the cache for any request with an
  `Authorization` header. The storefront sends no token for catalog reads, so logged-in shoppers get cache hits too.
  The client's real IP: the edge appends it to `X-Forwarded-For`, and the origin trusts that header only from the
  edge's network (`set_real_ip_from`).
- **Page load (E19a):** no CDN 2,147 ms, first visitor through the CDN 2,142 ms (all misses), later visitors 188 ms.
- **The crash (E19b):** misses meant resizes; libvips used 16 threads (it sees the laptop's CPUs, not the container's 1)
  plus an image cache; memory sat at the 512 MB limit and the API was **OOM-killed**; the gateway gave up on requests
  the API kept working on, so the backlog never drained (72–75% failures in round 2).
- **Fix:** a bulkhead (2 resizes at once, 16 waiting, the rest a quick 503), one libvips thread, no libvips cache.
  Memory 411–423 MB. No CDN: ceiling ~1 visitor/s. With the CDN: 20 visitors/s, hit ratio 82–83%, same ~0.94 CPU.
- **Stampede (E19c):** 200 shoppers, one new photo. Lock on: 1 resize, 200/200 served in ~1 s. Lock off: ~20 resizes,
  ~180 refused, same as no CDN.
- **Freshness (E19d):** origin updated at once; edge up to 30 s old (= `s-maxage`), then one STALE answer, then new.
- **Outage (E19e):** API stopped 40 s: through the CDN 100% of browsing worked (STALE + HIT); without it 0.2–0.5%.
- **Trade-offs:** prices on the CDN can be 30 s old (checkout never uses them); the first visitor gains nothing;
  `index.html` still crosses the ocean every visit; no purge; one edge (a real CDN has hundreds of locations); TLS not
  measured.

---

## 4. Likely questions

1. **What's the difference between Redis and a CDN?** Redis sits next to the app and saves database work; the request
   still travels all the way and runs through NGINX, Kong and Node. A CDN sits near the shopper and answers before the
   request reaches us at all. It can only cache whole public responses; Redis can hold per-user data.
2. **How do you stop the CDN from showing one user's cart to another?** Private by default at the origin
   (`private, no-store` before any guard), opt-in per route, errors never public; and at the edge, requests with a token
   bypass the cache. Both tested; removing either one is caught.
3. **How do you update a cached photo?** Don't: give it a new URL (the version). Old URLs keep working for pages cached
   a moment ago.
4. **How do you update a cached price?** Short `s-maxage` (30 s here) + stale-while-revalidate; real CDNs also purge by
   URL or tag. Money never depends on it: checkout reads MySQL.
5. **What is a cache stampede and how do you stop it?** Many misses for the same thing at once. Collapse them (cache
   lock): one goes to the origin, the rest wait. Measured: 1 resize instead of ~20 (and ~180 refusals).
6. **What happens when your origin goes down?** Public pages are served from stale copies (`stale-if-error`); the cart,
   checkout and login fail. 100% vs 0.2–0.5% of browsing in E19e.
7. **Why did your API crash under the CDN test?** A cold cache = a burst of misses = a burst of expensive resizes with
   no limit; libvips' thread count followed the host's CPUs. Fix: a bulkhead and one thread per resize.
8. **Why not resize images ahead of time?** You can (S3 + a job per size); on-the-fly + CDN means only sizes someone
   actually asks for are ever made, and a new size needs no backfill. Real image services also store the resized copy.
9. **What does a CDN not help with?** The first visitor in a region, anything personal, writes.

---

## 5. Self-quiz

1. Why does `max-age=0, s-maxage=30` make sense for product data?
2. Why is the photo URL's version enough to never purge photos?
3. Why did the first visitor through the CDN gain nothing in E19a?
4. What two layers stop private data from being cached, and which test catches each?
5. Without the cache lock, why was the CDN no better than no CDN in E19c?
6. During the outage, why were list pages `STALE` but photos `HIT`?

<details><summary>Answers</summary>

1. The browser always asks again (it can't be purged), but the shared edge may answer from its copy for 30 s, which is
   where the load saving is.
2. A new photo gets the next version, so a new URL; the old URL's bytes never change, so a copy of it is never wrong.
3. Every request was a miss: the edge had to fetch it from the far origin anyway (one extra hop).
4. The origin's `private, no-store` default (the e2e tests) and the edge's "token → bypass" rule (`check-edge.mjs`).
5. All 200 requests were misses at the same instant, so all 200 went to the origin; the bulkhead refused most.
6. List pages are only fresh for 30 s and had expired, so they were served as stale copies; photos are fresh for a
   year (`immutable`).

</details>
