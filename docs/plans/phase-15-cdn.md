# Phase 15 plan: CDN (edge caching) for images, the website and public product reads

**Goal:** shoppers far from our servers get pages fast, and the servers stop doing the same work again and again.
Today every product read, image and website file comes from our one origin, however far away the shopper is.

**Analogy:** instead of every customer driving to the factory, local shops keep the popular items on the shelf. The
factory only gets a call when a shop runs out (a cache miss), or when an item is new.

## Decisions

| Question | Choice | Why |
|---|---|---|
| What the "CDN" is | An **edge** container (`cdn-edge`, NGINX with `proxy_cache`) in front of our origin (today's `lb`) | Same mechanism a real CDN uses (cache by URL + Cache-Control). Local = we can measure the origin side, which a real CDN hides |
| "Distance" | The edge reaches the origin over a **delayed network link** (Linux `tc netem`, e.g. 80 ms each way ≈ India ↔ US). A second plain proxy `far-origin` with the same delay and **no cache** = "no CDN" | A fair before/after: same distance, only the cache differs |
| Images | The catalog has none (emoji placeholders). Add **generated original artwork** per product (an SVG pattern drawn from the product id, rendered to a large JPEG = the "original", stored on a `media` volume as a stand-in for S3) | Images are most of a real shop's bytes; no copyright issues |
| Image sizes | **Resized on request** by the API: `GET /media/products/:id/:version/:width.webp` (320/640/1280), using **sharp** | The imgix / Cloudinary pattern. Resizing costs CPU, so caching each size once is the CDN's big win |
| Changing an image | New upload → `version` bumps → new URL. Old URLs stay cacheable "forever" (`immutable`) | Cache busting without purging, like the hashed website files we already have |
| Public product reads (`GET /products`, `/products/:id`, categories, search) | `Cache-Control: public, s-maxage=30, stale-while-revalidate=30, stale-if-error=300` | Short TTL: a price change shows within ~30–60 s. Real CDNs also offer purge-by-tag; NGINX OSS doesn't, so that's a documented trade-off |
| Safety: never cache one user's data for another | API default **`Cache-Control: private, no-store`** on every response; only routes marked `@EdgeCache(...)` say `public`. The edge caches only `public` | Classic CDN incident (one user's account page served to others). Tested + mutation-checked |
| Many misses at once (stampede) | Edge `proxy_cache_lock`: one request goes to the origin, the others wait for it | One resize instead of hundreds when a new product goes viral |
| Origin down | Edge serves stale copies (`proxy_cache_use_stale error timeout`) | Browsing survives an origin outage; cart/checkout still fail (they're private) |
| Storefront | Product cards use `<img srcset sizes loading="lazy">` with the 3 widths | The browser picks the right size; images off screen aren't downloaded |
| Real CDN (optional) | Cloudflare in front would need a domain on Cloudflare. Skip unless the owner has one | Local edge already shows the mechanism with measurable numbers |

## Steps

- **15a** API: `media` module (originals on a volume, sharp resize, `v:version` URLs, WebP), migration `image_version`
  on products, image generator in the seed; `@EdgeCache()` decorator + default `private, no-store` interceptor.
- **15b** Infra: `cdn-edge` (cache, lock, stale, `X-Cache-Status` header, cache size limit) and `far-origin`
  (no cache), both with netem delay on their origin-facing network; Prometheus counts of hits/misses from edge logs.
- **15c** Storefront: real images with `srcset`, fallback to the emoji when a product has no image.
- **15d** Tests: media e2e (sizes, bad widths 400, version in URL), cache headers (public vs private on every
  route), an edge check script (logged-in `/cart`, `/orders`, `/auth/me` never served from cache). Mutation-check.
- **15e** E19 experiments (real numbers only):
  - a) page load (home page = HTML + JS + product list + 12 images): no CDN vs edge cold vs edge warm, with the delay
  - b) browse load (many visitors, popular products more popular): origin requests/s, API CPU, hit ratio, p95
  - c) one new image hit by 200 users at once: origin resizes with vs without the cache lock
  - d) freshness: price change → seconds until the edge shows it
  - e) origin down: share of browse requests still answered
- **15f** Docs: E19, interview notes, workflow §X, README, PROJECT_GUIDE (when PR #22 is merged).

## Done (2026-12-03 / 12)

All steps built and measured: see [E19](../experiments/E19-cdn.md). Approved installs: npm `sharp` 0.35.5 in
`apps/api`, `iproute2` inside the edge image. Added after E19b crashed the API: a bulkhead on photo resizing
(`MEDIA_RESIZE_CONCURRENCY`=2, `MEDIA_RESIZE_QUEUE`=16, then 503 `media_busy`) and one libvips thread per resize.
