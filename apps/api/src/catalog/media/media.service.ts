import { Inject, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { ENV, type Env } from '../../config/env.js';
import { MetricsService } from '../../observability/metrics.service.js';
import { CatalogService, type ProductView } from '../catalog.service.js';
import { renderOriginal } from './artwork.js';

/** The only sizes we make: the browser picks one with `srcset`. A fixed list, so nobody can ask for 10,000 sizes. */
export const IMAGE_WIDTHS = [320, 640, 1280] as const;
export type ImageWidth = (typeof IMAGE_WIDTHS)[number];

/*
 * E19b: by default libvips uses one thread per CPU it can SEE (16 here, although the container may use 1) and keeps a
 * cache of decoded images; with many photos resized at once the API sat at its 512 MB limit, slowed to a crawl and was
 * finally OOM-killed. One thread per resize (parallelism comes from MEDIA_RESIZE_CONCURRENCY) and no cache.
 */
sharp.concurrency(1);
sharp.cache(false);

export const originalPath = (mediaDir: string, productId: number, version: number) =>
  join(mediaDir, 'products', String(productId), `v${version}.jpg`);

/** Writes a file so readers never see half of it: write a temp file, then rename (atomic on one disk). */
async function writeAtomic(path: string, data: Buffer) {
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, data);
  await rename(temp, path);
}

/** Stores one original photo; returns nothing, the caller records the version. */
export async function saveOriginal(mediaDir: string, productId: number, version: number, data: Buffer) {
  const path = originalPath(mediaDir, productId, version);
  await mkdir(join(mediaDir, 'products', String(productId)), { recursive: true });
  await writeAtomic(path, data);
}

/**
 * Phase 15: product photos, resized on request (the imgix / Cloudinary pattern).
 *
 * The originals are big (1600 px) and kept in MEDIA_DIR, our stand-in for S3. Every request for a size decodes the
 * original, shrinks it and encodes WebP: tens to hundreds of ms of CPU. That's deliberate: this is the work a CDN saves.
 * Each (product, version, width) is a URL whose bytes never change, so a CDN can keep it for a year.
 *
 * No database lookup per image: the version is in the URL and the files are the source of truth.
 */
@Injectable()
export class MediaService {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly catalog: CatalogService,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Bulkhead (E19b): at most MEDIA_RESIZE_CONCURRENCY resizes at once, at most MEDIA_RESIZE_QUEUE waiting; the rest get a
   * quick 503. Without it a burst of misses (a cold CDN, no CDN) queued hundreds of resizes: the API ran out of memory,
   * its thread pool was full (MySQL connects timed out for carts too), and it kept resizing for shoppers who had long
   * given up. A 503 is never cached (errors stay private), so the shopper's retry or the next visitor tries again.
   */
  private async slot(): Promise<() => void> {
    const release = () => {
      const next = this.waiting.shift();
      if (next) next(); // hand the slot straight to the next in line
      else this.active--;
    };
    if (this.active < this.env.mediaResizeConcurrency) {
      this.active++;
      return release;
    }
    if (this.waiting.length >= this.env.mediaResizeQueue) {
      this.metrics.mediaResizes.inc({ result: 'busy' });
      throw new ServiceUnavailableException({ statusCode: 503, error: 'media_busy', message: 'too many photos being prepared; try again in a moment' });
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    return release;
  }

  async resized(productId: number, version: number, width: ImageWidth): Promise<Buffer> {
    const release = await this.slot();
    try {
      return await this.resize(productId, version, width);
    } finally {
      release();
    }
  }

  private async resize(productId: number, version: number, width: ImageWidth): Promise<Buffer> {
    const stop = this.metrics.mediaResizeSeconds.startTimer({ width: String(width) });
    let original: Buffer;
    try {
      original = await readFile(originalPath(this.env.mediaDir, productId, version));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.metrics.mediaResizes.inc({ result: 'not_found' });
      throw new NotFoundException('image not found');
    }
    const out = await sharp(original).resize(width).webp({ quality: 78 }).toBuffer();
    stop();
    this.metrics.mediaResizes.inc({ result: 'ok' });
    return out;
  }

  /**
   * A new photo for a product (admin). A real shop uploads the seller's file (often straight to S3 with a pre-signed
   * URL); we draw new artwork. Either way the photo gets the NEXT version, so it has a new URL: caches holding the old
   * URL are simply never asked again, nothing has to be purged. Old versions stay (pages cached a moment ago still
   * point at them).
   */
  async replace(productId: number): Promise<ProductView> {
    const product = await this.catalog.getById(productId);
    if (!product) throw new NotFoundException('product not found');
    const version = (product.imageVersion ?? 0) + 1;
    await saveOriginal(this.env.mediaDir, productId, version, await renderOriginal(productId, version, product.category));
    // File first, then the row: a crash in between leaves an unused file, never a row pointing at no file.
    return this.catalog.setImageVersion(productId, version);
  }
}
