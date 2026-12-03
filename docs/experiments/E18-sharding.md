# E18 — Sharding the orders database

**Date:** 2026-12-01 · **Phase:** 14 · **Status:** done

## What was built

Orders are split by **customer** over two MySQL servers: shard 0 = the existing `scalecart_orders` on `mysql`, shard 1
= `scalecart_orders` on the new container `mysql-orders-1` (same limits: 2 CPUs, 1 GB).

```
customer id ──sha256 % 64──▶ bucket (0-63) ──map──▶ shard 0 | shard 1
order id ─── bucket is written into 6 bits of the UUIDv7 ──▶ same map
```

- Everything one checkout writes (idempotency key, order, lines, outbox event) belongs to one customer, so it is on one
  shard, in one ordinary transaction. No distributed transaction anywhere.
- The **bucket → shard map** is a table (`shard_buckets`) on shard 0; every process re-reads it each second.
- **Questions about every customer** (admin list, stats, overdue orders, outbox relay, cleanup) ask every shard at
  once and merge (scatter-gather).
- **Moving a bucket** (`node dist/move-bucket.js --buckets 32-63 --to 1`): mark the bucket `moving` (new writes get
  503 + retry in 1 s) → wait 2 s so every process has seen it → freeze the bucket's **fence** row on the old shard
  (waits for writes already inside their transaction) → copy → verify (counts, money, a checksum of the ids) → switch
  the map → delete the old copy.

## The first move: the existing orders, with the shop running

Buckets 32–63 to shard 1 (`load-tests/results/e18-initial-move.log`):

| Buckets | Orders moved | Took | Writes paused per bucket |
|---|---|---|---|
| 32 | 38,803 | 3 min 26 s | min 2,053 ms · median 2,214 ms · max 13,687 ms |

- After: shard 0 holds 36,166 orders (buckets 0–31), shard 1 holds 38,803 (32–63). 36,166 + 38,803 = 74,969 = the
  74,963 orders before + 6 placed during the smoke test. **Nothing lost, nothing doubled.**
- ~2 s of each pause is the deliberate wait for every process to see "moving". Bucket 36's 13.7 s: 11.3 s waiting to
  freeze its fence with no traffic running. Not explained; the usual suspect on this laptop is a commit stalled on
  Docker's virtual disk (E3e), but that was not proven.

## E18a — Do two servers take more checkout writes than one?

`apps/api/scripts/e18-shard-writes.ts`: only the orders-database part of a checkout (claim transaction + order
transaction with lines, outbox event and key update, fence checks included), 64 workers, 30 s, customers spread over
all 64 buckets, own databases on both servers. Run **inside the Docker network**, so Docker Desktop's port forwarder
is not part of the path. `one` = every bucket on `mysql`; `two` = buckets 32–63 on
`mysql-orders-1`. Alternated, 15 s pause between runs; MySQL CPU sampled from the host every ~5 s.

Earlier runs the same morning were thrown away: the laptop was on battery with the charger connecting and
disconnecting dozens of times (Windows event 105). The runs below had no power or sleep events.

### Both servers at their normal 2 CPUs (`e18a-final.jsonl`)

| Mode | Checkouts/s (5 runs) | Median | MySQL CPU during the runs (median of samples) |
|---|---|---|---|
| one server | 349 · 502 · 441 · 243 · 416 | **416** | mysql 130–191% of 200%, the other ~3% |
| two servers | 451 · 468 · 441 · 335 · 364 | **441** | each 45–117% |

**No real gain.** One server never used its full 2 CPUs, so CPU was not the limit. Both "servers" are containers on
the same laptop, writing to the same virtual disk, and every commit waits for that disk (fsync). A second server on the
same disk adds no disk. Real shards are separate machines with their own disks.

### Both servers limited to 0.5 CPU, so each server's CPU IS the limit (`e18a-cpu05.jsonl`)

| Run | one server | two servers | Note |
|---|---|---|---|
| 1 | 69 | 78 | first runs after the CPU change: p99 8.8 s and 18.4 s, both slow (warm-up) |
| 2 | 111 | 162 | charger event during the `one` run (16:59:36) |
| 3 | 101 | **195** | clean |
| 4 | 99 | 62 | `two`: a stall, both servers mostly idle (3–51% of 50%) for the whole run |
| 5 | 122 | **241** | clean |

During the `one` runs `mysql` sat at its cap (~49–50% of 50%); during the clean `two` runs both did (46–50%). Clean
pairs: **101 → 195** and **122 → 241**, about **2×**, p50 latency 508 → 220 ms and 504 → 232 ms.

