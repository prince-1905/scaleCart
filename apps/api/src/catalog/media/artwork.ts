import sharp from 'sharp';

/**
 * Phase 15: the shop has no real product photos, so each product gets generated artwork: a big "original" (like a
 * photographer's upload), drawn from the product id and version. Our own drawing, so no copyright questions. Shapes,
 * gradients and grain make it about as hard to compress and resize as a real photo.
 */
export const ORIGINAL_SIZE = 1600;

const PALETTES: Record<string, [string, string, string]> = {
  electronics: ['#0f172a', '#2563eb', '#38bdf8'],
  fashion: ['#4a044e', '#db2777', '#f9a8d4'],
  footwear: ['#1c1917', '#ea580c', '#fdba74'],
  home: ['#14532d', '#65a30d', '#d9f99d'],
  kitchen: ['#450a0a', '#dc2626', '#fde68a'],
  beauty: ['#3b0764', '#a855f7', '#f5d0fe'],
  sports: ['#082f49', '#0891b2', '#a5f3fc'],
  books: ['#292524', '#a16207', '#fef3c7'],
};
const DEFAULT_PALETTE: [string, string, string] = ['#111827', '#6b7280', '#e5e7eb'];

/** Small deterministic random numbers (mulberry32): the same product and version always draw the same picture. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function artworkSvg(productId: number, version: number, category: string | null): string {
  const rnd = random(productId * 7919 + version * 104_729);
  const [dark, mid, light] = (category && PALETTES[category]) || DEFAULT_PALETTE;
  const s = ORIGINAL_SIZE;
  const shapes: string[] = [];
  for (let i = 0; i < 36; i++) {
    const x = Math.round(rnd() * s);
    const y = Math.round(rnd() * s);
    const r = Math.round(40 + rnd() * 320);
    const fill = [dark, mid, light][Math.floor(rnd() * 3)];
    const opacity = (0.15 + rnd() * 0.5).toFixed(2);
    if (rnd() < 0.5) {
      shapes.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" fill-opacity="${opacity}"/>`);
    } else {
      const angle = Math.round(rnd() * 180);
      shapes.push(
        `<rect x="${x - r}" y="${y - r / 2}" width="${2 * r}" height="${r}" rx="${Math.round(r / 6)}" fill="${fill}" ` +
          `fill-opacity="${opacity}" transform="rotate(${angle} ${x} ${y})"/>`,
      );
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${light}"/><stop offset="0.55" stop-color="${mid}"/><stop offset="1" stop-color="${dark}"/>
    </linearGradient>
    <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.75" numOctaves="3" seed="${productId % 997}"/>
      <feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="linear" slope="0.45"/></feComponentTransfer>
      <feBlend in2="SourceGraphic" mode="multiply"/></filter>
  </defs>
  <g filter="url(#grain)">
    <rect width="${s}" height="${s}" fill="url(#bg)"/>
    ${shapes.join('\n    ')}
  </g>
</svg>`;
}

/** The original photo as a high-quality JPEG (what a seller would upload). */
export function renderOriginal(productId: number, version: number, category: string | null): Promise<Buffer> {
  return sharp(Buffer.from(artworkSvg(productId, version, category))).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
}
