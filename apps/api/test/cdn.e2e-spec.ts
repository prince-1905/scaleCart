import type { INestApplication } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { HttpAdapterName } from '../src/config/env.js';
import { DEFAULT_CACHE_CONTROL, EDGE_CACHE } from '../src/common/edge-cache.js';
import { createProduct, http, metric, registerAdmin, registerUser, startApp, type TestUser } from './support.js';

/**
 * Phase 15 (CDN): who may keep a copy of each response, and product photos resized on request.
 * The edge itself (NGINX) is checked live by infra/edge/check-edge.mjs; here: what the origin tells it.
 */
describe.each<HttpAdapterName>(['fastify', 'express'])('CDN headers and product photos (%s)', (adapter) => {
  let app: INestApplication;
  let admin: TestUser;
  let customer: TestUser;
  let mediaDir: string;
  let productId: number;

  beforeAll(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), 'scalecart-media-'));
    app = await startApp(adapter, { MEDIA_DIR: mediaDir });
    admin = await registerAdmin(app);
    customer = await registerUser(app);
    productId = await createProduct(app, admin, { category: 'footwear', name: 'Photo test sneaker' });
  });
  afterAll(async () => {
    await app.close();
    await rm(mediaDir, { recursive: true, force: true });
  });

  const asCustomer = (path: string) => http(app).get(path).auth(customer.accessToken, { type: 'bearer' });

  describe('Cache-Control', () => {
    it('public product reads may be kept by a CDN for a short while', async () => {
      for (const path of [`/products/${productId}`, '/products?limit=5', '/products/search?q=sneaker', '/products/search/facets']) {
        const res = await http(app).get(path).expect(200);
        expect(res.headers['cache-control'], path).toBe(EDGE_CACHE.SHORT);
      }
    });

    it("a shopper's own data is private: never stored by a shared cache", async () => {
      for (const path of ['/cart', '/orders', '/auth/me']) {
        const res = await asCustomer(path);
        expect(res.headers['cache-control'], `${path} (${res.status})`).toBe(DEFAULT_CACHE_CONTROL);
      }
      // Routes nobody marked are private too (secure by default), e.g. live stock numbers.
      const stock = await http(app).get(`/inventory?productIds=${productId}`);
      expect(stock.headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
    });

    it('errors are never public, even on a cacheable route, and a refused request (guard) is private too', async () => {
      const missing = await http(app).get('/products/999999999').expect(404);
      expect(missing.headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
      const badPhoto = await http(app).get(`/media/products/${productId}/1/999.webp`).expect(400);
      expect(badPhoto.headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
      const noToken = await http(app).get('/cart').expect(401);
      expect(noToken.headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
    });
  });

  describe('product photos', () => {
    it('a new photo gets version 1; each size is a WebP of that width, cacheable for a year', async () => {
      const set = await http(app).post(`/products/${productId}/image`).auth(admin.accessToken, { type: 'bearer' }).expect(201);
      expect(set.body.imageVersion).toBe(1);
      // The product page shows it at once (its Redis copy was dropped).
      expect((await http(app).get(`/products/${productId}`).expect(200)).body.imageVersion).toBe(1);

      const before = await metric(app, /media_resizes_total\{result="ok"\} (\d+)/);
      for (const width of [320, 640, 1280]) {
        const res = await http(app)
          .get(`/media/products/${productId}/1/${width}.webp`)
          .buffer(true)
          .parse((r, done) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => done(null, Buffer.concat(chunks)));
          })
          .expect(200);
        expect(res.headers['content-type']).toMatch(/^image\/webp/);
        expect(res.headers['cache-control']).toBe(EDGE_CACHE.IMMUTABLE);
        const meta = await sharp(res.body as Buffer).metadata();
        expect(meta.format).toBe('webp');
        expect(meta.width).toBe(width);
      }
      expect(await metric(app, /media_resizes_total\{result="ok"\} (\d+)/)).toBe(before + 3);
    });

    it('a replaced photo gets a NEW url (version 2); the old url keeps working for pages cached a moment ago', async () => {
      const current = (await http(app).get(`/products/${productId}`).expect(200)).body.imageVersion as number;
      const set = await http(app).post(`/products/${productId}/image`).auth(admin.accessToken, { type: 'bearer' }).expect(201);
      expect(set.body.imageVersion).toBe(current + 1);
      expect((await http(app).get(`/products/${productId}`).expect(200)).body.imageVersion).toBe(current + 1);
      await http(app).get(`/media/products/${productId}/${current + 1}/320.webp`).expect(200);
      await http(app).get(`/media/products/${productId}/${current}/320.webp`).expect(200);
    });

    it('only the listed sizes exist (nobody can make us resize to 10,000 sizes); unknown photos are 404', async () => {
      for (const file of ['500.webp', '640.png', '640', 'x.webp', '0640.webp']) {
        await http(app).get(`/media/products/${productId}/1/${file}`).expect(400);
      }
      await http(app).get(`/media/products/${productId}/0/640.webp`).expect(400);
      const missing = await http(app).get(`/media/products/${productId}/99/640.webp`).expect(404);
      expect(missing.headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
    });

    it('only admins can replace a photo', async () => {
      await http(app).post(`/products/${productId}/image`).auth(customer.accessToken, { type: 'bearer' }).expect(403);
      await http(app).post(`/products/${productId}/image`).expect(401);
      await http(app).post('/products/999999999/image').auth(admin.accessToken, { type: 'bearer' }).expect(404);
    });
  });
});

describe('photo resize bulkhead (E19b)', () => {
  let app: INestApplication;
  let mediaDir: string;

  beforeAll(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), 'scalecart-media-'));
    app = await startApp('fastify', { MEDIA_DIR: mediaDir, MEDIA_RESIZE_CONCURRENCY: '1', MEDIA_RESIZE_QUEUE: '2' });
  });
  afterAll(async () => {
    await app.close();
    await rm(mediaDir, { recursive: true, force: true });
  });

  it('a burst of misses: 1 resizing + 2 waiting, the rest a quick 503 (never cached), then it serves again', async () => {
    const admin = await registerAdmin(app);
    const id = await createProduct(app, admin, { category: 'home' });
    const { body } = await http(app).post(`/products/${id}/image`).auth(admin.accessToken, { type: 'bearer' }).expect(201);
    const url = `/media/products/${id}/${body.imageVersion}/1280.webp`;

    const answers = await Promise.all(Array.from({ length: 12 }, () => http(app).get(url)));
    const ok = answers.filter((r) => r.status === 200).length;
    const busy = answers.filter((r) => r.status === 503);
    expect(ok).toBe(3);
    expect(busy).toHaveLength(9);
    expect(busy[0].body.error).toBe('media_busy');
    expect(busy[0].headers['cache-control']).toBe(DEFAULT_CACHE_CONTROL);
    expect(await metric(app, /media_resizes_total\{result="busy"\} (\d+)/)).toBe(9);
    // Slots are given back: the next request is served.
    await http(app).get(url).expect(200);
  });
});
