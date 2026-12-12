# ScaleCart: how the whole app works (no code)

Read this top to bottom once. After that you should be able to draw the app on a whiteboard and walk
an interviewer through any request from start to finish.

---

## 1. Say this first (20 seconds)

> "ScaleCart is an online shop backend built for flash sales, where thousands of people try to buy
> a few items at the same moment. It handles login, product search, cart and checkout. The hard part I
> solved is that checkout **never sells more than we have** and **never creates two orders from one
> click**. I proved both with load tests: 1,000 buyers for 100 items gave exactly 100 orders."

---

## 2. The big picture: the boxes

```
   Customer / load test (k6)
            │  HTTP (port 8088)
            ▼
   ┌──────────────────┐
   │  NGINX           │   the front door: receives every request, passes it to the app
   │  (load balancer) │   (with several app copies, it spreads requests between them)
   └────────┬─────────┘
            ▼
   ┌──────────────────────────────────────────────────────────────┐
   │  API  (Node.js + NestJS)     one app, 5 shop modules + AI     │
   │                                                               │
   │   identity    catalog    inventory    cart    orders    ai ───┼──► Google Gemini
   └────┬────────────┬───────────┬───────────┬────────┬────────────┘    (AI model, over the internet)
        │            │  ┌─────────────────────────┐
        │            └─►│ Redis (fast memory)      │  copies of product pages,
        └──────────────►│ OPTIONAL: app works      │  failed-login counters
                        │ without it, just slower  │
                        └─────────────────────────┘
        ▼            ▼           ▼           ▼        ▼
   ┌──────────────────────────────────────────────────────────────┐
   │  MySQL server, with 6 separate databases (one per module)     │
   │  identity · catalog · inventory · cart · orders · notifications│
   │  = the SOURCE OF TRUTH: anything important lives here         │
   └───────────────────────────────┬──────────────────────────────┘
                                   │ "outbox": notes saved with each order
                                   ▼
   ┌──────────────────┐     ┌──────────────┐     ┌──────────────────┐
   │ WORKER           │ ──► │ RabbitMQ     │ ──► │ WORKER           │ ──► Mailpit
   │ (relay: outbox → │     │ (message     │     │ (email sender)   │     (fake inbox)
   │  RabbitMQ)       │     │  queue)      │     │                  │
   └──────────────────┘     └──────────────┘     └──────────────────┘
     Same code as the API, separate program: does the slow work in the background.

   Prometheus ── every 5 s asks the API, the worker and RabbitMQ "how are you doing?"
   Grafana    ── draws those numbers as live charts
```

| Box | What it is, in one line | Where it runs |
|---|---|---|
| **NGINX** | Front door / traffic cop. Clients never talk to the app directly. | Docker, port 8088 |
| **API** | The actual shop logic. Node.js + NestJS framework + Fastify (fast web server). | Docker, limited to 1 CPU |
| **MySQL** | Where everything is stored permanently. | Docker, port 3307 |
| **Redis** | Super-fast memory store. Holds *copies* (cache) and counters, never anything we can't lose. | Docker, port 6379 |
| **Worker** | Background program: moves outbox notes to RabbitMQ, sends emails, runs cleanup jobs. Never talks to customers. | Docker, no public port |
| **RabbitMQ** | Message queue: a safe "order rail" that holds jobs until a worker takes them. | Docker, UI at port 15672 |
| **Mailpit** | Fake email server: catches every email so you can read it in the browser. | Docker, inbox at port 8025 |
| **Google Gemini** | The AI model behind the shopping assistant. We call its API; it never touches our database. | Google's servers (free tier) |
| **migrate job** | Runs once at startup to create the databases and tables, then exits. | Docker |
| **Prometheus** | Collects performance numbers (speed, errors, CPU). | Docker, port 9090 |
| **Grafana** | Dashboard showing those numbers as charts. | Docker, port 3001 |
| **k6** | Load-testing tool: pretends to be thousands of users. | Your laptop |

Everything starts with one command: `docker compose up -d`.

---

## 3. What happens when you start the app

```
1. MySQL, Redis, RabbitMQ, Mailpit start
2. migrate job runs        → creates 6 databases + their tables, then stops
3. API starts              → opens connections to its 5 databases (5 connections each),
                              connects to Redis in the background (doesn't wait for it)
   Worker starts           → connects to RabbitMQ (keeps retrying until it can), creates
                              the queues, starts moving outbox notes and sending emails
4. NGINX starts            → begins accepting customer requests on port 8088
5. Prometheus + Grafana    → start watching the API, the worker and RabbitMQ
(6. seed script, run by hand → fills in demo data: 200,000 products, 2,000 test users, 1 admin)
```

**Why is migration a separate step?** If 4 copies of the app all tried to create tables at once, they
would trip over each other. One job does it first, and the app waits for it.

---

## 4. The 7 modules: who owns what data

Picture 7 departments in a shop. Each has **its own notebook**, and nobody writes in another
department's notebook. If one department needs something, it **asks** the other department.

| Module | Its job | What it stores (tables) |
|---|---|---|
| **identity** | Sign up, log in, who-are-you | `users`: email, **password hash** (never the real password), role (customer/admin) · `refresh_tokens`: **hash** of each refresh token, its expiry, used/revoked flags |
| **catalog** | Products and search | `products`: name, description, price **in cents**, SKU, plus a **search index** on name + description |
| **inventory** | How many items are left | `stock`: product → units available · `reservations`: "order X took 2 of product Y" (reserved / released) |
| **cart** | Each user's cart | `cart_items`: user, product, quantity (max 10 each, max 50 different products) |
| **orders** | Checkout and order history | `orders`: who, total, status · `order_items`: **copy** of name + price at the time of purchase · `idempotency_keys`: remembers each checkout attempt and its answer · `outbox`: "order.created" notes waiting to be sent to RabbitMQ |
| **notifications** | Confirmation emails (runs in the worker) | `sent_notifications`: which order events already got their email, so a repeat is skipped |
| **ai** | The shopping assistant (chat) | **Nothing.** It has no database: it only *asks* catalog, inventory, cart and orders through their services, like any other module |

Products also have a **category** (footwear, electronics…). Products without one are "not listed yet":
search and the assistant never show them. That hides the 200,000 load-test products from the demo.

