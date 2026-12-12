import { loadEnv, parseOrderShards } from './env.js';

const SECRET = 'x'.repeat(32);

describe('loadEnv', () => {
  it('uses safe defaults', () => {
    expect(loadEnv({ JWT_SECRET: SECRET })).toEqual({
      port: 3000,
      httpAdapter: 'fastify',
      logLevel: 'info',
      httpAccessLog: true,
      labEndpoints: false,
      serviceName: 'scalecart-api',
      db: {
        host: '127.0.0.1',
        port: 3307,
        user: 'scalecart',
        password: '',
        databasePrefix: 'scalecart_',
        poolSize: 5,
        replica: null,
        orderShards: [],
        shardReadTimeoutMs: 2000,
      },
      jwtSecret: SECRET,
      identityUrl: 'http://127.0.0.1:3003',
      identityTimeoutMs: 1000,
      searchEngine: 'opensearch',
      openSearchUrl: 'http://127.0.0.1:9200',
      searchIndex: 'products',
      searchTimeoutMs: 1000,
      searchFallbackConcurrency: 4,
      stockReservation: 'atomic',
      listenBacklog: 4096,
      redisUrl: 'redis://127.0.0.1:6379',
      cacheEnabled: true,
      cacheTtlSeconds: 60,
      mediaDir: 'media',
      mediaResizeConcurrency: 2,
      mediaResizeQueue: 16,
      apiDocs: true,
      role: 'api',
      notifyMode: 'outbox',
      rabbitmqUrl: 'amqp://scalecart:scalecart@127.0.0.1:5672',
      mqPrefix: '',
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      mailFrom: 'ScaleCart <orders@scalecart.local>',
      cleanupIntervalSeconds: 60,
      geminiApiKey: '',
      aiModel: 'gemini-3.6-flash',
      aiThinkingLevel: 'minimal',
      aiTimeoutMs: 30_000,
      aiChatPerMinute: 10,
      paymentTimeoutSeconds: 900,
      paymentJobsIntervalSeconds: 30,
      internalServiceToken: '',
      paymentsUrl: 'http://127.0.0.1:3002',
      paymentsTimeoutMs: 3000,
      dropStockGate: true,
      dropStockGateResetSeconds: 10,
      shutdownDrainSeconds: 5,
      httpMaxRequestsPerSocket: 0,
      rateLimitEnabled: true,
      rateLimits: {
        default: { capacity: 60, refillPerSecond: 20 },
        auth: { capacity: 10, refillPerSecond: 0.2 },
        checkout: { capacity: 5, refillPerSecond: 0.5 },
      },
      trustProxy: false,
    });
  });

  it('lets the worker run without the API’s token secret', () => {
    expect(() => loadEnv({}, 'worker')).not.toThrow();
    expect(loadEnv({}, 'worker')).toMatchObject({ role: 'worker', port: 3001, serviceName: 'scalecart-worker' });
  });

  it('only allows synchronous email in lab mode', () => {
    expect(() => loadEnv({ JWT_SECRET: SECRET, NOTIFY_MODE: 'sync' })).toThrow(/LAB_ENDPOINTS/);
    expect(loadEnv({ JWT_SECRET: SECRET, NOTIFY_MODE: 'sync', LAB_ENDPOINTS: 'true' }).notifyMode).toBe('sync');
  });

  it('parses overrides', () => {
    const env = loadEnv({
      JWT_SECRET: SECRET,
      PORT: '8080',
      HTTP_ADAPTER: 'Express',
      HTTP_ACCESS_LOG: 'false',
      LAB_ENDPOINTS: 'true',
      DB_HOST: 'mysql',
      DB_PORT: '3306',
      DB_POOL_SIZE: '10',
      STOCK_RESERVATION: 'naive',
    });
    expect(env).toMatchObject({
      port: 8080,
      httpAdapter: 'express',
      httpAccessLog: false,
      labEndpoints: true,
      db: { host: 'mysql', port: 3306, poolSize: 10 },
      stockReservation: 'naive',
    });
  });

  it('rejects an unknown adapter', () => {
    expect(() => loadEnv({ JWT_SECRET: SECRET, HTTP_ADAPTER: 'koa' })).toThrow(/HTTP_ADAPTER/);
  });

  it('rejects an unknown AI thinking level', () => {
    expect(() => loadEnv({ JWT_SECRET: SECRET, AI_THINKING_LEVEL: 'extreme' })).toThrow(
      /AI_THINKING_LEVEL/,
    );
  });

  it('rejects an invalid port', () => {
    expect(() => loadEnv({ JWT_SECRET: SECRET, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('requires a long JWT secret', () => {
    expect(() => loadEnv({})).toThrow(/JWT_SECRET/);
    expect(() => loadEnv({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('only allows the unsafe stock strategies in lab mode', () => {
    expect(() => loadEnv({ JWT_SECRET: SECRET, STOCK_RESERVATION: 'naive' })).toThrow(
      /LAB_ENDPOINTS/,
    );
    expect(() =>
      loadEnv({ JWT_SECRET: SECRET, LAB_ENDPOINTS: 'true', STOCK_RESERVATION: 'magic' }),
    ).toThrow(/STOCK_RESERVATION/);
  });

  it('reads extra orders shards (Phase 14)', () => {
    expect(parseOrderShards('mysql-orders-1:3306; db2:3310/scalecart_test_orders_2', 'scalecart_orders')).toEqual([
      { host: 'mysql-orders-1', port: 3306, database: 'scalecart_orders' },
      { host: 'db2', port: 3310, database: 'scalecart_test_orders_2' },
    ]);
    expect(parseOrderShards('', 'scalecart_orders')).toEqual([]);
    expect(() => parseOrderShards('db2/x', 'scalecart_orders')).toThrow(/host:port/);
    expect(() => parseOrderShards('db2:3306/bad-name;drop', 'scalecart_orders')).toThrow();
  });
});
