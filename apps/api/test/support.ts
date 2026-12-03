import type { INestApplication } from '@nestjs/common';
import { getDataSourceToken } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { LlmClient } from '../src/ai/llm-client.js';
import { LLM_CLIENT } from '../src/ai/shopping-assistant.js';
import { AppModule } from '../src/app.module.js';
import { createApp, listen } from '../src/app.factory.js';
import { RedisService } from '../src/cache/redis.service.js';
import { RabbitService } from '../src/messaging/rabbit.service.js';
import { WorkerModule } from '../src/worker/worker.module.js';
import { FakeIdentity } from './fake-identity.js';
import { loadEnv, type HttpAdapterName } from '../src/config/env.js';
import type { ModuleName } from '../src/database/database.js';

// The Compose MySQL password lives in the repo's .env (never committed).
const DOT_ENV = fileURLToPath(new URL('../../../.env', import.meta.url));
if (existsSync(DOT_ENV)) process.loadEnvFile(DOT_ENV);
if (!process.env.DB_PASSWORD) {
  throw new Error(
    'e2e tests need DB_PASSWORD: copy .env.example to .env at the repo root',
  );
}

/** Phase 8/11: the shared token for /internal/* calls between the services (tests only). */
export const SERVICE_TOKEN = 'test-internal-service-token-0123456789abcdef';

/** The identity service's stand-in (Phase 11): signs the test users' tokens, serves the public key and their emails. */
export const identity = await new FakeIdentity(SERVICE_TOKEN).start();

/**
 * E2E tests run against the Compose MySQL (localhost:3307) in their own databases
 * (scalecart_test_*), recreated by global-setup.ts before every run.
 */
export const TEST_ENV: NodeJS.ProcessEnv = {
  DB_HOST: process.env.DB_HOST ?? '127.0.0.1',
  DB_PORT: process.env.DB_PORT ?? '3307',
  DB_USER: process.env.DB_USER ?? 'scalecart',
  DB_PASSWORD: process.env.DB_PASSWORD,
  DB_PREFIX: 'scalecart_test_',
  // Redis database 1, so tests never touch the app's cache (database 0).
  // REDIS_PORT (.env) = the Compose Redis's host port, when 6379 is taken by something else on the machine.
  REDIS_URL: process.env.REDIS_URL ?? `redis://127.0.0.1:${process.env.REDIS_PORT ?? '6379'}/1`,
  // Own exchange and queues ("test." prefix), so the dev stack's worker never takes test messages.
  RABBITMQ_URL: `amqp://scalecart:${process.env.RABBITMQ_PASSWORD ?? ''}@127.0.0.1:5672`,
  MQ_PREFIX: 'test.',
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '1025',
  // Phase 11: no longer for login tokens (identity signs those); only the shop's own HMACs (drop passes).
  JWT_SECRET: 'test-only-secret-0123456789abcdefghijklmnop',
  // The identity service's stand-in: its public key checks the test users' tokens, and it answers email lookups.
  IDENTITY_URL: identity.url,
  HTTP_ACCESS_LOG: 'false',
  LOG_LEVEL: 'silent',
  // Tests reset the drop counters themselves (resetGates), never on a timer in the middle of a test.
  DROP_STOCK_GATE_RESET_SECONDS: '3600',
  // Every test request comes from 127.0.0.1: one shared bucket would throttle the whole suite.
  // rate-limit.e2e-spec.ts turns it on with small buckets.
  RATE_LIMIT_ENABLED: 'false',
  // Phase 8: the shared token for /internal/* calls between the shop and the payments service (tests only).
  INTERNAL_SERVICE_TOKEN: SERVICE_TOKEN,
  // Phase 12: most suites search with MySQL (they don't run the indexer); search.e2e-spec.ts switches to OpenSearch
  // with its own index, so the dev stack's "products" index is never touched.
  SEARCH_ENGINE: 'mysql',
  OPENSEARCH_URL: 'http://127.0.0.1:9200',
  SEARCH_INDEX: 'test-products',
};

/**
 * Phase 14: the sharded suite's own databases (prefix scalecart_tshard_): shard 0 = scalecart_tshard_orders, shard 1 =
 * scalecart_tshard_orders_1, both on the test MySQL. Separate from scalecart_test_*, because moving buckets there
 * would move the orders of other test files running at the same time.
 */
export const SHARDED_ENV: NodeJS.ProcessEnv = {
  DB_PREFIX: 'scalecart_tshard_',
  ORDER_SHARDS: `${TEST_ENV.DB_HOST}:${TEST_ENV.DB_PORT}/scalecart_tshard_orders_1`,
};

