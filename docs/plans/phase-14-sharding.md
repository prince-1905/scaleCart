# Phase 14 plan: shard the orders database

**Goal:** writes scale out. Read replicas (Phase 13) only took reads off the primary. Every order is still written to
one MySQL server. Sharding splits the orders data across several servers, so each one takes only part of the writes.

**Analogy:** one phone book becomes several thinner books (A–M, N–Z). You always know which book a name is in, so
you open only that one. A question about *everyone* ("how many orders today?") has to open every book.

## Decisions

| Question | Choice | Why |
|---|---|---|
| What to shard | The orders module only (orders, order_items, idempotency_keys, outbox) | It is the write-heavy table that grows forever; the catalog is read-heavy (replica + cache already) |
| Shard key | **user_id** | Everything one checkout writes (order, items, event, idempotency key) belongs to one customer → stays in ONE database → still one normal transaction. "My orders" reads one shard |
| user → shard | `bucket = hash(user_id) % 64`, then a **bucket → server map** | Like Redis Cluster's slots. Adding a server = move some buckets; `hash % servers` would move almost everything |
| Find an order by id only (webhooks, payments service, expiry) | The **bucket is written into the order id** (6 random bits of the UUIDv7) | Instagram-style ids: the id says where it lives, no lookup table. Old ids (made before) don't carry it: try the hinted shard, then ask every shard |
| Where shards live | shard 0 = today's `scalecart_orders` on `mysql`; shard 1 = new container `mysql-orders-1` | "Add a second server" is the real-world story; existing orders move by moving buckets |
| Read replica | Keeps serving orders only while there is one shard; with several shards, orders reads go to the shard's own server | One replica per shard would be the production answer; too many containers for this laptop (trade-off, documented) |
| Questions about every order (admin list, stats, overdue orders, outbox) | **Scatter-gather**: ask every shard in parallel, merge (list: by time-ordered id) | The price of sharding: these get slower and depend on every shard |
| A shard is down | Its customers get 503 for checkout / my orders; other customers are unaffected; admin pages answer with what they have plus `unavailableShards` | Blast radius = one shard, not the whole shop |
| Moving data (resharding) | Online **bucket move**: freeze one bucket's writes (503 + Retry-After for ~seconds), copy, verify, switch the map, unfreeze, delete the old copy | The answer to "how do you add a shard later?" Map lives in a `shard_buckets` table on shard 0, every process re-reads it each second |

## Steps

- **14a** `OrderShards` (router): bucket of a user / of an order id, DataSources for every shard, map from env
  (`ORDER_SHARDS`), ids with the bucket in them, migrations on every shard. With one shard nothing changes.
- **14b** Route every orders query: checkout (shard of the user), my orders, lifecycle + payment consumer + internal
  endpoint (shard of the order id), expiry / outbox relay / cleanup (each shard), admin (scatter-gather + merge).
- **14c** Infra: `mysql-orders-1` container (same CPU cap as an equal comparison needs), migrate job covers it, grants.
- **14d** Dynamic map (`shard_buckets` table) + `dist/move-bucket.js` (freeze → copy → verify → switch → delete).
  Move buckets 32–63 to shard 1 (this moves the existing orders).
- **14e** e2e tests with two shard databases on the test MySQL: routing, same-user transaction, scatter-gather list
  order, shard down, legacy ids, bucket move with writes running. Mutation-check the important ones.
- **14f** E18 experiments (real numbers only):
  - a) write throughput: order transactions/s with 1 server vs 2 (equal CPU caps)
  - b) query cost: one customer's orders (1 shard) vs admin list / stats (all shards)
  - c) one shard down: errors per group of customers
  - d) bucket move under load: write pause per bucket, orders lost (must be 0)
- **14g** Docs: E18, interview notes, workflow, README, PROJECT_GUIDE (tool table, data map, journeys, failures).
