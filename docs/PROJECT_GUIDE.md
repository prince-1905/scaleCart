# ScaleCart — the whole project, from scratch

Read this file top to bottom once and you can explain the project without notes. It answers five questions:

1. What is this project, in one breath?
2. What are the boxes, and what does each tool do?
3. Where is every piece of data stored?
4. What happens, step by step, when someone uses the website?
5. What happens when a piece breaks, and how do I tell all this in an interview?

Details and exact measurements live elsewhere (links at the end). Here, only the few numbers worth remembering.

---

## 1. The project in one breath

> **ScaleCart is an online shop built to survive a "flash sale": 1,000 people pressing Buy in the same second for 100
> pairs of sneakers.** It has a real storefront (React), real payments (Razorpay test mode), and a backend that is
> split into a few services. I built it problem by problem: break it under load, measure, fix, measure again.

Three ideas carry the whole project:

| Idea | In plain words |
|---|---|
| **Never oversell, never charge twice** | The database itself guarantees only 100 sneakers are sold, and a double-click never makes two orders |
| **Slow work happens later, not while the customer waits** | Emails, payments settling, search updates: done in the background through a message queue |
| **One broken part shouldn't take the whole shop down** | Each part has a backup plan (fallbacks, limits, retries), and I tested each failure on purpose |

**Analogy for the whole system: a shopping mall.**

| In the mall | In ScaleCart |
|---|---|
| The entrance with security guards | NGINX (front door) and Kong (ID check) |
| The shop counters | The shop service (catalog, cart, checkout) |
| The ID office that issues customer cards | The identity service (logins) |
| The bank counter | The payments service (Razorpay) |
| The main ledger in the back office | MySQL |
| A photocopy of the ledger at the info desk | The MySQL read replica |
| Sticky notes on the counter for quick answers | Redis |
| The internal mail system between departments | RabbitMQ |
| The back-office staff who handle the mail | The worker |
| The mall directory that finds any shop by name | OpenSearch |
| CCTV and the control room | Prometheus, Grafana, Jaeger |

---

## 2. The big picture

```
                         ┌──────────────────────────────── Browser: React storefront (/shop/) ───┐
                         │                                                                      │
                         ▼                                                                      │
  Razorpay ──webhook──► NGINX  (front door: serves the website files, stops floods)             │
                         │                                                                      │
                         ▼                                                                      │
                        Kong   (API gateway: checks the login token, sends each request to the right service)
              ┌──────────┼───────────────────────┬─────────────────────────┐
              ▼          ▼                       ▼                         │
          identity      shop (the main app)      payments                  │
          logins,       catalog, search, cart,   talks to Razorpay,        │
          2FA, tokens   checkout, orders, drops, owns payment records      │
              │         AI assistant, admin          │                     │
              │          │   │    │    │             │                     │
              ▼          ▼   ▼    ▼    ▼             ▼                     │
           MySQL      MySQL Redis  OpenSearch    MySQL                     │
           (identity) (+replica)   (search copy) (payments)                │
                         │                           │                     │
                         └──── RabbitMQ (events) ────┘                     │
                                   │                                       │
                                worker  ── sends emails (Mailpit), keeps search up to date, expires unpaid orders,
                                           cleans up, stamps the replica heartbeat

  Watching everything: Prometheus (numbers) → Grafana (dashboards) · Jaeger (one request across all services)
```

Everything runs on one laptop with **Docker Compose** (one command starts ~20 containers). There's also a
**Kubernetes** version (kind) to show rolling updates and autoscaling.

---

## 3. Every tool: what it is, why it's here, where to find it

### The website

| Tool | What it is (one line) | Why I use it | Where |
|---|---|---|---|
| **React 19** | A library to build web pages out of components | The storefront and admin area | `apps/web/` |
| **Vite** | A fast build tool for front-end code | Builds the website into plain files | `apps/web/` |
| **Tailwind CSS** | Styling by small class names | Quick, consistent design | `apps/web/` |
| **TanStack Query** | Fetches and caches API data in the browser | Loading states, refetching, less code | `apps/web/src/` |