**What this shows:** sharding multiplies what each server can do *when each server's own resources are the limit*. On
this laptop the shared disk is the limit at full CPU, so two servers didn't help there. The honest summary for an
interview: "it scales writes linearly when the shards are on separate hardware; I could only prove that by making CPU
the bottleneck, because my two servers share one disk."

## Finding: the single hot stock row hid everything else

The first E18b runs had every checkout buying **one** product. Before anything was done to the shards, checkouts of
**both** halves took p50 1.5–3.3 s while "my orders" took 9 ms. One trace (Jaeger) showed why:

```
   2 ms  claim (shard)                      1 ms + commit 93 ms
 100 ms  product lookup                     1 ms
         … 6.4 s waiting …
6536 ms  inventory: START, INSERT reservation
6537 ms  UPDATE stock … available >= ?      478 ms   ← every checkout queues on the same row (main server)
7074 ms  order transaction (shard)          ~70 ms
```

The stock row lives on the main server and is not sharded: 20 checkouts/s of one product queue on it (the E3e/E6 hot
row). That measures inventory, not sharding, so the runner (`load-tests/e18-shard-ops.mjs`) now spreads checkouts over
20 products.

## E18b/c/d — The shop under traffic while something happens to a shard

`load-tests/e18-shard-ops.mjs <slow|down|move>`: through NGINX, 40 logged-in customers (18–22 per half: "low" =
buckets 0–31 on shard 0, "high" = 32–63 on shard 1). Every second: 20 checkouts (Buy now, 20 products), 10 "my orders",
2 admin order lists. A checkout that gets 503/409 or no answer within 10 s is retried with the **same**
Idempotency-Key 1 s later, up to 15 times, like a careful client. At the end, every order the shop answered 201 for is
looked up in both shard databases. Rate limiting was switched off for these runs (one IP sends everything).

**In every run below: orders lost 0, orders on both shards 0** (1,379–2,704 orders per run).

Runs not used in the tables (all kept in `load-tests/results/`): `e18b-slow-fixed-1` and `e18b-slow-breaker-1`,
whose "before" phase was already broken for both halves (checkout p50 18.6 s and 26.8 s) before anything was done to a
shard (both were the first run after recreating the API container; not investigated); `e18c-down-breaker-1`, during
which the charger disconnected (17:51:47); `e18c-down-1` agrees with `e18c-down-2` while the shard is down, but in the
30 s after the start none of shard 1's "my orders" succeeded (0 of 200).

### E18b — one shard slow (shard 1 limited to 0.05 CPU for 30 s)

At 0.2 CPU and 20 checkouts/s nothing much happened (shard 1 checkout p95 109 → 218 ms), so 0.05 CPU.

**First version (one product, no deadline):** customers of shard 1 waited, and so did everyone looking at all shards:

| During the slow 30 s | shard 0 customers | shard 1 customers | admin list |
|---|---|---|---|
| my orders, p50 | 8–9 ms | 4.0–6.4 s (33 of 193 gave up at 10 s in run 2) | 3.9–6.4 s (10 of 60 gave up) |
| checkout, p50 | 29–30 ms | 8.2–14.5 s; 95–192 needed a retry after a 10 s timeout | |

**Fix 1: a read deadline** (`SHARD_READ_TIMEOUT_MS`, 2 s). A read that one shard hasn't answered in 2 s stops waiting:
"my orders" → 503 `shard_unavailable` (`reason: slow`); the admin list and stats answer with the other shards and list
the slow one in `unavailableShards`. The query itself keeps running on the server (MySQL can't be interrupted from
here cheaply); writes get no deadline (a half-finished checkout must not be abandoned; its client retries with the same
key).

**Fix 2: a circuit breaker per shard** (5 failures in a row → refuse that shard for 5 s → one trial call). Failures =
unreachable, or a read past the deadline. Checkout goes through it at its first step on the shard (the key claim), so
while it is open a shard 1 customer's checkout is refused in microseconds instead of joining the queue.

| shard 1 at 0.05 CPU | Deadline only (`e18b-slow-fixed-2`) | Deadline + breaker (`e18b-slow-breaker-2`) |
|---|---|---|
| shard 1 my orders | 156 of 194 → 503 (fast); 38 ok, p50 925 ms | 160 of 193 → 503 (fast); 33 ok, p50 992 ms |
| admin list | 49 of 61 partial (shard 1 missing), ok ones p50 755 ms | 51 of 61 partial, ok ones p50 993 ms |
| shard 1 checkout: client timeouts (10 s) | 527 | **151** (plus 1,522 fast 503s) |
| shard 1 checkout, p50 of the successful ones | 27.6 s | **14.1 s** (35 of 301 gave up after 15 tries) |
| shard 0 checkout, p50 | 146 ms | 115 ms |
| **20 s after shard 1 got its CPUs back** | | |
| shard 1 checkout, p50 | 11.8 s | **5.8 s** |
| shard 1 my orders ok | 7 of 129 | 21 of 130 |

