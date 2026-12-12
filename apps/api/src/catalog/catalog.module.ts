import { Module } from '@nestjs/common';
import { CacheModule } from '../cache/cache.module.js';
import { ObservabilityModule } from '../observability/observability.module.js';
import { ProductSearchIndex } from './search/product-search-index.js';
import { moduleTypeOrm } from '../database/module-typeorm.js';
import { catalogDatabase } from './catalog.database.js';
import { CatalogService } from './catalog.service.js';
import { ProductsController } from './products.controller.js';
import { MediaController } from './media/media.controller.js';
import { MediaService } from './media/media.service.js';

@Module({
  imports: [...moduleTypeOrm(catalogDatabase), CacheModule, ObservabilityModule],
  controllers: [ProductsController, MediaController],
  providers: [CatalogService, ProductSearchIndex, MediaService],
  exports: [CatalogService, ProductSearchIndex],
})
export class CatalogModule {}
