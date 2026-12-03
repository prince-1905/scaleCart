# Interview notes — Phase 14: sharding the orders database

Evidence: [E18](../experiments/E18-sharding.md). Plan: [phase-14-sharding.md](../plans/phase-14-sharding.md). Code:
`apps/api/src/orders/shards/` (`buckets.ts`, `order-shards.ts`, `move-bucket.ts`), `apps/api/src/move-bucket.ts`
(CLI), migration `1795600000000-order-shards.ts`, test `apps/api/test/sharding.e2e-spec.ts`, experiments
`apps/api/scripts/e18-shard-writes.ts` and `load-tests/e18-shard-ops.mjs`.

---

## 1. The 30-second version

> "The read replica took reads off my primary, but every order was still written to one MySQL server. So I sharded
> the orders by customer: a hash of the customer id picks one of 64 buckets, and a small map says which server holds
> each bucket. Everything one checkout writes belongs to one customer, so it stays one normal transaction on one
> server. The order id carries its bucket, so a payment webhook finds the right server without asking all of them.
> I moved 39,000 existing orders to the new server while the shop was running, and later moved buckets back and forth
> under traffic: 0 orders lost in 7,800. When each server's CPU was the limit, two servers took about 2× the
> checkouts. Failure tests found that a slow shard hung pages for everyone who asked it, so I added a read deadline
> and a circuit breaker per shard."

---

## 2. Key concepts

| Term | Meaning | Analogy |
|---|---|---|
| **Sharding** | Splitting one table's rows over several database servers, each holding a part | One phone book → two thinner books (A–M, N–Z) |
| **Shard key** | The column that decides which shard a row goes to (here: customer id) | The surname decides the book |
| **Bucket / slot** | A fixed number of groups (64) between the key and the servers; servers own buckets | Shelves; a book can be moved shelf by shelf |
| **Hash % servers (why not)** | Adding a server would move almost every row | Renumbering every house when a street gets longer |
| **Scatter-gather** | Ask every shard, merge the answers | Phoning every branch to count today's sales |
| **Resharding / bucket move** | Moving a bucket to another server while the system runs | Moving one shelf to another room |
| **Fence** | A per-bucket row every write locks (shared); a move locks it exclusively to stop writes | A "closed for stocktaking" sign that waits for the people already inside |
| **Blast radius** | How many users one failure hurts | One branch closed, not the whole chain |
| **Circuit breaker** | After repeated failures, refuse calls at once for a while | A fuse that trips instead of letting the wire burn |

---

## 3. The story ⭐

- **Why:** writes. The replica (Phase 13) only helped reads; the orders tables grow forever and every checkout writes
  4 rows to them.
- **Shard key = customer id:** a checkout's key, order, lines and outbox event all belong to one customer → one shard
  → one ordinary transaction (no two-phase commit). "My orders" reads one shard. The price: questions about *all*
  customers (admin list, stats, jobs) ask every shard.
- **Buckets + map:** `sha256(customer) % 64` → bucket; table `shard_buckets` → server. Re-read every second. Adding a
  server = moving some buckets, not re-hashing everything (Redis Cluster does the same with 16,384 slots).
- **Order ids carry the bucket:** 6 of the random bits of the UUIDv7 (Instagram did this with its ids). Webhooks and
  the payments service only know the order id. Old ids: try the hinted shard, then every shard.
- **Online move:** mark bucket `moving` (new writes 503 + retry) → wait 2 s so every process knows → freeze the fence
  (waits for writes already inside a transaction) → copy → verify (counts, money, checksum of ids) → switch map →
  delete the old copy. First real move: 38,803 orders, 3 min 26 s, ~2.2 s pause per bucket, nothing lost.
- **Proof the fence matters:** with the fence check removed, a test's order placed during the move was **lost**.
- **Throughput (honest):** both servers share one laptop disk; at full CPU two servers gave no gain (416 vs 441/s).
  With each server CPU-limited (0.5 CPU): 101 → 195 and 122 → 241/s.
- **Failures found by the experiments, all fixed:**
  1. Slow shard (0.05 CPU): "my orders" and the admin page hung until clients gave up (10 s). → 2 s read deadline:
     fast 503 / partial admin answer.
  2. Dead or slow shard: its customers' checkouts queued (846 client timeouts). → circuit breaker per shard: 0.
  3. `Server shutdown in progress` → 500 (3 times). → counted as "shard unavailable".
  4. A move copied an "in progress" idempotency key; the customer's retry got 409 for 30 s. → copy only completed keys.
- **Trade-offs:** cross-shard queries are slower and depend on every shard; no transactions across customers; the
  replica now serves orders only when there is one shard; moves are manual.

---

## 4. Likely questions

1. **Why customer id and not order id as the shard key?** Then one checkout's rows and a customer's history would be
   on different servers. Customer id keeps the common paths (checkout, my orders) on one shard. Risk: a huge customer
   makes a hot shard; for a shop that's fine.
2. **How do you find an order when you only have its id?** The bucket is inside the id. Ids made before sharding:
   ask the hinted shard, then all shards.
3. **How do you add a third server?** Start it, run migrations, move some buckets to it with `move-bucket`. The map
   changes; nothing else does.
4. **Why 64 buckets?** More buckets than servers will ever exist (for this project), and small enough to move one at a
   time. Real systems use more (Redis 16,384).
5. **What happens to writes during a move?** That bucket's writes get 503 "retry in a second" for ~2–3 s. Other
   buckets aren't affected. A write already inside its transaction is waited for, and lands in the copy.
6. **Why not just a bigger server?** You can, until you can't: one machine has a ceiling, and one server = one blast
   radius. Sharding is what you do after replicas, caches and a bigger box.
7. **How do you page an admin list across shards?** Each shard returns its newest `limit + 1` before the cursor; merge
   by id (time-ordered), take `limit`. No shard can have a newer order it didn't return.
8. **What if a shard is down?** Its customers get 503, the others carry on; admin pages answer with what they have and
   say which shard is missing. The stock cleanup refuses to run on a partial answer (it would release real orders).
9. **Did two servers double throughput?** Only when each server's own CPU was the limit. On my laptop both share one
   disk, and at full CPU that disk is the limit.

---

## 5. Self-quiz

1. Why does putting everything of one customer on one shard avoid distributed transactions?
2. Why buckets and a map instead of `hash % number_of_servers`?
3. What does the fence protect against during a move?
4. Why didn't two servers help at full CPU on the laptop?
5. Why does the admin page get slower with sharding, and what stops one slow shard from hanging it?
6. Why must the stock cleanup refuse a partial answer?

<details><summary>Answers</summary>

1. A checkout only writes rows of that customer, so every row is on the same server: one local transaction.
2. With `% servers`, adding a server changes almost every row's server. With buckets, you move only some buckets.
3. A write that started before the freeze finishing after the copy, on the old server: it would be lost (the test
   proved it: 0 copies of that order).
4. Both containers write to the same virtual disk; commits wait for that disk, so it was the shared limit.
5. It asks every shard and waits for the slowest. A 2 s read deadline answers without the slow shard (listed in
   `unavailableShards`); the breaker then refuses that shard at once for 5 s.
6. "No order found" would mean "release the reserved stock". If a shard didn't answer, its orders would look missing
   and their stock would be released while they're still being paid.

</details>