### The front door

| Tool | What it is | Why | Where |
|---|---|---|---|
| **NGINX** | A very fast web server / reverse proxy | Serves the website files; limits each login token to 50 requests/s, so one scraper can't flood the app | `infra/nginx/` |
| **Kong** | An API gateway | Checks login tokens once at the door (fake tokens never reach the app), routes `/auth` to identity, payments calls to payments, everything else to the shop; blocks internal routes | `infra/kong/` |

### The services (all Node.js + TypeScript + NestJS)

| Tool | What it is | Why |
|---|---|---|
| **Node.js 24 + TypeScript** | JavaScript on the server, with types | One language front to back |
| **NestJS 12 (Fastify)** | A framework that organises a Node app into modules | Clear structure; Fastify is 25–40% faster than Express here (measured) |
| **TypeORM** | Maps database tables to code | Entities, migrations, transactions |

The three services:

| Service | Folder | Job |
|---|---|---|
| **shop** (`api`) | `apps/api/` | The main app, a **modular monolith**: catalog, inventory, cart, orders/checkout, drops (waiting room), AI assistant, admin. Each module has its own database and they talk only through each other's code interfaces, so a module can be split out later |
| **identity** | `apps/identity/` | Sign-up, login (Argon2 password hashing), two-step login (authenticator app), refresh tokens. **The only one that can create login tokens** (it holds the private RSA key) |
| **payments** | `apps/payments/` | Creates Razorpay orders, verifies Razorpay's webhooks, records payments, issues refunds |
| **worker** | `apps/api/` (same code, `dist/worker.js`) | Background jobs: relay events, send emails, keep search updated, settle paid orders, expire unpaid ones, clean up |

### Data and messaging

| Tool | What it is | Why |
|---|---|---|
| **MySQL 8.4** | The main relational database | The truth: users, products, stock, orders, payments. Its row locks and transactions are what stop overselling |
| **MySQL read replica** | A read-only copy that follows the main MySQL a few ms behind | Takes browsing and dashboard reads off the database checkout needs |
| **Redis** | An in-memory key-value store, very fast | Cache, rate-limit counters, the waiting room line, the drop "door counter", login-failure counters |
| **RabbitMQ** | A message queue (quorum queues = replicated, crash-safe) | Carries events between parts: "order created", "payment captured", "product changed". Has retry and dead-letter queues |
| **OpenSearch** | A search engine (open-source Elasticsearch) | Typo-tolerant, ranked product search and filter counts. A copy of the products, kept up to date by events |

### Outside services