**What lives in RabbitMQ** (jobs in transit, stored on disk):

| Queue | What waits there |
|---|---|
| `notifications.order-created` | "send the confirmation email for order X" jobs |
| `….retry` | jobs that just failed: they wait 5 s, then go back to the main queue |
| `….dlq` ("dead letter queue") | jobs that failed 12 times (or are unreadable), parked for a human |

**What lives in Redis** (copies and counters only; losing Redis loses nothing important):

| Key | Example | Lives for | Owner |
|---|---|---|---|
| Cached product page | `catalog:product:v2:42` → the product's JSON | ~60 s | catalog |
| Cached "doesn't exist" | `catalog:product:v2:999999` → null | ~10 s | catalog |
| Failed logins per email | `identity:login-failures:<hash of email>` → 3 | 15 min | identity |
| Chat messages per user | `ai:chat:<user id>` → 4 | 1 min | ai |

(`v2`: the key's version went up when products got a category, so old cached copies without it are simply never read again.)

Stock, orders, carts and idempotency keys are **never** in Redis: they must survive a crash and be exact.

**Why separate databases?** Later, any module can become its own service (microservice) just by
moving its database. Nothing else has to change, because nobody else reads its tables.

**The cost of that choice:** a single database transaction can't cover two modules. Checkout touches
inventory *and* orders, so it needs an "undo" step if something fails (see §5F).

---

## 5. The journeys: what happens step by step

Every request starts the same way:

```
Request → NGINX → API → [0] Which module?     → [1] Is the user logged in?  → [2] Is the input valid?  → module does the work → MySQL
                          (NestJS matches the      (checks the token's          (unknown fields are
                           URL path, see below)     signature, no DB needed)     rejected → 400)
```

NGINX does **not** pick the module; it only forwards to the app. Inside the app, NestJS matches the path:

| Path | Module |
|---|---|
| `/auth/...` | identity |
| `/products...` | catalog |
| `/inventory/...` | inventory |
| `/cart...` | cart |
| `/checkout`, `/orders...` | orders |
| `/ai/...` | ai |
| `/health/...`, `/metrics` | monitoring |

After the microservice split, these same path rules move into NGINX / an API gateway, which then sends
`/cart` to the cart *service*, `/products` to the catalog *service*, and so on.

### A. Sign up

```
1. Customer sends email + password
2. identity: hash the password with Argon2id (slow on purpose, ~30 ms, so stolen hashes are hard to crack)
3. Save user (email + hash) in identity.users          ← the real password is never stored
   - email already exists? The database's "unique" rule says no → 409
4. Create two tokens and send them back (see B)
```

### B. Login, and the two tokens

```
1. Customer sends email + password
2. identity asks Redis: "has this email failed 5 times in the last 15 min?"
   - yes → 429 "too many failed logins" right away, WITHOUT the expensive password check
     (so a guessing flood can't eat our CPU either)
3. identity: find user, check the password against the stored hash
   - unknown email? Still do a fake check, so the answer takes the same time
     (otherwise an attacker could tell which emails have accounts by timing)
   - wrong → count +1 in Redis.  Right → reset the count.
4. Return:
   • ACCESS TOKEN  : valid 15 min. A signed note: "user 123, role customer".
                     Stored NOWHERE on the server. The signature proves we made it.
   • REFRESH TOKEN : valid 30 days. A long random string. Server stores only its hash.
```

Analogy: the **access token** is a festival wristband: security just looks at it, with no phone call needed.
The **refresh token** is the ticket you show at the gate to get a new wristband when the old one expires.

### C. Getting a new access token (refresh)

```
1. Customer sends refresh token
2. identity: find it by its hash. Mark it USED (works only once)
3. Give back a new access token + a NEW refresh token
4. If someone sends an already-used refresh token again → it was probably stolen
   → cancel ALL tokens from that login → everyone must log in again
```

### D. Browse and search products (no login needed)

```
1. GET /products?q=leather boot
2. catalog: ask MySQL using the search index (FULLTEXT) on name + description
3. Return 20 products + a bookmark ("nextAfter") for the next page
```

**Filtered search (`GET /products/search?q=shoes&category=footwear&maxPriceCents=300000&sort=price_asc`)**
is the same search plus category, price range and sorting, with up to 20 results. The AI assistant's
`search_products` tool uses it. Since Phase 12 it is answered by **OpenSearch** (typos forgiven, ranked), with MySQL
as the backup: see §U.

**Opening one product page (`GET /products/42`) uses the cache ("cache-aside"):**

```
1. catalog asks Redis: "do you have product 42?"
   ├─ yes (HIT)  → return it. MySQL is not touched.
   └─ no  (MISS) → read MySQL → save a copy in Redis for ~60 s → return it
2. 500 people miss the same product at the same moment? Only ONE of them reads MySQL;
   the other 499 wait for that answer ("request coalescing"). Otherwise an expiring
   popular product would hit MySQL 500 times at once ("cache stampede").
3. Redis down or slow (>200 ms)? Skip it and read MySQL. The shop keeps working.
```

**Admin changes a price (`PATCH /products/42`):** write MySQL first, then **delete** the Redis copy.
The next visitor gets a miss and loads the new price.

**Money never comes from the cache.** Cart totals and checkout read prices straight from MySQL. A product
page can be a few seconds stale; the amount we charge can't.

**Pages use a bookmark, not page numbers:** "give me 20 products after id 5,000". The database
jumps straight there. "Skip 5,000 and give me 20" would read 5,000 rows and throw them away.

### E. Add to cart

```
1. PUT /cart/items/42  { quantity: 2 }   (must be logged in)
2. cart: asks catalog "does product 42 exist?"   ← existence, NOT stock
3. Save in cart.cart_items (or update the quantity)
4. Viewing the cart: cart asks catalog for CURRENT prices (prices are never stored in the cart)
```

**Why doesn't adding to cart check stock?** A cart is a wish list, not a reservation: adding an item
doesn't hold it for you. Stock changes every second during a drop, so "5 left" at add-to-cart could be 0
at payment. The only check that can *guarantee* anything is the one at checkout (§F step 4), so that's
where inventory is asked. Trade-off: a customer can learn at checkout that it sold out. Shops soften that
by showing "only 3 left" on the product page, which is information only.

### F. Checkout ⭐ (the most important flow, know this one by heart)

The customer sends `POST /checkout` with an **Idempotency-Key**: a random id the app creates once
per "Buy" press and reuses if it has to retry.

```
 Step                                                   Data touched
 ───────────────────────────────────────────────────    ─────────────────────────────
 1. CLAIM THE KEY                                        orders.idempotency_keys
    Save "user + key = in progress".
    Seen this key before?
      - already finished → send the SAME answer again (no new order)
      - still running    → 409 "processing, retry shortly"

 2. READ THE CART                                        cart.cart_items
    Empty? → 400

 3. GET REAL PRICES                                      catalog.products
    Prices always come from the catalog, never from the customer.

 4. TAKE THE STOCK  (all items, or none)                 inventory.stock + reservations
    For each item, ONE database command:
      "subtract 1, ONLY IF at least 1 is left"
    Database says "done" → reserved.  Says "0 rows changed" → sold out → 409, nothing taken.
    Write down "order X took these items" (reservations).

 5. CREATE THE ORDER  (one transaction = all or nothing) orders.orders + order_items
    Save order (status "pending_payment") + items        + outbox + idempotency_keys
    + an "order.created" note in the outbox (for the email, see §5H)
    + mark the key "completed" with the answer.

 6. If step 5 fails → UNDO step 4: give the stock back   inventory (compensation)

 7. Remove the bought items from the cart                cart.cart_items
 8. Answer 201 with the order
```

**Why step 4 can't oversell:** checking and subtracting happen in **one** command, inside the database.
Nobody can sneak in between "is there 1 left?" and "take it".
Analogy: a vending machine checks and drops the can in one move. Two people can't both get the last can.

**What the naive version does wrong:** it reads "57 left", decides in the app, then writes "56". Fifty
buyers read 57 at the same moment and all write 56. **Measured: 474–499 sold out of 100**, and the stock
still showed a normal-looking 0.

**Why the idempotency key matters:** the network can lose the *answer*. The customer can't tell whether
the order was made, so they press again. With the same key, the second press gets the first answer
instead of a second order. **Measured: 3,000 double-clicks, 0 duplicate orders.**

### G. My orders

```
GET /orders → orders module returns only YOUR orders, newest first, with a bookmark for paging.
Asking for someone else's order id → "not found" (we don't even admit it exists).
```

### H. After "Buy": the confirmation email (in the background)

The customer already has their 201 answer. Everything below happens without them waiting:

```
 1. OUTBOX     checkout saved an "order.created" note in the SAME transaction as the order
               → order exists  ⇔  note exists. Never one without the other.
 2. RELAY      the worker checks the outbox every 0.2 s, takes up to 100 unsent notes
               (FOR UPDATE SKIP LOCKED: several workers can share the work without
               fighting over the same rows), sends them to RabbitMQ, waits until RabbitMQ
               confirms "stored", then marks them sent.
 3. QUEUE      RabbitMQ keeps the job safely on disk until a consumer takes it.
 4. CONSUMER   the worker takes up to 20 jobs at a time ("prefetch"). For each:
                 already 'sent' in sent_notifications?  → skip (it's a repeat)
                 the customer's email (in the event; older events: ask identity)
                 CLAIM it: insert a 'sending' row (event id = primary key: only ONE copy can)
                   lost: 'sent' → skip · 'sending' → retry in 5 s (the winner may crash)
                   a 'sending' claim older than 60 s → its worker died: take it over
                 send the email via SMTP → Mailpit (failed → delete the claim, retry later)
                 mark the row 'sent'
                 tell RabbitMQ "done" (ack). Only now is the job removed.
 5. FAILURE    mail server down? → job goes to the retry queue, comes back 5 s later.
               Failed 12 times (~1 min)? → parked in the dead-letter queue for a human.
```

**Why not just send the email inside checkout?** Two reasons:
- **The customer waits** for the mail server on every order.
- **Two systems, no shared transaction.** If the order saves and then the mail server fails, the customer sees
  an *error* for an order that *was* created, and the email is never sent. This is the "dual write problem".

**Why can a job arrive twice?** If the worker crashes after RabbitMQ stored a message but before marking
the note "sent", the note is sent again. That's called **at-least-once** delivery. It's fine because the consumer
skips event ids it has already handled (an **idempotent consumer**). Analogy: the postman may ring twice,
but you only sign once.

**Why claim before sending? (E17)** Until then the consumer checked "already sent?", sent, then recorded it. Copies
of the same event handled at the same moment all passed the check: 10 copies of 20 events → **196 and 169 emails**.
Claiming first (one atomic INSERT decides who sends): **20 of 20**, twice, and 50 of 50 with 20 copies each. Like
writing your name on the task board before starting, so nobody else does the same job. Still "at least once": a
worker that dies between sending and marking 'sent' gets its claim taken over after 60 s, and that email goes twice.

**Why does the API not talk to RabbitMQ at all?** So that RabbitMQ being down can never fail a checkout.
The API only writes to MySQL; the worker deals with RabbitMQ.

### I. Cleanup jobs (worker, every 60 s)

| Job | Why |
|---|---|
| Fix **stock reservations** still "reserved" after 10 min: release them if the order doesn't exist or was cancelled, commit them if it was paid | If the API crashed between "take stock" and "save order" (the Phase 1 gap), or between "order decided" and "stock updated" (Phase 4), the stock was stuck |
| Delete **idempotency keys** older than 24 h | Nobody retries yesterday's click; the table would grow forever |
| Delete **sent outbox notes** older than 7 days | Kept only for debugging |

Every job is safe to run twice at the same time, so several workers need no coordination.

### J. Paying with Razorpay ⭐ (Phase 4)

```
 1. "Pay"  POST /orders/:id/payment            our API → Razorpay: create a Razorpay order (₹ in paise)
           (your own unpaid order, ≥ 60 s before it expires; a second click reuses the same Razorpay order)
 2. The browser opens Razorpay Checkout → the bank page (redirect mode: same tab, no pop-up)
 3. Razorpay takes the money, then tells us, in ANY order and maybe MORE THAN ONCE:
      a. WEBHOOK   Razorpay → POST /payments/razorpay/webhook       ← the source of truth
                   signature = HMAC-SHA256(raw body, webhook secret); wrong → 400
      b. BROWSER   back to POST /payments/razorpay/callback (or /confirm)
                   signature = HMAC-SHA256("order_id|payment_id", key secret) + we ask Razorpay
 4. Both end in applyPayment():
      save the payment (keyed by Razorpay's payment id)
      UPDATE orders SET status='paid' WHERE id=? AND status='pending_payment'
        1 row  → paid: stock "committed" (sold for good)
        0 rows → already paid by this payment → duplicate (nothing happens)
               → paid by ANOTHER payment, or order cancelled → refund this one (worker sends it)
 5. Worker, every 30 s: unpaid after 15 min? First ask Razorpay "was it paid?" (lost webhook),
    then cancel + give the stock back. Can't reach Razorpay → don't cancel, try next round.
```

**Analogy:** the browser is the customer saying "I paid at the counter"; the webhook is the bank's own SMS to the
shop. We believe the bank, keep listening until it gets through, and count each payment once.
**Measured (E4):** 100 webhooks for one payment at once → exactly 1 "paid", 6/6 runs; a live webhook was processed
in 58 ms; the expiry job cleared 39,807 abandoned orders in ~8 min.
**Since Phase 8** steps 1–4 run in the separate payments service, and "paid" reaches the order through an event (§Q).

### K. A drop and its waiting room ⭐ (Phase 4.5)

```
 Admin: POST /drops {productId, startsAt, maxPerCustomer, admitPerSecond | maxShoppers}
 Anyone: GET /drops → name, price, stock, start time + the SERVER's clock (for the countdown)

 1. Join the line   POST /drops/:id/queue   (opens 10 min before the start; repeat the same call to ask "my turn?")
    Redis Lua script: your ticket if you have one, else INCR → a new number. One per customer.
 2. Who's called?
      time-based:        tickets ≤ seconds since start × admitPerSecond   (pure arithmetic, no job)
      "one out, one in": at most maxShoppers called at once; a place frees when one buys / sells out / 60 s pass
 3. Called → a signed pass (HMAC: drop, user, ticket, expiry)
    Sold out (Redis counter ≤ 0) → no ticket, "soldOut"; the line reopens if stock comes back
 4. Checkout {dropPass}, in this order (cheapest first):
      a. quantity ≤ maxPerCustomer · valid pass (or: not started yet → 409)            no database
      b. Redis door counter: "take 1 if ≥ 1 left" (Lua) → at 0: "sold out", MySQL never touched
      c. prices · INSERT drop_purchases (drop, user): primary key = one purchase per customer
      d. the normal checkout: reserve stock (MySQL decides), order, outbox
    Redis down → the line answers 503 (fail closed), the counter is skipped (fail open);
    stock is decided in MySQL either way, so it can't oversell. The counter is reset from MySQL every 10 s.
```

**Analogy:** a bank's token machine. Everyone takes a number; the screen calls numbers at the speed the counters can
serve; only the called number can go to the counter.
**Measured (E5):** healthy runs: checkout p50 0.26 s with the room vs 3.7 s without. A bad run without it: 259 timeouts,
and ~255 of those customers had actually bought.

### L. Chat with the AI shopping assistant (Phase 3.5)

`POST /ai/chat` with the conversation so far (plain text only). You must be logged in, because the assistant
can fill *your* cart.

```
 1. LIMITS     Assistant switched on (GEMINI_API_KEY set)? No → 503.
               More than 10 messages this minute (Redis counter)? → 429, before any AI call.
 2. LOOP       Up to 5 rounds:
                 send Gemini: our rules ("system prompt") + the conversation + 5 tool descriptions
                 Gemini answers in words?          → done
                 Gemini asks for a tool instead    → our code checks the inputs and runs it:
                     search_products       → catalog (filtered search, max 5 results)
                     get_product_details   → catalog (cached product page)
                     check_stock           → inventory
                     add_to_cart           → cart       (YOUR cart: the user id comes from the token)
                     get_order_status      → orders     (YOUR orders only)
                 send the tool's result back, and go round again
 3. ANSWER     { reply, product cards, which tools ran, rounds, tokens, time }
```

**The AI never runs anything itself.** It can only *ask*, and our code decides. Analogy: a shop assistant
who can't enter the stockroom. They hand a slip to the clerk, who checks it before fetching anything.

**Safety comes from code, not from the AI behaving well:**
- **Whose data:** taken from the login token, never from the AI. Asked "show me user 5's orders", the tool
  still returned only the logged-in user's orders.
- **Bad inputs** (quantity 50, unknown tool, extra fields like `user_id`) are rejected by the checks and sent back
  to the AI as an error, so it can fix them.
- **No checkout or payment tool:** the AI can fill a cart, but spending money stays a human click.
- **AI provider down or over its limit:** a clean "assistant is busy" error. The shop itself is unaffected.

Every round and every tool call (name, inputs, result, time) is written to the API log:
`docker compose logs -f api`. Full details are in [AI_LEARNING.md](AI_LEARNING.md).

### N. The storefront (Phase 5): React + Tailwind at /shop/

```
 Browser ── /shop/…  ─► NGINX: apps/web/dist (index.html for every page, hashed assets cached 1 year)
        └── /products, /cart, /checkout, /drops, /ai… ─► API (same origin, no CORS)
 Login:    tokens in localStorage · 401 → ONE shared refresh (the API rotates refresh tokens)
 Checkout: Idempotency-Key kept across retries + expectedTotalCents → POST /orders/:id/payment → Razorpay (redirect)
           → API /payments/razorpay/callback?return=shop → /shop/orders/:id?payment=paid
 Drops:    countdown on server time · POST /drops/:id/queue repeated every 1–5 s · admitted → Buy now with the pass
 Chat:     POST /ai/chat/stream, read line by line (NDJSON)
```

Run: `cd apps/web && npm run dev` → http://localhost:5173/shop/ (or `npm run build` → http://localhost:8088/shop/).
**Measured (E8):** 122.5 KB gzip of JavaScript on the first visit; code splitting saved only ~0.8 KB (the libraries are the
weight).

**Admin area** (`/shop/admin`, admin role only; the API checks the role on every call):

```
 Overview  GET /admin/orders/stats (orders + money per status, last 24 h)    ~130 ms: counts all orders
 Orders    GET /admin/orders?status=&before=  (all customers, with emails)    ~4 ms: keyset paging
 Products  /products/search + GET /inventory?productIds=… (1 call for all stock) · POST/PATCH /products · PUT /inventory/:id
 Drops     POST/PATCH/DELETE /drops (delete → 409 once anyone bought) · GET /drops/:id/stats every 2 s
           line from Redis (tickets, called, shopping) + purchases and stock from MySQL + the Redis door counter
 Staff     POST /drops/:id/queue → 403 staff_cannot_join_drops (normal products stay buyable)
```

### M. Running on Kubernetes (Phase 7-light)

`./k8s/up.ps1` creates a one-node cluster (kind), loads the image, makes a Secret from `.env`, starts MySQL, Redis, RabbitMQ
and Mailpit, runs the migrate and seed Jobs, then the API and the worker. API: http://localhost:8089.

```
 Deployment "api": 1–4 pods (HPA: +pods when average CPU > 60% of the 500m request)
   startup/liveness /health/live (checks nothing external) · readiness /health/ready (pings the databases)
   rolling update: a new pod is ready before an old one stops
   stopping pod: preStop 5 s → SIGTERM → drain 5 s (keeps serving, says "Connection: close" + not ready) → close
   every connection closes after 500 requests, so clients spread onto newly added pods
 MySQL connections: pods × 7 module pools × DB_POOL_SIZE (2) + worker must stay under 151
```

**Measured (E7):** rolling restart at 200 req/s: 27–67 failed requests without shutdown handling, 0 with the drain (6/6).
New pods got almost no traffic until connections were recycled. 5 pods at pool size 5 exhausted MySQL (761 of 1,000
checkouts failed); at pool size 2, 5 pods use 72–75 connections.

### O. Rate limiting (Phase 6): every request, before it does any work

```
 Browser / script ──► NGINX: has a token? count it in that token's bucket (50/s, burst 100)
                       too many → 429 right here (~0.6 ms, Node never sees it)
                   ──► API guard (after the login check):
                       which bucket? auth (login/register/refresh, per IP) · checkout (per user) · default
                       whose? logged-in → user id · logged-out → IP (X-Real-IP from NGINX)
                       Redis Lua: refill (time passed × rate, max = capacity), take 1 token
                       no token left → 429 + Retry-After · Redis too slow → this pod's own bucket decides
                   ──► the route (database, Argon2, payments…)
 Never limited: /health, /metrics, payment webhooks, lab routes.
```

**Measured (E9):** one scraper at 1,500 searches/s next to 50 shoppers. No limiter: 1,033–2,161 of ~3,000 shopper requests
failed. App limiter only: 0–355 failed, but p95 4.5–10 s (Node busy refusing; 18,373 leaked via fail open). Edge limit +
backup bucket: shoppers p95 7.0–7.2 ms, 0 errors (3 of 4 runs).

### P. Two-step login with an authenticator app (Phase 6b)

```
 Turn on (Security page, signed in):
   POST /auth/2fa/setup   → new secret (stored AES-GCM encrypted, not active yet) → QR code drawn in the browser
   POST /auth/2fa/enable {code}  → first code proves the phone has it → ON + 10 backup codes (shown once, stored as HMACs)
 Log in:
   POST /auth/login {email, password}  → Argon2 check → 2FA on? → { twoFactorRequired, challengeToken (5 min) }, no tokens
   POST /auth/login/2fa {challengeToken, code}
       reserve an attempt: UPDATE … failed_codes + 1 WHERE failed_codes < 5 AND not locked   (0 rows → 429, locked 15 min)
       code = HMAC-SHA1(secret, 30 s step) for step −1, 0, +1 and newer than the last used step?  or an unused backup code?
       yes → mark the step used, reset the counter → access + refresh tokens   ·   no → 401 (the attempt stays counted)
 Turn off / new backup codes: need a current code (wrong code → 400, so clients don't "refresh and resend")
```

**Measured (E10):** server clock within −214 … +112 ms of real time (tolerance ±30 s). Code step 13.7–41 ms p50.
30 guesses at once → exactly 5 checked (naive read-then-update: 30 of 30).

### Q. Payments as its own service (Phase 8)

Since Phase 8, journey J runs in a separate app, `apps/payments` (port 3002), with its own database user. NGINX sends
`/orders/:id/payment` and `/payments/*` there; everything else still goes to the shop.

```
 1. "Pay"   NGINX → payments → shop  GET /internal/orders/:id  (X-Service-Token; 1 s timeout, 1 retry, breaker 5 → 10 s)
            shop answers {amount, owner, status, payBy} → payments creates the Razorpay order
            shop can't answer → 503 "try again shortly", nothing created
 2. Webhook / callback → payments: save payment + event "payment.captured" in ONE transaction (outbox) → 200
 3. Relay (every 200 ms) → RabbitMQ → shop worker:
      mark order paid (conditional UPDATE) + reply event "order.payment_result" in ONE transaction, then commit stock
 4. Payments reads the reply: "paid" → done · "paid_by_other" / "cancelled" → refund
 5. Shop worker, every 30 s: overdue order? ask payments POST /internal/orders/:id/reconcile first
      paid after all → keep · payments can't answer → keep, try next round · not paid → cancel, free the stock
 /internal/* from outside → 404 at NGINX.
```

**Analogy:** the bakery next door. One phone call when the customer is at the till ("how much is order X?"); notes in a
mailbox for everything else, so nothing is lost if one shop is closed for a minute.
**Measured (E11):** the hop costs ~0.7–0.9 ms (p99 8–26 ms). Order paid ~95–112 ms after the webhook. Shop down 60 s:
60/60 webhooks accepted, orders paid 4–5 s after restart. Payments down: browsing and checkout unchanged. Frozen shop:
Pay fails in 2.1 s × 5, then ~3 ms (breaker).

### R. The front door: NGINX, then the API gateway (Phase 9)

```
 Browser ──► NGINX :8088  /shop/* → files (still works if everything behind it is down)
                          API     → flood limit per token (50/s) → Kong
             Kong         public routes (browse, drops, login, register, refresh, webhooks)  → no token needed
                          /orders/:id/payment, /payments/razorpay/confirm                       → payments, token needed
                          /internal/*, /metrics                                                 → 404
                          everything else                                                       → shop, token needed
                          token check = HS256 signature + issuer "scalecart" + not expired → else 401 right here
                          every request gets X-Request-ID (sent to the services, logged, echoed back)
             shop / payments: still verify the token (audience, role): the gateway is the first wall, not the only one
```

**Analogy:** hotel reception. Fake ID cards are turned away at the desk, so the rooms never see them.
**Measured (E12):** +0.1–1.2 ms per request. A flood of 1,000 forged tokens/s: shop CPU 15–16% with Kong vs 50–52%
without. Gateway stopped: no API at all (the shop's pages still load); restart ~4 s of errors; live config change via
the admin API: 0 errors.

### S. Following one request everywhere: tracing (Phase 10)

```
 Kong        starts the trace (or continues one), adds X-Trace-Id to the response, passes "traceparent" on
 payments    span per request; calls to the shop carry traceparent → the shop's spans join the same trace
 every app   automatic spans for HTTP in/out, MySQL, Redis, RabbitMQ (OpenTelemetry), sent to Jaeger in batches
 outbox      the event's row stores the request's traceparent → the relay publishes INSIDE that trace →
             RabbitMQ message headers → the consumer continues it (and its reply event does the same)
 sampler     a NEW trace only starts at a request or a message: the relay's polling and jobs are never traced
 Jaeger      http://localhost:16686 — search by service, or paste an X-Trace-Id
```

**Analogy:** a parcel tracking page: every depot it passed, with times, under one tracking number.
**Measured (E13):** Pay p50 321 ms, of which Razorpay's API 265 ms (79%) and the shop lookup 2.6 ms. A planted 3 s
lock found from one trace (3 of 3). 59 of 60 payment traces complete across RabbitMQ. Cost at 300 req/s: shop CPU ≈39%
→ ≈53% (every request) / ≈49% (10% sampled). Jaeger down: 0 failed requests.

### T. Logging in, since identity is its own service (Phase 11)

```
 POST /auth/login     Kong → identity: Argon2 check (+ 2FA) → access token signed with identity's PRIVATE key
                      (RS256, header kid = key id, claims: user id, role, email) + refresh token
 any other request    Kong checks the token with identity's PUBLIC key for that kid → shop / payments check it again
                      with the public keys from /.well-known/jwks.json (kept in memory; fetched again when a new kid
                      shows up). No call to identity per request.
 checkout             the email from the token goes into the order.created event → the confirmation email never needs
                      identity (an outage can't lose it)
 admin order list     emails asked from identity (GET /internal/users?ids=…, service token); identity down = list
                      without emails, not an error
 key rotation         node infra/identity/new-signing-key.mjs --rotate → Kong reload + identity restart → old tokens
                      still valid → --prune after 15 min
```

**Analogy:** only the passport office has the stamp; every border guard has a picture of it to compare against.
**Measured (E14):** 15 logins/s next to shoppers: shoppers' p95 14–15 ms, 0 errors (before the split: 6–7 s, timeouts).
Identity down 60 s: signed-in shoppers 100% ok; confirmation emails first lost, then fixed (sent within 0.3 s).
RS256 check ~154–167 µs vs HS256 ~113–124 µs. Key rotation under traffic: 0 errors.

### U. Searching, with a search engine next to MySQL (Phase 12: CQRS)

```
 admin edits a product   PATCH /products/42 → MySQL: the product row + a "product.changed" note in the catalog
                         outbox, in ONE transaction (write side = the truth)
 worker                  outbox relay → RabbitMQ (search.product-changes) → indexer reads product 42 FRESH from
                         MySQL → puts it into OpenSearch (or removes it if it's gone). Old or repeated
                         notes do no harm: it always copies the latest row.
 GET /products/search    OpenSearch answers (read side): typos forgiven, name counts 3× more than description,
                         category / price filters, sort. Header X-Search-Source says who answered.
 GET /products/search/facets   counts per category and price range for the filter sidebar (one query)
 OpenSearch slow / down  circuit breaker → MySQL FULLTEXT answers instead (exact words only), but at most 4 at once
                         ("bulkhead"); more → quick 503 search_busy, so the backup can't drown MySQL and checkout
 rebuild the index       docker compose run --rm migrate node dist/reindex.js → copies all products into a NEW
                         index, switches the "products" name over in one step, copies what changed meanwhile, deletes
                         the old index. Searches never see a half-built index.
 prices, cart, checkout  always MySQL (the copy may be a moment behind; money never trusts it)
```

**Analogy:** MySQL is the warehouse ledger; OpenSearch is the shop-window catalog, reprinted from the ledger whenever a
change note arrives. If the catalog is missing, the clerk checks the ledger by hand: slower, and only a few at a time.
**Measured (E15):** 20 test queries found 20/20 on OpenSearch vs 9/20 on MySQL (MySQL found 0 of 9 typos). 50
searches/s: p50 9–10 ms, MySQL CPU ~5% (MySQL FULLTEXT alone: 100–124% CPU). Facets p50 12–18 ms vs 32–72 ms.
OpenSearch stopped for 30 s: 97–99% of searches still answered (by MySQL), the rest a quick 503. Re-index of 200k
products under traffic: 8.7–37 s, the switch itself caused no errors. An admin's edit shows up in search after p50
0.8 s (p95 1.2–1.4 s). Bugs found by the tests: the circuit breaker re-opened itself on late timeouts (2,362× in one
run); a stopped OpenSearch made the cart fail through slow DNS lookups clogging Node's thread pool (fixed: 0 failures);
Kong kept recreated containers' old IPs (fixed with `KONG_DNS_VALID_TTL`).

### V. Reading from a copy of the database (Phase 13: read replica)

```
 mysql (primary)          every write; cart, checkout, prices, stock, payments; filling the product-page cache
   │ binary log (every committed change, with a GTID = a unique id per transaction)
   ▼
 mysql-replica            a read-only copy (super_read_only: even root can't write), a few ms behind
                          product lists, admin dashboard + order list, the search backup (MySQL FULLTEXT), "My orders"
 worker                   stamps the time into replication_heartbeat on the primary every 250 ms
 shop (ReadReplica)       every second reads that stamp FROM THE REPLICA: now − stamp = how far behind it is
                          ok (≤ 2 s behind)        → those reads go to the replica
                          behind / down            → they go to the primary, but at most 4 at once; more get a
                                                     quick 503 "read_busy" (bulkhead: the primary is for checkout)
 checkout                 after the order commits: remember the primary's executed GTIDs for this customer (Redis,
                          10 s)
 "My orders" (that user)  ask the replica WAIT_FOR_EXECUTED_GTID_SET(those GTIDs, 50 ms): has it → replica; not yet
                          → primary. So a customer always sees the order they just placed.
```

**Analogy:** the original ledger stays with the cashier; the front desk reads a photocopy that is reprinted every few
milliseconds. A customer who just paid is checked against the original until the copy shows their payment.
**Set up:** `docker compose up -d` runs `replica-setup` (idempotent): the clone plugin copies the primary, then
replication starts and the copy is made read-only. Switches: `READ_REPLICA=off` (every read on the primary),
`READ_FALLBACK_CONCURRENCY`, `READ_YOUR_WRITES=off` (only to show the stale-read bug).
**Measured (E16):** copy 4–13 ms behind (p50, idle). Moderate load: primary CPU 82–84% → 19–27%. Without
read-your-writes 18–76 of 100 customers didn't see the order they had just placed; with it 0 of 194 (wait 0.8 ms on
average). Found: an overloaded replica was marked "down" and its reads flooded the primary (checkout p50 22–30 s);
with the bulkhead checkout p50 0.6–0.7 s at the same load.

### W. Orders split over two MySQL servers (Phase 14: sharding)

```
 customer id ──sha256 % 64──▶ bucket 0-63 ──map (shard_buckets, re-read every 1 s)──▶ shard 0 | shard 1
 order id    ──6 bits of the id are the bucket──────────────────────────────────────▶ same map

 shard 0   mysql / scalecart_orders            buckets 0-31 (+ the map table)
 shard 1   mysql-orders-1 / scalecart_orders   buckets 32-63
 (catalog, stock, carts, drops: still one database each on mysql; only orders are sharded)

 checkout          claim key + order + lines + outbox event: all on the customer's shard, one normal transaction
 "My orders"       the customer's shard only
 payment webhook   order id → bucket → shard (old ids without a bucket: hinted shard, then ask every shard)
 admin list/stats  ask every shard at once, merge newest first / add up   (scatter-gather)
 worker jobs       outbox relay, payment expiry, cleanup: every shard
 a shard is down   its customers: 503 at once (circuit breaker); others: normal; admin: answer + unavailableShards
 a shard is slow   reads give up after 2 s (SHARD_READ_TIMEOUT_MS) → 503 / partial answer
 move a bucket     node dist/move-bucket.js --buckets 32-39 --to 0
                   map 'moving' (new writes 503) → wait 2 s → freeze the fence (waits for writes in progress)
                   → copy → verify → switch the map → delete the old copy
```

**Analogy:** one phone book becomes two thinner books (A–M, N–Z). You always know which book a name is in, so you
open only that one. "How many people live in the city?" means opening both. Moving a letter to the other book: stop
writing that letter for a moment, copy the pages, check them, change the index card, tear out the old pages.
**Measured (E18):** two servers on the same laptop disk: no more writes (416 vs 441/s, the shared disk is the limit);
with each server's CPU the limit (0.5 CPU each): 101 → 195 and 122 → 241 checkouts/s (about 2×). Moving ~9–10k
orders under traffic: writes of a bucket paused ~2.2–3 s, 0 lost in 7,799 orders. Shard down: the other half
unaffected, and with the breaker 0 hanging checkouts (was 846). Found: a slow shard hung pages (fixed: deadline +
breaker), `ER_SERVER_SHUTDOWN` → 500 (fixed), a moved in-progress key blocked a customer's retry (fixed).


### X. A CDN in front of the shop (Phase 15)

```
 shopper ─(next door)─▶ cdn-edge :8098 ─(+160 ms round trip, tc netem)─▶ lb → Kong → API      with a CDN
 shopper ─(next door)─▶ far-origin :8097 ─(+160 ms, no cache)──────────▶ lb → Kong → API      "no CDN"

 API says who may keep a copy (Cache-Control):
   every response by default       private, no-store                       (set before any guard; errors too)
   product list/search/page        public, max-age=0, s-maxage=30, stale-while-revalidate=30, stale-if-error=300
   /media/products/<id>/<v>/<w>.webp   public, max-age=31536000, immutable  (new photo = new version = new URL)
 edge:
   copy marked public              keep it, answer repeats itself (X-Cache-Status: HIT)
   many misses for one URL         one goes to the origin, the rest wait (cache lock)
   origin failing / copy expired   serve the old copy (STALE), refresh in the background
   request with a login token      never from the cache, never stored (BYPASS)
 photos: original 1600 px in the media volume (stand-in for S3) → resized to 320/640/1280 WebP on request,
         at most 2 at once + 16 waiting, the rest a quick 503 media_busy (bulkhead)
```

**Analogy:** local shops keep the popular items on the shelf, so customers don't drive to the factory; the factory is
only called when a shop runs out. Personal orders are never stocked on the shelf.
**Measured (E19):** home page for a new visitor 2.1 s → 0.19 s once the edge is warm (the very first visitor gains
nothing). Without a CDN the origin managed ~1 visitor/s (photo resizing); with it 20/s at the same CPU, 82–83% hits.
Found: resizing on every miss ran the API out of memory (OOM-killed) → bulkhead. 200 shoppers on one new photo: 1
resize with the cache lock, ~20 resizes and ~180 refusals without. A price change shows on the edge within 30 s.
API stopped 40 s: 100% of browsing through the edge kept working, 0.2–0.5% without it.
---

## 6. How we watch it (observability)

| What | Where | Used for |
|---|---|---|
| `/health/live` | API | "Is the app alive?" Checks nothing else. |
| `/health/ready` | API | "Can it serve customers?" Pings all 5 databases. |
| `/metrics` | API → Prometheus → Grafana | Requests per second, response times (p50/p95/p99), errors, CPU, event-loop busy %, login hashing time, checkout outcomes (created / sold out / replayed), cache hits/misses, Redis errors |
| `/docs` | API | **Swagger**: a web page listing every endpoint, where you can try them. Log in, click "Authorize", paste the access token. |
| worker `/metrics` | worker → Prometheus | Outbox backlog (notes not yet sent), emails sent / retried / dead-lettered / duplicates skipped, **order → email delay**, RabbitMQ connected |
| RabbitMQ UI | http://localhost:15672 | Queues, how many jobs wait in each, message rates (user `scalecart`, password from `.env`) |
| Mailpit | http://localhost:8025 | Every confirmation email the shop sent |
| `x-instance` header | every response | Shows which copy of the app answered (useful once there are several) |

---

## 7. What's NOT built yet (be honest; interviewers respect it)

| Not yet | Today | Coming in |
|---|---|---|
| Live refund test | Refunds (late payment, paid twice) are proven with a fake Razorpay in tests, not yet against real Razorpay | next live session |
| "Your turn" push | The waiting room makes browsers ask "my turn?" every 0.5–5 s; in "one out, one in" mode freed places sit empty until then (line ~23/s instead of 50/s, E5b) | later (SSE / WebSocket) |
| Shared DB connections (ProxySQL) | Each pod has its own pools (7 × 2 connections); the pod count is capped by a connection budget (E7c) | next small phase |
| Waiting-room drop cache | `POST /drops/:id/queue` reads the drop from MySQL on every call; 2 calls got 500 (connect timeout) with 5 pods (E7c) | small fix |
| CDN extras | One edge location, a local stand-in for a real CDN; no purge (a price can be 30 s old at the edge); `index.html` is not cached at the edge, so every visit pays one long round trip; TLS not measured; photos are made on request and not stored resized; uploads are generated artwork, not real seller uploads (no pre-signed S3 URLs) | later |
| Browser end-to-end tests | The storefront has component tests with a fake API, no automated browser tests | Playwright |
| HttpOnly refresh cookie | The storefront keeps tokens in localStorage (demo trade-off) | small API change |
| 2FA extras | Sessions from before 2FA was turned on stay valid; no email alert on enable/disable/lockout; not mandatory for admins; no passkeys | later |
| More services | Only payments is split out (§Q) | later |
| Cheaper tracing | Every instrumentation in the auto package is on; tracing costs ~10 points of shop CPU at 300 req/s even at 10% sampling, ~14 when every request is traced (E13a) | next small step |
| Durable traces | Jaeger keeps 20,000 traces in memory; a restart loses them | with a real deployment |
| Two gateways | One Kong: down = no API, restart = ~4 s of errors (E12c/d) | later |
| Replica extras | One async replica: if the primary dies, nobody takes over automatically (no failover/promotion); the product-page cache still fills from the primary; a paid order's new status can be a moment stale in "My orders" (only checkout is remembered for read-your-writes) | later |
| Search extras | One OpenSearch node (no replica); stock isn't in the search copy (sold-out items still show); no synonyms ("trainers" ≠ "sneaker"); a typo in the first letter isn't forgiven | later |
| Sharding extras | Only orders are sharded; each shard is one server (no replica per shard, no failover); a *slow* shard still needs 20+ s to recover because checkouts accepted before the breaker opened stay queued (a per-shard in-flight limit would fix it, E18b); buckets are moved by hand (no automatic rebalancing); the two servers share one laptop disk | later |
---

## 8. How to tell it in an interview (2 minutes)

1. **What it is:** "Shop backend for flash sales: login, search, cart, checkout." (§1)
2. **Draw the boxes:** NGINX → API with 5 modules → MySQL with 5 databases, plus Prometheus/Grafana. (§2)
3. **Why 5 databases:** "Modular monolith: one app, but each module owns its data, so I can split it
   into microservices later. Trade-off: no transaction across modules, so checkout has an undo step." (§4)
4. **Walk through checkout:** key → cart → prices → take stock in one command → order in one transaction
   → undo on failure. (§5F)
5. **Prove it with numbers:**
   - Naive stock check: **~5× oversold**. One-command check: **exactly 100 of 100**, every run.
   - Double-clicks: **0 duplicate orders** out of 3,000 requests.
   - Login costs about **60× more CPU** than a product read (~22 logins/s per CPU). Even off the main
     thread it made other requests **8–11× slower** at p99, because they share the CPU limit.
   - Bookmark paging: **1 ms vs 70 ms** for deep pages.
6. **Say what's next:** cache, events, payments, autoscaling. (§7)

6b. **Phase 2 numbers:** the cache cut MySQL reads by **95–97%**. A burst of 2,000 requests stopped failing once
   Node's connection queue was raised from 511 to 4,096 (4,322 dropped attempts → 0). Database reads scale by
   adding *processes*; password hashing scales by adding *cores* to one process.

6c. **Phase 3 numbers:** with the email sent *inside* checkout, a 30 s mail-server freeze gave **60 customers an
   error for orders that existed** (47 never emailed). With the outbox: **0 errors, 0 lost, 0 duplicate emails**
   across a frozen mail server, a killed worker and a restarted RabbitMQ (9,480 orders).

6d. **Phase 3.5 numbers (AI assistant, single runs so far):** "running shoes under 3000" took **2 rounds, 2.8 s**.
   Each AI round took **1.2–1.8 s**, while our tools took **16–113 ms**, so the AI is the slow part. About
   **1,050 tokens** are sent before the user types anything (rules + tool descriptions). Google's free tier
   refused after **~5 AI calls in ~30 s**, and our API turned that into a clean "busy" message.

The detailed numbers are in [experiments/E1](experiments/E1-checkout-auth-and-queries.md),
[experiments/E2](experiments/E2-cache-adapters-scaling.md), [experiments/E3](experiments/E3-outbox-queue-failures.md) and
[experiments/E3.5](experiments/E3.5-ai-assistant.md).
Follow-up questions with answers are in [interview-notes/phase-1](interview-notes/phase-1-shop-core.md),
[interview-notes/phase-2](interview-notes/phase-2-caching-and-scaling.md),
[interview-notes/phase-3](interview-notes/phase-3-messaging-and-outbox.md) and
[interview-notes/phase-3.5](interview-notes/phase-3.5-ai-assistant.md).