What is still not good: a *slow* shard takes 20+ s to recover after it is fixed. Checkouts that were accepted before
the breaker opened are still queued for shard 1's connections, so reads behind them miss the 2 s deadline and the
breaker keeps re-opening. The next step would be a limit on in-flight calls per shard (a bulkhead, like
`READ_FALLBACK_CONCURRENCY` in E16), not built.

### E18c — one shard down (`docker compose stop mysql-orders-1` for 30 s, then start)

| | Without breaker (`e18c-down-2`) | With breaker (`e18c-down-breaker-2`) |
|---|---|---|
| shard 0 checkout p50 while shard 1 is down | 40 ms | 66 ms (`before`: 153 ms in this run) |
| shard 1 my orders | 247 of 257 → 503 | 231 of 236 → 503 |
| admin list | 77 of 80 partial | 72 of 74 partial |
| shard 1 checkout: client timeouts (10 s) | 846 | **0** |
| shard 1 checkout: fast 503s | 352 | 5,143 (15 tries in ~15 s each, then gave up: 294) |
| shard 1 checkout: 500 errors | **3** | 0 |
| after start: shard 1 checkout p50 / p95 | 209 ms / 9.4 s | 108 ms / 7.1 s |

- The 3 errors: queries running while MySQL shut down got `ER_SERVER_SHUTDOWN`, which wasn't counted as "shard
  unavailable" → 500. Added to the connection-error list.
- Without the breaker every new checkout of a shard 1 customer tried to connect and queued; clients gave up after 10 s
  and retried, adding more. With it, they get an answer at once ("try again shortly") and the shop does no work for
  them.
- Shard 0's customers were not affected in either version: the blast radius is half the customers.

### E18d — moving buckets under traffic (buckets 32–39 to shard 0 and back, ~9–10k orders each way)

| Run | Orders moved (there / back) | Write pause per bucket, median (max) | Checkouts that needed a retry | Checkout p50, moving there → moving back (low; high) |
|---|---|---|---|---|
| 1 | 8,914 / 8,992 | 3,085 (6,585) / 2,253 (3,239) ms | 4 + 4 | 240 → 80; 275 → 96 ms |
| 2 | 9,479 / 9,566 | 2,204 (2,312) / 2,661 (3,386) ms | 2 + 7, **1 gave up** | 30 → 501; 29 → 411 ms |
| 3 (with breaker) | 10,245 / 10,339 | 2,318 (3,477) / 2,211 (3,900) ms | 4 + 5 | 42 → 205; 47 → 197 ms |

- Per bucket: ~2 s is the deliberate wait for every process to see "moving"; waiting for in-flight writes to finish
  (`fenceWaitMs`) was 2–402 ms; copying 64–4,154 ms.
- **Nothing lost or doubled** in 7,799 orders placed during the three runs.
- **The one that gave up (run 2):** its key was claimed on shard 1, the move then copied the key to shard 0 still
  marked "in progress", the checkout's order step was refused by the fence (503) and it deleted its key on shard 1
  only. Every retry found the copy on shard 0: 409 "still being processed" (14×), for 30 s until the claim counts as
  stale; the client stopped after 15 tries. Nothing was sold twice, but the customer was stuck. Fix: a move copies only
  **completed** keys (an in-progress key on a frozen bucket can never complete on the old shard). Test:
  "a key still 'in progress' when its bucket moves is not copied".

## Cost of asking every shard

In the quiet phases, a customer's "my orders" (one shard) took p50 6–7 ms and the admin list (both shards, merged)
11–13 ms. While one shard was slow, the admin list was as slow as that shard until the deadline (above).

## Tests

`apps/api/test/sharding.e2e-spec.ts` (12 tests, test MySQL with two shard databases): routing, same-customer
transaction, idempotent replay on shard 1, lookups by order id (also old ids without a real bucket), payment on the
right shard, merged admin list and stats, shard down, slow shard (deadline), breaker open/closed, the fence, a move
with 4 writers, in-progress keys not copied. Mutation-checked:

| Broken on purpose | Caught by |
|---|---|
| fence check removed | an order placed during the move was **lost** (0 copies) |
| no fallback for old order ids | lookup by id |
| `statuses()` accepts a partial answer | shard down (cleanup would release real orders' stock) |
| admin merge without sorting | admin list |
| no read deadline | slow shard (hangs) |
| breaker never opens | breaker test (`slow` instead of `circuit_open`) |
| checkout claim not through the breaker | breaker test |
| in-progress keys copied by a move (the code before the fix) | in-progress key test |

Full suites after the changes: 82 unit, 166 e2e (before the last test was added), then the sharding file 12/12.