| Tool | Why |
|---|---|
| **Razorpay (test mode)** | Real payment gateway; test cards, real webhooks. A tunnel (ngrok) lets Razorpay reach the laptop |
| **Gemini (Google AI)** | The AI shopping assistant's model |
| **Mailpit** | A fake mail server that catches every email so I can see them (http://localhost:8025) |

### Watching it

| Tool | What it is | Why |
|---|---|---|
| **Prometheus** | Collects numbers (metrics) from every service every few seconds | Requests/s, latency, errors, queue sizes, replica lag |
| **Grafana** | Dashboards on top of Prometheus | See it live (http://localhost:3001) |
| **OpenTelemetry + Jaeger** | Records each request's path through every service ("tracing") | Find where time goes: e.g. "79% of Pay is Razorpay's API" |

### Running and testing

| Tool | Why |
|---|---|
| **Docker Compose** | Starts the whole stack with one command |
| **Kubernetes (kind)** | Shows probes, graceful rolling updates, autoscaling (`k8s/`) |
| **k6** | Load tests: thousands of fake shoppers (`load-tests/`) |
| **Vitest** | Unit and end-to-end tests (real MySQL, Redis, RabbitMQ, OpenSearch) |

---

## 4. Where is every piece of data stored?

### MySQL (main database, port 3307 on the laptop): one database per module

| Database | Tables | What's inside |
|---|---|---|
| `scalecart_identity` | `users`, `refresh_tokens`, `user_totp`, `totp_backup_codes` | Accounts (password as an Argon2 hash), login sessions, 2FA secrets (encrypted) |
| `scalecart_catalog` | `products`, `outbox` | Product name, price, category; "product changed" events waiting to go out |
| `scalecart_inventory` | `stock`, `reservations` | How many units are available; units held by orders |
| `scalecart_cart` | `cart_items` | What each customer has in their cart |
| `scalecart_orders` | `orders`, `order_items`, `idempotency_keys`, `outbox`, `replication_heartbeat` | Orders and their lines; the "already handled this click" keys; "order created" events waiting to go out; the replica's clock stamp |
| `scalecart_drops` | `drops`, `drop_purchases` | Flash-sale drops; one purchase per customer per drop |
| `scalecart_notifications` | `sent_notifications` | Which order emails were claimed/sent (so no duplicates) |
| `scalecart_payments` | `payment_attempts`, `payments`, `webhook_events`, `outbox`, `processed_events` | Razorpay orders, captured payments, webhooks already seen, events out and in |

Each service has **its own MySQL login** that can only see its own databases (identity and payments can't read the
shop's tables). The **read replica** (port 3308) holds a copy of all of it, read-only.

### Redis (in memory, port 6380 on this laptop)

| Key | What it's for |
|---|---|
| `catalog:product:v2:<id>` | Cached product page (60 s) |
| `ratelimit:<policy>:<who>` | Token buckets for rate limiting (per user, or per IP for logins) |
| `identity:login-failures:<hash of email>` | Failed logins, to block password guessing |
| `{drop:<id>}:seq`, `:user:<id>`, `:called`, `:active`, `:finished` | The waiting-room line for a drop |
| `{drop:<id>}:stock` | The drop's "door counter" (filters buyers before MySQL) |
| `ryw:<user id>` | "This customer just ordered": makes "My orders" read fresh data |

Redis holds nothing that can't be lost: if it dies, the shop gets slower, never wrong.

### RabbitMQ (queues)

| Exchange / queue | Carries |
|---|---|
| `scalecart.events` (exchange) | Every event, by name: `order.created`, `product.changed`, … |
| `notifications.order-created` (+ `.retry`, `.dlq`) | → the email sender |
| `search.product-changes` | → the search indexer |
| `orders.payment-captured` | payments → shop: "this order is paid" |
| `payments.order-results` | shop → payments: "marked paid / too late, refund it" |

### Elsewhere

| Where | What |
|---|---|
| OpenSearch index `products` | A search-friendly copy of the products (rebuilt any time from MySQL) |
| Mailpit | Every email the shop sent |
| Prometheus / Jaeger | Metrics history / recent traces (Jaeger in memory) |
| The browser (`localStorage`) | The customer's login tokens |
| `.env` (never committed) | All passwords, secret keys, the token-signing private key |

---

## 5. What happens when someone uses the website

Every API call goes **Browser → NGINX → Kong → the right service**. Kong checks the login token first, using
identity's public key: forged or expired tokens stop at the door.

### 5.1 Sign up and log in

```
POST /auth/register  → identity: hash the password with Argon2 (slow on purpose: ~50 ms), save the user
POST /auth/login     → identity: check password (5 wrong tries per email in 15 min → blocked)
                        2FA on? → answer "code needed" → POST /auth/login/2fa with the 6-digit app code
                      ← access token (15 min, signed with identity's PRIVATE key, RS256) + refresh token (rotates)
```

Other services check tokens with identity's **public** key (fetched from `/.well-known/jwks.json`): they can check
a token but never create one. Analogy: only the passport office has the stamp; border guards have a picture of it.

### 5.2 Browse and search

```
GET /products            → shop: product list, from the READ REPLICA (a copy a few ms behind)
GET /products/42         → shop: Redis cache first; on a miss, MySQL (primary), then cached 60 s
                           (500 people missing the cache at once → only ONE database read: "request coalescing")
GET /products/search?q=sneeker
                         → shop: OpenSearch (typos forgiven, ranked); if OpenSearch fails → MySQL FULLTEXT,
                           a few at a time, the rest a quick "busy"
```

### 5.3 Cart and checkout (the most important flow)

```
PUT /cart/items/42       → shop: cart line saved in MySQL
POST /checkout  (header Idempotency-Key: a random id per click)
   1. claim the key       → a double-click or retry with the same key returns the SAME order, never a second one
   2. read prices         → from the MAIN MySQL, never the cache or the copy
   3. take stock          → ONE atomic statement: UPDATE stock SET available = available - 1 WHERE available >= 1
                            (if 0 rows changed → sold out; two buyers can't both get the last unit)
   4. save the order + an "order.created" note in the SAME transaction (the "outbox")
   5. answer 201 with the order (status pending_payment); remember "this customer just ordered" for "My orders"
```

Why the outbox? The order and the "send an email" note are saved together, so there's never an order without its
email, or an email for an order that failed. The worker sends it later.

### 5.4 Pay with Razorpay

```
Click "Pay"   → Kong → payments service → asks the shop "is order X still payable? how much?" (one internal call)
              → creates a Razorpay order → the browser opens Razorpay Checkout (test card / UPI)
Razorpay      → webhook "payment captured" → NGINX → Kong → payments service:
                  check the HMAC signature (proves it's really Razorpay), skip if this webhook id was seen before,
                  save the payment + a "payment.captured" event in one transaction
worker relay  → RabbitMQ → shop marks the order PAID (only if it's still pending) → replies to payments
Too late? (order already cancelled after 15 min) → shop says so → payments refunds the payment
```

The browser never decides "paid": only the server, after verifying with Razorpay.

### 5.5 After the order: background work (the worker)

| Job | What it does |
|---|---|
| Outbox relay | Every 0.2 s: sends saved events to RabbitMQ, then marks them sent |
| Email sender | Claims the order event (only one copy can), sends the confirmation via Mailpit, marks it sent. Mail server down → retry every 5 s, then a dead-letter queue |
| Search indexer | "product changed" → reads the product from MySQL → updates OpenSearch (~0.8 s after an edit) |
| Payment expiry | Orders unpaid after 15 min: first asks payments (maybe it was paid), else cancels and gives the stock back |
| Cleanup | Old idempotency keys, old outbox rows, stock held by orders that never got created |
| Heartbeat | Stamps the time on the main MySQL every 250 ms, so the shop knows how far behind the replica is |

### 5.6 "My orders"

```
GET /orders → from the read replica, BUT if this customer ordered in the last 10 s: ask the replica to wait (max
              50 ms) until it has that order; not yet → read the main MySQL. You always see the order you just placed.
```

### 5.7 A flash-sale drop (waiting room)

```
Drop starts → everyone clicks "Join the line" → Redis gives each a ticket number (one per customer)
            → the shop lets people in at the rate checkout can handle ("It's your turn")
            → your turn = a signed pass → "Buy now" with the pass → checkout
            → a Redis "door counter" turns away buyers once stock is gone, before they reach MySQL
```

Analogy: a club with a bouncer and a counter: the line moves at the speed the bar can serve, and when the bar is
empty, people at the door are told at once.

### 5.8 The AI shopping assistant

```
Chat bubble → POST /ai/chat/stream → the shop's agent loop: send the chat + 5 "tools" to Gemini
            → Gemini asks for a tool (search products, view cart, …) → the shop runs it (user id from the TOKEN,
              never from the AI) → sends the result back → up to 5 rounds → the answer streams to the browser
```

### 5.9 Admin

Staff accounts (role `admin`) see `/shop/admin`: revenue and order stats, all orders, products and stock, live drop
monitor, AI-written product descriptions. Dashboard reads come from the replica.

---

## 6. When something breaks (each one tested on purpose)

| What breaks | What customers notice | Why |
|---|---|---|
| **Redis** down | Pages a bit slower; drops pause | Everything falls back to MySQL; money paths never needed Redis |
| **OpenSearch** down | Search still works (exact words only); some "busy" | MySQL FULLTEXT backup, limited to a few at a time |
| **Read replica** down or behind | Nothing (or "busy" on browsing under heavy load) | Reads move to the main MySQL, limited so checkout keeps room |
| **Mail server** down | Nothing; emails arrive later | Emails wait in the queue and retry; never lost, never duplicated by copies |
| **RabbitMQ** restart / **worker** killed | Nothing | Events wait in the outbox / queue and continue |
| **Payments service** down | Can't click Pay; browsing and checkout work | Separate service; unpaid orders aren't cancelled while payments can't be asked |
| **Shop** down | Razorpay's webhooks still accepted | Payments records them; the shop catches up when back |
| **Identity** down | Logged-in shoppers keep shopping; new logins fail | Tokens are checked with a public key the services already have |
| **Kong** down | The website loads, but no API calls work | Single gateway = single point of failure (honest gap) |
| **A scraper floods the API** | Normal shoppers barely notice | NGINX + per-user rate limits |
| **1,000 buyers in one second** | A fair line, then a fast checkout | Waiting room + door counter + atomic stock update |

---

## 7. The repository, folder by folder

```
apps/api/          the shop + the worker (NestJS). One folder per module: catalog, inventory, cart, orders,
                   drops, ai, notifications, … · src/database/read-replica.ts · test/ (end-to-end tests)
apps/identity/     the identity service (logins, 2FA, token signing)
apps/payments/     the payments service (Razorpay)
apps/web/          the React storefront + admin
infra/             NGINX, Kong, MySQL setup (users, replica), Prometheus, Grafana, Jaeger configs
k8s/               the Kubernetes (kind) version
load-tests/        k6 scripts and experiment scripts; results/ (raw numbers, not committed)
docs/experiments/  E0–E17: each experiment with its real measurements
docs/interview-notes/  one file per phase: story → proof → fix → trade-off, likely questions
docs/scalecart-workflow.md  every user journey in detail
docker-compose.yml the whole local stack
```

---

## 8. Show it in 5 minutes (demo script)

1. `docker compose up -d`, open **http://localhost:8088/shop/**: browse, search with a typo ("sneeker"), add to cart.
2. Checkout, then **Pay** with Razorpay test mode → the order turns "Paid"; open **Mailpit** (http://localhost:8025)
   to show the confirmation email.
3. Open **Jaeger** (http://localhost:16686), paste the response's `X-Trace-Id`: one request through Kong, the shop,
   MySQL, RabbitMQ, the worker.
4. Open **Grafana** (http://localhost:3001) while a k6 load test runs.
5. Admin area `/shop/admin`: live drop monitor and order stats.

---

## 9. How to tell it in an interview

### The 2-minute story

> "ScaleCart is an e-commerce backend built for flash sales. I started with a simple shop and broke it under load on
> purpose. The first bug was overselling: a check-then-subtract stock update sold about 5× the stock, so I made the
> database decide atomically with one conditional UPDATE, plus idempotency keys so double-clicks can't create two
> orders. Then the bursts: a virtual waiting room in Redis lets buyers in at the rate checkout can serve.
>
> Slow or unreliable work moved out of the request: an outbox table and RabbitMQ carry events to a worker that sends
> emails, settles payments and updates search, with retries and dead-letter queues. Payments run through Razorpay
> with verified webhooks.
>
> As it grew I split out identity and payments as their own services, put Kong in front as the gateway, added
> tracing with Jaeger, OpenSearch for search kept in sync by events, and a MySQL read replica for browsing reads.
> For every piece I tested failure: what happens when Redis, the search engine, the replica, the mail server or a
> service goes down. Several of those tests found real bugs, like a fallback that overloaded the database it was
> supposed to protect, and I fixed them with bulkheads."

### The few numbers worth remembering

| Problem | Before → after |
|---|---|
| 1,000 buyers, 100 units | 474–499 orders (oversold ~5×) → **exactly 100**, every run |
| Waiting room at a drop's first second | checkout p50 3.7 s → **0.26 s** |
| Login rush next to shoppers | shoppers' p95 6–7 s → **14–15 ms** after splitting identity out |
| Search with typos | 9 of 20 test queries found → **20 of 20** (OpenSearch) |
| Read replica, moderate load | main database CPU ~83% → **~23%** |
| "My orders" right after buying | up to 76% missed the new order → **0%** (read-your-writes) |
| Same event delivered 10× | 196 emails for 20 orders → **20** |

If you forget a number, say what was measured and that it's in the experiment log. That is still a strong answer.

### Questions you'll likely get (short answers)

| Question | Short answer |
|---|---|
| How do you prevent overselling? | One atomic `UPDATE … WHERE available >= qty`; the database row lock decides. Never read-then-write |
| How do you avoid double orders? | An `Idempotency-Key` per click, claimed with a primary-key insert; a retry returns the same order |
| Why a message queue? | So slow/unreliable work (email, payments, search) doesn't block or fail the customer's request |
| What's the outbox pattern? | Save the change and the event in one transaction; a relay publishes the event later. No "saved but never announced" |
| Is it microservices? | A modular monolith (the shop) plus two extracted services (identity, payments), each with its own database and login, behind a gateway |
| Why a gateway? | One place for token checks, routing and blocking internal routes; forged tokens never reach the services |
| How do services trust tokens? | RS256: identity signs with a private key, everyone else verifies with the public key |
| Why a read replica, and the catch? | Reads off the primary; the catch is lag: a user may not see their own write, so read-your-writes |
| Cache: what can go wrong? | Stale data and stampedes; I invalidate on write, coalesce misses, and never use the cache for prices at checkout |
| How do you know where time goes? | Distributed tracing (OpenTelemetry + Jaeger) and metrics (Prometheus) |
| What isn't done? | One gateway (single point of failure), no automatic database failover, no CDN, tests ran on one laptop |

---

## 10. Words you'll hear (glossary)

| Word | Meaning |
|---|---|
| **Atomic** | Happens as one step; nobody can sneak in between |
| **Idempotent** | Doing it twice has the same effect as once |
| **Outbox** | A table of events saved with the data change, sent out later |
| **At-least-once** | A message may arrive twice but never zero times; the receiver must handle repeats |
| **Dead-letter queue (DLQ)** | Where messages go after too many failed tries, for a human to look at |
| **Circuit breaker** | After repeated failures, stop calling a broken service for a while |
| **Bulkhead** | Cap how much of a resource one path may use, so one problem can't sink everything |
| **Cache-aside** | Look in the cache; on a miss load from the database and put it in the cache |
| **Rate limiting (token bucket)** | Each user gets N tokens that refill over time; each request spends one |
| **Read replica / lag** | A database copy for reads / how far behind it is |
| **Read-your-writes** | You always see your own latest change |
| **CQRS** | Separate models for writing (MySQL) and reading (OpenSearch) |
| **p50 / p95 / p99** | The time half / 95% / 99% of requests finish under |
| **JWT / RS256** | A signed login token / signed with a private key, checked with a public key |
| **Webhook** | An outside service calling your server to say something happened (Razorpay: "paid") |
| **Gateway** | One entrance for all API traffic (Kong) |
| **Tracing** | Following one request through every service it touches |

---

## Where to go deeper

- Step-by-step journeys: [scalecart-workflow.md](scalecart-workflow.md)
- Each phase's interview story: [interview-notes/](interview-notes/)
- Every measurement with its raw numbers: [experiments/](experiments/)
- How to run, test, and the full problem → fix → result table: [README](../README.md)
