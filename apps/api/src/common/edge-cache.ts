import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
  type INestApplication,
} from '@nestjs/common';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Observable, tap } from 'rxjs';

/**
 * Phase 15 (CDN): who may keep a copy of a response.
 *
 * Secure by default, like auth: EVERY response says `private, no-store` (no shared cache may keep it), set before any
 * guard runs, so even a 401 or a 500 carries it. Only a route marked `@EdgeCache(...)` says `public`, and only when it
 * succeeds: an error is never cached for other shoppers.
 *
 * The classic CDN incident is a cache keeping one user's page (their cart, their orders) and serving it to everyone.
 * Here a route has to opt in, and only routes whose answer is the same for every visitor do.
 */
export const DEFAULT_CACHE_CONTROL = 'private, no-store';

export const EDGE_CACHE = {
  /**
   * Public product data. The browser asks again every time (max-age=0); a CDN may keep it 30 s (s-maxage), then serve
   * the old copy for up to 30 s more while it fetches a new one in the background (stale-while-revalidate), and for
   * 5 min when our servers fail (stale-if-error). A price change shows within ~30-60 s.
   */
  SHORT: 'public, max-age=0, s-maxage=30, stale-while-revalidate=30, stale-if-error=300',
  /** Content whose URL changes when it changes (the version is in the URL): keep it for a year, never re-check. */
  IMMUTABLE: 'public, max-age=31536000, immutable',
} as const;

const EDGE_CACHE_KEY = 'http:edgeCache';

/** Marks a route whose successful answer is the same for every visitor, so browsers and CDNs may keep a copy. */
export const EdgeCache = (policy: (typeof EDGE_CACHE)[keyof typeof EDGE_CACHE]) => SetMetadata(EDGE_CACHE_KEY, policy);

/** Sets `private, no-store` on every request before routing, guards and handlers (both HTTP adapters). */
export function installDefaultCacheControl(app: INestApplication, adapter: 'fastify' | 'express'): void {
  const instance = app.getHttpAdapter().getInstance();
  if (adapter === 'fastify') {
    instance.addHook('onRequest', (_req: unknown, reply: { header(n: string, v: string): void }, done: () => void) => {
      reply.header('cache-control', DEFAULT_CACHE_CONTROL);
      done();
    });
  } else {
    app.use((_req: IncomingMessage, res: ServerResponse, next: () => void) => {
      res.setHeader('cache-control', DEFAULT_CACHE_CONTROL);
      next();
    });
  }
}

/** Replaces the default with the route's `@EdgeCache` policy once the handler has succeeded. */
@Injectable()
export class EdgeCacheInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly adapterHost: HttpAdapterHost,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const policy = context.getType() === 'http' ? this.reflector.get<string>(EDGE_CACHE_KEY, context.getHandler()) : undefined;
    if (!policy) return next.handle();
    const res = context.switchToHttp().getResponse();
    return next.handle().pipe(tap(() => this.adapterHost.httpAdapter.setHeader(res, 'cache-control', policy)));
  }
}
