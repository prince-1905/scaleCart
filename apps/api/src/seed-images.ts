/**
 * Phase 15: gives products their first photo (version 1). Safe to run repeatedly: only products without a photo.
 *
 *   docker compose run --rm migrate node dist/seed-images.js          every listed product (category set)
 *   SEED_IMAGES_LIMIT=500 node dist/seed-images.js                   at most 500
 *   SEED_IMAGES_UNLISTED=2000 node dist/seed-images.js               also the first 2,000 load-test products (E19)
 *
 * Each photo is stored in MEDIA_DIR, then the row is updated together with a product.changed outbox event (one
 * transaction), so the search copy learns the new imageVersion like any other product change.
 */
import { DataSource } from 'typeorm';
import { cpus } from 'node:os';
import { catalogDatabase } from './catalog/catalog.database.js';
import { PRODUCT_CHANGED } from './catalog/events.js';
import { renderOriginal } from './catalog/media/artwork.js';
import { saveOriginal } from './catalog/media/media.service.js';
import { uuidv7 } from './common/uuid.js';
import { loadDbConfig } from './config/env.js';
import { mysqlOptions } from './database/database.js';

const env = process.env;
const MEDIA_DIR = env.MEDIA_DIR ?? 'media';
const LIMIT = Number(env.SEED_IMAGES_LIMIT ?? 1_000_000);
const UNLISTED = Number(env.SEED_IMAGES_UNLISTED ?? 0);
const PARALLEL = Math.max(1, Math.min(8, cpus().length));

const db = await new DataSource(mysqlOptions(loadDbConfig(), catalogDatabase, 4)).initialize();
try {
  const listed: { id: number; category: string | null }[] = await db.query(
    'SELECT id, category FROM products WHERE image_version IS NULL AND category IS NOT NULL ORDER BY id LIMIT ?',
    [LIMIT],
  );
  // The first N uncategorised (load-test) products, so experiments have a long tail of photos to ask for.
  const unlisted: { id: number; category: string | null }[] = UNLISTED
    ? await db.query(
        `SELECT id, category FROM (SELECT id, category, image_version FROM products WHERE category IS NULL ORDER BY id LIMIT ?) t
          WHERE image_version IS NULL`,
        [UNLISTED],
      )
    : [];
  const rows = [...listed, ...unlisted];
  console.log(`photos to draw: ${rows.length} (into ${MEDIA_DIR}, ${PARALLEL} at a time)`);
  const started = Date.now();
  let done = 0;
  const next = rows[Symbol.iterator]();
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let r = next.next(); !r.done; r = next.next()) {
        const { id, category } = r.value;
        await saveOriginal(MEDIA_DIR, id, 1, await renderOriginal(id, 1, category));
        await db.transaction(async (m) => {
          await m.query('UPDATE products SET image_version = 1 WHERE id = ? AND image_version IS NULL', [id]);
          await m.query('INSERT INTO outbox (id, event_type, aggregate_id, payload) VALUES (?, ?, ?, ?)', [
            uuidv7(),
            PRODUCT_CHANGED,
            String(id),
            JSON.stringify({ productId: id }),
          ]);
        });
        if (++done % 100 === 0) console.log(`photos: ${done} / ${rows.length}`);
      }
    }),
  );
  console.log(`photos: ${done} drawn in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} finally {
  await db.destroy();
}
