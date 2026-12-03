import { setTimeout as sleep } from 'node:timers/promises';
import type { DataSource, EntityManager } from 'typeorm';
import { MAP_REFRESH_MS } from './order-shards.js';

const INSERT_BATCH = 500;
const DELETE_BATCH = 1_000;

export interface MoveResult {
  bucket: number;
  from: number;
  to: number;
  orders: number;
  items: number;
  keys: number;
  /** Writes for this bucket were refused for this long: from "moving" on the map to the map switched (settle + freeze + copy). */
  frozenMs: number;
  /** Of that: waiting for the source's fence UPDATE (= for writes already inside a transaction, or a slow commit). */
  fenceWaitMs: number;
  /** Of that: reading, copying and verifying the rows. */
  copyMs: number;
  /** Whole move, including the waits for every process to see the map. */
  totalMs: number;
}

export interface MoveOptions {
  /** How long to wait for every process to re-read the map (default: two refresh periods). */
  settleMs?: number;
  log?: (line: string) => void;
}

interface Snapshot {
  orders: Record<string, unknown>[];
  items: Record<string, unknown>[];
  keys: Record<string, unknown>[];
}

/** Columns we copy (the generated `bucket` column is recomputed by the target, never written). */
const ORDER_COLUMNS = ['id', 'user_id', 'status', 'total_cents', 'payment_id', 'created_at', 'updated_at'];
const ITEM_COLUMNS = ['order_id', 'product_id', 'sku', 'name', 'unit_price_cents', 'quantity'];
const KEY_COLUMNS = ['user_id', 'idem_key', 'request_hash', 'order_id', 'status', 'response_body', 'claimed_at', 'created_at'];

/**
 * Phase 14: moves one bucket (all orders, order lines and idempotency keys of the customers in it) to another shard,
 * while the shop keeps running.
 *
 *   1. map: bucket "moving"        → processes refuse its writes up front (503, retry in a second)
 *   2. wait for every process to see that
 *   3. source fence: frozen = 1     → waits for writes already inside a transaction, then refuses the rest.
 *                                     From here the bucket's rows on the source can't change: the copy is complete.
 *   4. copy to the target (delete-then-insert, so a re-run is safe), verify counts and money
 *   5. target fence open, map: bucket → target, "active"   (writes go to the target again)
 *   6. wait for every process to see that, then delete the source's copy (its fence stays frozen for good)
 *
 * Reads keep working throughout: until step 5 from the source, after it from the target.
 * Unpublished outbox events stay on the source: the relay there still publishes them.
 *
 * `shards[0]` holds the map. Re-running after a crash finishes the job: if the map already points at `to`, only the
 * leftover copy on other shards is deleted.
 */
export async function moveBucket(shards: DataSource[], bucket: number, to: number, options: MoveOptions = {}): Promise<MoveResult> {
  const settleMs = options.settleMs ?? 2 * MAP_REFRESH_MS;
  const log = options.log ?? (() => {});
  const map = shards[0];
  if (!shards[to]) throw new Error(`no shard ${to}`);
  const started = Date.now();

  const [row]: { shard: number; state: string }[] = await map.query('SELECT shard, state FROM shard_buckets WHERE bucket = ?', [bucket]);
  if (!row) throw new Error(`no bucket ${bucket}`);
  const from = row.shard;
  const result: MoveResult = { bucket, from, to, orders: 0, items: 0, keys: 0, frozenMs: 0, fenceWaitMs: 0, copyMs: 0, totalMs: 0 };

  if (from === to && row.state === 'active') {
    for (let i = 0; i < shards.length; i++) if (i !== to) await deleteLeftovers(shards[i], bucket);
    result.totalMs = Date.now() - started;
    return result;
  }

  await map.query(`UPDATE shard_buckets SET state = 'moving' WHERE bucket = ?`, [bucket]);
  let snapshot: Snapshot;
  const frozenAt = Date.now();
  try {
    await sleep(settleMs);
    // Defensive: nobody routes this bucket to the target yet, and nobody may until the copy is in.
    await shards[to].query('UPDATE bucket_fence SET frozen = 1 WHERE bucket = ?', [bucket]);

    const fenceStart = Date.now();
    await shards[from].query('UPDATE bucket_fence SET frozen = 1 WHERE bucket = ?', [bucket]);
    result.fenceWaitMs = Date.now() - fenceStart;
    log(`bucket ${bucket}: shard ${from} fence frozen in ${result.fenceWaitMs} ms (in-flight writes finished)`);

    const copyStart = Date.now();
    snapshot = await read(shards[from], bucket);
    await shards[to].transaction(async (m) => {
      await m.query('DELETE FROM orders WHERE bucket = ?', [bucket]); // order_items go with them (ON DELETE CASCADE)
      await m.query('DELETE FROM idempotency_keys WHERE bucket = ?', [bucket]);
      await insert(m, 'orders', ORDER_COLUMNS, snapshot.orders);
      await insert(m, 'order_items', ITEM_COLUMNS, snapshot.items);
      await insert(m, 'idempotency_keys', KEY_COLUMNS, snapshot.keys);
    });
    await verify(shards[from], shards[to], bucket);
    result.copyMs = Date.now() - copyStart;
  } catch (err) {
    // Not switched: the source still owns the bucket. Open it again so its customers aren't locked out, then report.
    await shards[from].query('UPDATE bucket_fence SET frozen = 0 WHERE bucket = ?', [bucket]).catch(() => {});
    await map.query(`UPDATE shard_buckets SET state = 'active' WHERE bucket = ?`, [bucket]).catch(() => {});
    throw err;
  }
  result.orders = snapshot.orders.length;
  result.items = snapshot.items.length;
  result.keys = snapshot.keys.length;

  await shards[to].query('UPDATE bucket_fence SET frozen = 0 WHERE bucket = ?', [bucket]);
  await map.query(`UPDATE shard_buckets SET shard = ?, state = 'active' WHERE bucket = ?`, [to, bucket]);
  result.frozenMs = Date.now() - frozenAt;
  log(`bucket ${bucket}: ${result.orders} orders, ${result.items} lines, ${result.keys} keys → shard ${to}; writes refused for ${result.frozenMs} ms`);

  await sleep(settleMs);
  await deleteLeftovers(shards[from], bucket);
  result.totalMs = Date.now() - started;
  return result;
}