export async function startApp(
  adapter: HttpAdapterName = 'fastify',
  overrides: NodeJS.ProcessEnv = {},
): Promise<INestApplication> {
  const env = loadEnv({ ...TEST_ENV, HTTP_ADAPTER: adapter, ...overrides });
  const app = await createApp(env, { logger: false });
  // Listen on a random port: otherwise supertest starts a listener per request,
  // which piles up during the concurrency tests.
  await listen(app, { ...env, port: 0 }, '127.0.0.1');
  await waitForRedis(app);
  return app;
}

/**
 * The API with the AI model replaced by `llm` (a scripted fake): everything else is real
 * (HTTP, auth, validation, tools, MySQL, Redis), but no paid, slow or random model calls.
 */
export async function startAppWithLlm(
  llm: LlmClient,
  overrides: NodeJS.ProcessEnv = {},
): Promise<INestApplication> {
  const env = loadEnv({ ...TEST_ENV, GEMINI_API_KEY: 'not-used', ...overrides });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
    .overrideProvider(LLM_CLIENT)
    .useValue(llm)
    .compile();
  const app = moduleRef.createNestApplication(new FastifyAdapter(), { logger: false, rawBody: true });
  await listen(app, { ...env, port: 0 }, '127.0.0.1');
  await waitForRedis(app);
  return app;
}

/** The background worker (outbox relay, email consumer, cleanup), connected to RabbitMQ. */
export async function startWorker(
  overrides: NodeJS.ProcessEnv = {},
): Promise<INestApplication> {
  const env = loadEnv(
    // Jobs run only when a test calls them, never on their own in the middle of another test.
    { ...TEST_ENV, CLEANUP_INTERVAL_SECONDS: '3600', PAYMENT_JOBS_INTERVAL_SECONDS: '3600', ...overrides },
    'worker',
  );
  const app = await NestFactory.create(
    WorkerModule.forRoot(env),
    new FastifyAdapter(),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');
  const rabbit = app.get(RabbitService);
  for (let i = 0; i < 250 && !rabbit.isReady; i++) await sleep(20);
  if (!rabbit.isReady)
    throw new Error(
      'worker could not connect to RabbitMQ (docker compose up -d rabbitmq?)',
    );
  return app;
}

/** Emails in Mailpit whose subject contains `text`. */
export async function mailpitCount(text: string): Promise<number> {
  const res = await fetch(
    `http://127.0.0.1:8025/api/v1/search?query=${encodeURIComponent(`subject:"${text}"`)}`,
  );
  const body = (await res.json()) as { messages_count: number };
  return body.messages_count;
}

/** Polls until `check` is true (or fails after `timeoutMs`). */
export async function eventually(
  check: () => Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(100);
  }
}

/** Redis connects in the background (the app never waits for it); tests do. */
async function waitForRedis(app: INestApplication) {
  const redis = app.get(RedisService);
  for (let i = 0; i < 50 && !redis.isReady; i++) await sleep(20);
}

/** Current value of a Prometheus counter in this app instance, e.g. cache hits. */
export async function metric(
  app: INestApplication,
  pattern: RegExp,
): Promise<number> {
  const res = await http(app).get('/metrics').expect(200);
  return Number(res.text.match(pattern)?.[1] ?? 0);
}

export const http = (app: INestApplication) => request(app.getHttpServer());

export const dataSource = (
  app: INestApplication,
  module: ModuleName,
): DataSource => app.get(getDataSourceToken(module), { strict: false });

/** Unique per call, so test files can share the databases and run in parallel. */
export const unique = (prefix: string) =>
  `${prefix}-${randomUUID().slice(0, 8)}`;

export interface TestUser {
  id: string;
  email: string;
  accessToken: string;
}

/**
 * A customer, as the identity service would create one (Phase 11): users live in identity now, so the shop's tests
 * get a user id, an email the fake identity will answer for, and an access token signed with its key. `app` is unused
 * but kept, so the many tests calling registerUser(app) didn't change.
 */
export async function registerUser(_app?: INestApplication, role: 'customer' | 'admin' = 'customer'): Promise<TestUser> {
  const id = randomUUID();
  // The address every fake identity derives from the id (see fake-identity.ts), so any test process agrees on it.
  const email = `u-${id}@test.local`;
  return { id, email, accessToken: identity.sign({ sub: id, role, email }) };
}

export async function registerAdmin(app?: INestApplication): Promise<TestUser> {
  return registerUser(app, 'admin');
}

export async function createProduct(
  app: INestApplication,
  admin: TestUser,
  {
    priceCents = 1999,
    stock = 10,
    name = 'Test product',
    category = undefined as string | undefined,
  } = {},
): Promise<number> {
  const res = await http(app)
    .post('/products')
    .auth(admin.accessToken, { type: 'bearer' })
    .send({
      sku: unique('SKU'),
      name,
      priceCents,
      category,
      description: 'made for tests',
    })
    .expect(201);
  await http(app)
    .put(`/inventory/${res.body.id}`)
    .auth(admin.accessToken, { type: 'bearer' })
    .send({ available: stock })
    .expect(200);
  return res.body.id;
}
