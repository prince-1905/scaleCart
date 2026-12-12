import type { ModuleDatabase } from '../database/database.js';
import { CatalogInit1793059200000 } from './migrations/1793059200000-catalog-init.js';
import { ProductCategory1793232000000 } from './migrations/1793232000000-product-category.js';
import { CatalogOutbox1795300000000 } from './migrations/1795300000000-catalog-outbox.js';
import { ProductImage1795700000000 } from './migrations/1795700000000-product-image.js';
import { Product } from './product.entity.js';

export const catalogDatabase: ModuleDatabase = {
  module: 'catalog',
  entities: [Product],
  migrations: [CatalogInit1793059200000, ProductCategory1793232000000, CatalogOutbox1795300000000, ProductImage1795700000000],
};
