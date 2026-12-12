import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'products' })
export class Product {
  @PrimaryGeneratedColumn({ type: 'int', unsigned: true })
  id: number;

  @Column({ type: 'varchar', length: 64 })
  sku: string;

  @Column({ type: 'varchar', length: 200 })
  name: string;

  @Column({ type: 'text' })
  description: string;

  @Column({ type: 'varchar', length: 40, nullable: true })
  category: string | null;

  /** Money as integer cents: floats can't represent 0.10 exactly, so totals would drift. */
  @Column({ name: 'price_cents', type: 'int', unsigned: true })
  priceCents: number;

  /** Phase 15: the current photo's version (part of its URL), null = no photo. */
  @Column({ name: 'image_version', type: 'int', unsigned: true, nullable: true })
  imageVersion: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
