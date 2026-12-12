import { BadRequestException, Controller, Get, Param, ParseIntPipe, StreamableFile } from '@nestjs/common';
import { Public } from '../../common/auth.js';
import { EDGE_CACHE, EdgeCache } from '../../common/edge-cache.js';
import { IMAGE_WIDTHS, MediaService } from './media.service.js';

/**
 * Phase 15: product photos. `GET /media/products/42/3/640.webp` = product 42, photo version 3, 640 px wide.
 * The URL never changes meaning, so browsers and the CDN keep it for a year (`immutable`).
 */
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Public()
  @EdgeCache(EDGE_CACHE.IMMUTABLE)
  @Get('products/:id/:version/:file')
  async productImage(
    @Param('id', ParseIntPipe) id: number,
    @Param('version', ParseIntPipe) version: number,
    @Param('file') file: string,
  ): Promise<StreamableFile> {
    // Exact names only: "0640.webp" would be the same photo under another URL, i.e. another CDN cache entry and
    // another resize (a way to turn every request into a miss).
    const width = IMAGE_WIDTHS.find((w) => file === `${w}.webp`);
    if (!width) {
      throw new BadRequestException(`size must be one of ${IMAGE_WIDTHS.map((w) => `${w}.webp`).join(', ')}`);
    }
    if (id < 1 || version < 1) throw new BadRequestException('bad product id or version');
    const body = await this.media.resized(id, version, width);
    // StreamableFile: sent as bytes by both adapters (Express would turn a plain Buffer into JSON).
    return new StreamableFile(body, { type: 'image/webp', length: body.length });
  }
}
