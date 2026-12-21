import { crc32 } from '../crypto/sha256';
import { createPrng, type SeedInput } from '../core/prng';

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

export interface RgbaImage {
  width: number;
  height: number;
  /** Interleaved RGBA bytes, length === width * height * 4. */
  data: Uint8Array;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('CompressionStream("deflate") is required in this runtime');
  }
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(data as unknown as BufferSource);
  writer.close();
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return concatBytes(chunks);
}

async function zlibInflate(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('DecompressionStream("deflate") is required in this runtime');
  }
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  writer.write(data as unknown as BufferSource);
  writer.close();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return concatBytes(chunks);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(
  raw: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number
): Uint8Array {
  const stride = width * bytesPerPixel;
  const expectedLen = (stride + 1) * height;
  if (raw.length < expectedLen) {
    throw new Error(`PNG IDAT stream truncated: expected ${expectedLen} bytes, got ${raw.length}`);
  }

  const out = new Uint8Array(stride * height);
  let srcOff = 0;

  for (let y = 0; y < height; y++) {
    const filterType = raw[srcOff++];
    const rowOff = y * stride;
    const prevRowOff = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const rawByte = raw[srcOff++];
      const left = x >= bytesPerPixel ? out[rowOff + x - bytesPerPixel] : 0;
      const up = y > 0 ? out[prevRowOff + x] : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? out[prevRowOff + x - bytesPerPixel] : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = rawByte;
          break;
        case 1:
          recon = (rawByte + left) & 0xff;
          break;
        case 2:
          recon = (rawByte + up) & 0xff;
          break;
        case 3:
          recon = (rawByte + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      out[rowOff + x] = recon;
    }
  }

  return out;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const checksum = crc32(chunk.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, checksum, false);
  return chunk;
}

/**
 * Decode an 8-bit RGB or RGBA PNG into raw RGBA pixel bytes.
 * Bit-exact across Browser, Bun, and Node (no OffscreenCanvas / ICC / RFP distortion).
 */
export async function decodePng(pngBytes: Uint8Array): Promise<RgbaImage> {
  if (pngBytes.length < 8) {
    throw new Error('Invalid PNG: file too short');
  }
  for (let i = 0; i < 8; i++) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error('Invalid PNG signature');
    }
  }

  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  const idatChunks: Uint8Array[] = [];

  while (offset + 12 <= pngBytes.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      pngBytes[offset + 4],
      pngBytes[offset + 5],
      pngBytes[offset + 6],
      pngBytes[offset + 7]
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > pngBytes.length) {
      throw new Error(`Truncated PNG chunk "${type}"`);
    }

    const chunkData = pngBytes.subarray(dataStart, dataEnd);
    const expectedCrc = view.getUint32(dataEnd, false);
    const actualCrc = crc32(pngBytes.subarray(offset + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      throw new Error(`PNG CRC mismatch in chunk "${type}"`);
    }

    if (type === 'IHDR') {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = pngBytes[dataStart + 8];
      colorType = pngBytes[dataStart + 9];
      const compression = pngBytes[dataStart + 10];
      const filter = pngBytes[dataStart + 11];
      interlace = pngBytes[dataStart + 12];
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth ${bitDepth}; only 8-bit PNGs are supported`);
      }
      if (colorType !== 2 && colorType !== 6) {
        throw new Error(
          `Unsupported PNG color type ${colorType}; only 8-bit RGB (2) and RGBA (6) are supported`
        );
      }
      if (compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error('Unsupported PNG compression, filter, or Adam7 interlacing');
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || idatChunks.length === 0) {
    throw new Error('Invalid PNG: missing IHDR or IDAT chunk');
  }

  const inflated = await zlibInflate(concatBytes(idatChunks));
  const bpp = colorType === 6 ? 4 : 3;
  const pixels = unfilterScanlines(inflated, width, height, bpp);

  if (colorType === 6) {
    return { width, height, data: pixels };
  }

  // Expand 8-bit RGB -> RGBA with Alpha === 255
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    rgba[j] = pixels[i];
    rgba[j + 1] = pixels[i + 1];
    rgba[j + 2] = pixels[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

/**
 * Encode an RGBA image into a deterministic 8-bit RGBA PNG (filter type 0).
 */
export async function encodePng(image: RgbaImage): Promise<Uint8Array> {
  const { width, height, data } = image;
  if (data.length !== width * height * 4) {
    throw new Error(
      `Invalid RGBA buffer length: expected ${width * height * 4}, got ${data.length}`
    );
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // Filter type 0 (None)
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const compressed = await zlibDeflate(raw);
  return concatBytes([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', new Uint8Array(0)),
  ]);
}

/**
 * Generate a deterministic synthetic RGBA carrier PNG (optionally containing transparent
 * and semi-transparent pixels to test Alpha === 255 preservation).
 */
export async function createSyntheticCarrierPng(
  width: number,
  height: number,
  seed: SeedInput = 'synthetic-carrier',
  transparentRatio: number = 0
): Promise<Uint8Array> {
  const rng = createPrng(seed);
  const data = new Uint8Array(width * height * 4);

  for (let i = 0; i < width * height; i++) {
    const off = i * 4;
    data[off] = rng.nextInt(256);
    data[off + 1] = rng.nextInt(256);
    data[off + 2] = rng.nextInt(256);
    if (transparentRatio > 0 && rng.next() < transparentRatio) {
      // Mix of fully transparent (0) and semi-transparent (1..254)
      data[off + 3] = rng.next() < 0.5 ? 0 : rng.nextRange(1, 254);
    } else {
      data[off + 3] = 255;
    }
  }

  return encodePng({ width, height, data });
}
