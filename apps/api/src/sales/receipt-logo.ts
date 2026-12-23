import type { ReceiptLogo } from '@pos/receipts';
import sharp from 'sharp';

/** 58mm receipt printers are 384 dots wide (80mm ones 576), so 384 fits both. */
export const RECEIPT_LOGO_MAX_WIDTH = 384;
export const RECEIPT_LOGO_MAX_HEIGHT = 160;

/**
 * Turns an uploaded logo into what receipts need: a small PNG for pages and
 * emails, and black-and-white dots for thermal printers. Transparent areas
 * become white paper. Throws if the image can't be read.
 */
export async function prepareReceiptLogo(bytes: Buffer): Promise<ReceiptLogo> {
  const fit = { width: RECEIPT_LOGO_MAX_WIDTH, height: RECEIPT_LOGO_MAX_HEIGHT, fit: 'inside' as const, withoutEnlargement: true };
  // limitInputPixels guards against "decompression bombs": tiny files that expand to huge images.
  const source = () => sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().flatten({ background: '#ffffff' });
  const png = await source().resize(fit).png({ compressionLevel: 9 }).toBuffer();
  const { data, info } = await source().resize(fit).toColourspace('b-w').raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  const rowBytes = Math.ceil(width / 8);
  const raster = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Dark pixels print; light ones stay paper.
      if (data[(y * width + x) * channels]! < 128) raster[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  }
  return { png: png.toString('base64'), raster: { width, height, data: raster.toString('base64') } };
}

/** Prepared logos by business, reused until the logo changes. */
const cache = new Map<string, { updatedAt: number; logo: ReceiptLogo }>();

export async function cachedReceiptLogo(tenantId: string, updatedAt: Date, bytes: Buffer): Promise<ReceiptLogo> {
  const hit = cache.get(tenantId);
  if (hit && hit.updatedAt === updatedAt.getTime()) return hit.logo;
  const logo = await prepareReceiptLogo(bytes);
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(tenantId, { updatedAt: updatedAt.getTime(), logo });
  return logo;
}