async function read(db: DataSource, bucket: number): Promise<Snapshot> {
  // One consistent snapshot (REPEATABLE READ): the fence already stops writers, this just reads it all at one point.
  return db.transaction('REPEATABLE READ', async (m) => ({
    orders: await m.query(`SELECT ${ORDER_COLUMNS.join(', ')} FROM orders WHERE bucket = ?`, [bucket]),
    items: await m.query(
      `SELECT ${ITEM_COLUMNS.map((c) => `i.${c}`).join(', ')} FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.bucket = ?`,
      [bucket],
    ),
    // Only completed keys (E18d): once the bucket is frozen here, an 'in_progress' key can never complete on this shard
    // (its order step is refused by the fence and it deletes the key HERE). A copied one would answer the customer's
    // retry with 409 "still in progress" on the new shard until it went stale (30 s).
    keys: await m.query(`SELECT ${KEY_COLUMNS.join(', ')} FROM idempotency_keys WHERE bucket = ? AND status = 'completed'`, [bucket]),
  }));
}

async function insert(m: EntityManager, table: string, columns: string[], rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    const batch = rows.slice(i, i + INSERT_BATCH);
    const values = batch.map((r) =>
      // mysql2 parses JSON columns into objects; they go back in as JSON text.
      columns.map((c) => (r[c] !== null && typeof r[c] === 'object' && !(r[c] instanceof Date) ? JSON.stringify(r[c]) : r[c])),
    );
    await m.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ?`, [values]);
  }
}

/** The copy must match the frozen source exactly: same orders, same money, same statuses, same lines and keys. */
async function verify(source: DataSource, target: DataSource, bucket: number) {
  const fingerprint = async (db: DataSource) => {
    const [o] = await db.query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents, COALESCE(SUM(status = 'paid'), 0) AS paid,
              COALESCE(SUM(status = 'cancelled'), 0) AS cancelled, COALESCE(BIT_XOR(CRC32(id)), 0) AS ids
         FROM orders WHERE bucket = ?`,
      [bucket],
    );
    const [i] = await db.query('SELECT COUNT(*) AS n FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.bucket = ?', [bucket]);
    const [k] = await db.query("SELECT COUNT(*) AS n FROM idempotency_keys WHERE bucket = ? AND status = 'completed'", [bucket]);
    return JSON.stringify([o, i.n, k.n].map(String));
  };
  const [a, b] = await Promise.all([fingerprint(source), fingerprint(target)]);
  if (a !== b) throw new Error(`bucket ${bucket}: copy does not match the source (${a} vs ${b}); the map was NOT switched`);
}

/** Deletes a bucket's rows from a shard that no longer owns it (in small batches: short locks). */
async function deleteLeftovers(db: DataSource, bucket: number) {
  for (;;) {
    const r: { affectedRows: number } = await db.query(`DELETE FROM orders WHERE bucket = ? LIMIT ${DELETE_BATCH}`, [bucket]);
    if (r.affectedRows < DELETE_BATCH) break;
  }
  for (;;) {
    const r: { affectedRows: number } = await db.query(`DELETE FROM idempotency_keys WHERE bucket = ? LIMIT ${DELETE_BATCH}`, [bucket]);
    if (r.affectedRows < DELETE_BATCH) break;
  }
}
