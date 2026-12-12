import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ProductImage1795700000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // Phase 15: NULL = no photo yet. A new photo gets the next number, and the number is part of the image URL
    // (/media/products/<id>/<version>/<width>.webp): a new photo = a new URL, so caches never need to be emptied.
    await q.query('ALTER TABLE products ADD COLUMN image_version INT UNSIGNED NULL AFTER price_cents');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE products DROP COLUMN image_version');
  }
}
