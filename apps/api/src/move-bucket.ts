import { DataSource } from 'typeorm';
import { loadDbConfig } from './config/env.js';
import { moveBucket } from './orders/shards/move-bucket.js';
import { shardDataSourceOptions, shardTargets } from './orders/shards/shard-sources.js';

/**
 * Phase 14: move buckets of customers to another orders shard while the shop runs.
 *
 *   node dist/move-bucket.js --buckets 32-63 --to 1
 *   node dist/move-bucket.js --buckets 5,6,7 --to 0
 *
 * Buckets move one at a time; each one's writes pause for a moment (see move-bucket.ts). Prints one JSON line per
 * bucket (for the E18 numbers) and a summary.
 */
function parseBuckets(spec: string): number[] {
  return spec.split(',').flatMap((part) => {
    const [a, b] = part.split('-').map(Number);
    const range = b === undefined ? [a] : Array.from({ length: b - a + 1 }, (_, i) => a + i);
    if (range.some((n) => !Number.isInteger(n) || n < 0 || n > 63)) throw new Error(`bad bucket list: ${spec}`);
    return range;
  });
}

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const bucketsArg = arg('buckets');
const toArg = arg('to');
if (!bucketsArg || toArg === undefined) {
  console.error('usage: node dist/move-bucket.js --buckets 32-63 --to 1');
  process.exit(2);
}

const db = loadDbConfig();
const shards = shardTargets(db).map((t) => new DataSource({ ...shardDataSourceOptions(db, t, 2), migrations: [] }));
await Promise.all(shards.map((s) => s.initialize()));
try {
  const results = [];
  for (const bucket of parseBuckets(bucketsArg)) {
    const r = await moveBucket(shards, bucket, Number(toArg), { log: (line) => console.error(line) });
    console.log(JSON.stringify(r));
    results.push(r);
  }
  const moved = results.filter((r) => r.from !== r.to);
  const frozen = moved.map((r) => r.frozenMs).sort((a, b) => a - b);
  console.error(
    `moved ${moved.length} bucket(s), ${moved.reduce((s, r) => s + r.orders, 0)} orders; ` +
      (frozen.length ? `writes paused per bucket: min ${frozen[0]} ms, median ${frozen[Math.floor(frozen.length / 2)]} ms, max ${frozen[frozen.length - 1]} ms` : 'nothing to move'),
  );
} finally {
  await Promise.all(shards.map((s) => s.destroy()));
}
