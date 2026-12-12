import { DynamicModule, Module, ValidationPipe } from '@nestjs/common';
import { APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { EdgeCacheInterceptor } from './common/edge-cache.js';
import { AiModule } from './ai/ai.module.js';
import { CartModule } from './cart/cart.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { ENV, type Env } from './config/env.js';
import { HealthModule } from './health/health.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { InventoryModule } from './inventory/inventory.module.js';
import { LabModule } from './lab/lab.module.js';
import { loggerModule } from './observability/logger.js';
import { ObservabilityModule } from './observability/observability.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { DropsModule } from './drops/drops.module.js';
import { ReadReplicaModule } from './database/read-replica.js';
import { RateLimitModule } from './rate-limit/rate-limit.module.js';

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      global: true,
      imports: [
        loggerModule(env),
        ObservabilityModule,
        HealthModule,
        // Phase 13: browsing reads may use the read replica.
        ReadReplicaModule,
        IdentityModule,
        // After IdentityModule: its guard runs after the AuthGuard, so it can see the user.
        RateLimitModule,
        CatalogModule,
        InventoryModule,
        CartModule,
        OrdersModule,
        DropsModule,
        AiModule,
        ...(env.labEndpoints ? [LabModule] : []),
      ],
      providers: [
        { provide: ENV, useValue: env },
        // Phase 15: routes marked @EdgeCache say `public` (CDN may keep a copy); everything else stays private.
        { provide: APP_INTERCEPTOR, useClass: EdgeCacheInterceptor },
        {
          provide: APP_PIPE,
          // whitelist + forbidNonWhitelisted: unknown fields are rejected, so a client
          // can't sneak in e.g. "role": "admin" or "priceCents": 1.
          useValue: new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true,
          }),
        },
      ],
      exports: [ENV],
    };
  }
}
