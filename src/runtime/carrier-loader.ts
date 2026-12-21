import { sha256, deriveCarrierMaterial } from '../crypto/sha256';
import {
  chacha20Xor,
  chacha20Poly1305Decrypt,
  CarrierAuthError,
} from '../crypto/chacha20-poly1305';
import { decodePng } from '../png/codec';

/** 4-byte ASCII magic "MRG1" (0x4D524731). */
export const CARRIER_MAGIC = 0x4d524731;
/** Plaintext header size: 4B magic + 4B uint32BE payload length. */
export const CARRIER_HEADER_PLAIN_BYTES = 8;
/** AEAD-sealed header size: 8B ciphertext + 16B Poly1305 tag. */
export const CARRIER_HEADER_SEALED_BYTES = CARRIER_HEADER_PLAIN_BYTES + 16;
/** Total AEAD overhead across both header and payload envelopes (24 + 16 = 40 bytes). */
export const CARRIER_TOTAL_OVERHEAD_BYTES = CARRIER_HEADER_SEALED_BYTES + 16;

export class MirageNotInitializedError extends Error {
  constructor(
    message: string = 'Mirage runtime not initialized. Call `await initMirage(carrier)` before invoking protected functions.'
  ) {
    super(message);
    this.name = 'MirageNotInitializedError';
  }
}

export interface CarrierKeyMaterial {
  key: Uint8Array;
  headerNonce: Uint8Array;
  payloadNonce: Uint8Array;
  scatterKey: Uint8Array;
}

export const PACKED_KEY_MATERIAL_BYTES = 88; // 32 + 12 + 12 + 32

export function packKeyMaterial(km: CarrierKeyMaterial): Uint8Array {
  const out = new Uint8Array(PACKED_KEY_MATERIAL_BYTES);
  out.set(km.key, 0);
  out.set(km.headerNonce, 32);
  out.set(km.payloadNonce, 44);
  out.set(km.scatterKey, 56);
  return out;
}

export function unpackKeyMaterial(packed: Uint8Array): CarrierKeyMaterial {
  if (packed.length !== PACKED_KEY_MATERIAL_BYTES) {
    throw new Error(`Invalid packed key material length: ${packed.length}`);
  }
  return {
    key: packed.subarray(0, 32),
    headerNonce: packed.subarray(32, 44),
    payloadNonce: packed.subarray(44, 56),
    scatterKey: packed.subarray(56, 88),
  };
}

/**
 * Derive full-entropy AEAD key, distinct header/payload nonces, and scatter key from a build seed.
 */
export function deriveCarrierKeyMaterial(seed: string | number): CarrierKeyMaterial {
  const base = deriveCarrierMaterial(seed);
  const hdrNonce = sha256(`mirage:v1:aead-hdr-nonce:${String(seed)}`).subarray(0, 12);
  return {
    key: base.key,
    headerNonce: hdrNonce,
    payloadNonce: base.nonce,
    scatterKey: base.scatterKey,
  };
}

/**
 * Collect all opaque pixel indices (`Alpha === 255`) and deterministically permute them
 * using a ChaCha20 keystream seeded by `scatterKey` (Fisher-Yates).
 */
export function buildOpaquePixelPermutation(
  rgba: Uint8Array,
  scatterKey: Uint8Array
): Uint32Array {
  const pixelCount = rgba.length >>> 2;
  let opaqueCount = 0;
  for (let p = 0; p < pixelCount; p++) {
    if (rgba[(p << 2) + 3] === 255) opaqueCount++;
  }

  const indices = new Uint32Array(opaqueCount);
  let pos = 0;
  for (let p = 0; p < pixelCount; p++) {
    if (rgba[(p << 2) + 3] === 255) {
      indices[pos++] = p;
    }
  }

  if (opaqueCount <= 1) return indices;

  // Generate 4 random bytes per swap step via ChaCha20 keystream
  const zeroNonce = new Uint8Array(12);
  const randBytes = chacha20Xor(scatterKey, zeroNonce, 1, new Uint8Array(opaqueCount * 4));
  const randView = new DataView(randBytes.buffer);

  for (let i = opaqueCount - 1; i > 0; i--) {
    const r = randView.getUint32(i * 4, true);
    const j = r % (i + 1);
    const tmp = indices[i];
    indices[i] = indices[j];
    indices[j] = tmp;
  }

  return indices;
}

/**
 * Read `byteLength` bytes starting at `byteOffset` from scattered opaque-pixel RGB LSBs.
 */
export function readScatteredLsbBytes(
  rgba: Uint8Array,
  permutedOpaquePixels: Uint32Array,
  byteOffset: number,
  byteLength: number
): Uint8Array {
  const out = new Uint8Array(byteLength);
  let bitIndex = byteOffset * 8;

  for (let b = 0; b < byteLength; b++) {
    let val = 0;
    for (let bit = 7; bit >= 0; bit--) {
      const pixelSlot = Math.floor(bitIndex / 3);
      const channel = bitIndex % 3; // 0 = R, 1 = G, 2 = B
      const pixelIdx = permutedOpaquePixels[pixelSlot];
      const lsb = rgba[(pixelIdx << 2) + channel] & 1;
      val |= lsb << bit;
      bitIndex++;
    }
    out[b] = val;
  }

  return out;
}

export type CarrierSource = string | URL | ArrayBuffer | Uint8Array;

async function resolveCarrierBytes(source: CarrierSource): Promise<Uint8Array> {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);

  const str = source instanceof URL ? source.href : source;
  const isBrowser = typeof window !== 'undefined' || typeof self !== 'undefined';

  if (
    /^https?:\/\//i.test(str) ||
    /^data:/i.test(str) ||
    /^blob:/i.test(str) ||
    (isBrowser && (str.startsWith('./') || str.startsWith('/') || str.startsWith('../')))
  ) {
    const res = await fetch(str);
    if (!res.ok) {
      throw new Error(`Failed to fetch carrier asset from ${str}: HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  // Local filesystem path in Bun / Node (indirected specifier prevents Rollup/Vite from bundling node:fs)
  const fsSpec = ['node', 'fs/promises'].join(':');
  const fs = (await import(/* @vite-ignore */ fsSpec)) as typeof import('node:fs/promises');
  const buf = await fs.readFile(str);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Extract, authenticate (ChaCha20-Poly1305), and decrypt the VM bytecode payload from a carrier PNG.
 * Uses the pure-TS PNG decoder across Browser, Bun, and Node (no OffscreenCanvas / getImageData).
 */
export async function extractCarrierPayload(
  source: CarrierSource,
  keyMaterialOrSeed: CarrierKeyMaterial | Uint8Array | string | number
): Promise<Uint8Array> {
  const km =
    keyMaterialOrSeed instanceof Uint8Array
      ? unpackKeyMaterial(keyMaterialOrSeed)
      : typeof keyMaterialOrSeed === 'string' || typeof keyMaterialOrSeed === 'number'
        ? deriveCarrierKeyMaterial(keyMaterialOrSeed)
        : keyMaterialOrSeed;

  const pngBytes = await resolveCarrierBytes(source);
  const { data: rgba } = await decodePng(pngBytes);
  const permuted = buildOpaquePixelPermutation(rgba, km.scatterKey);
  const capacityBytes = Math.floor((permuted.length * 3) / 8);

  if (capacityBytes < CARRIER_TOTAL_OVERHEAD_BYTES) {
    throw new CarrierAuthError(
      `Carrier PNG opaque capacity (${capacityBytes} bytes) is smaller than minimum AEAD envelope (${CARRIER_TOTAL_OVERHEAD_BYTES} bytes)`
    );
  }

  // Frame 1: Decrypt and verify 24-byte AEAD header envelope
  const sealedHeader = readScatteredLsbBytes(rgba, permuted, 0, CARRIER_HEADER_SEALED_BYTES);
  const plainHeader = chacha20Poly1305Decrypt(km.key, km.headerNonce, sealedHeader);

  const headerView = new DataView(
    plainHeader.buffer,
    plainHeader.byteOffset,
    plainHeader.byteLength
  );
  const magic = headerView.getUint32(0, false);
  const payloadLength = headerView.getUint32(4, false);

  if (magic !== CARRIER_MAGIC) {
    throw new CarrierAuthError(
      `Invalid carrier magic 0x${magic.toString(16)}; expected 0x${CARRIER_MAGIC.toString(16)}`
    );
  }

  const totalRequired = CARRIER_TOTAL_OVERHEAD_BYTES + payloadLength;
  if (totalRequired > capacityBytes) {
    throw new CarrierAuthError(
      `Carrier payload length (${payloadLength} bytes) exceeds image opaque capacity (${capacityBytes} bytes)`
    );
  }

  // Frame 2: Decrypt and verify payload with plaintext header bound as AAD
  const sealedPayload = readScatteredLsbBytes(
    rgba,
    permuted,
    CARRIER_HEADER_SEALED_BYTES,
    payloadLength + 16
  );

  return chacha20Poly1305Decrypt(km.key, km.payloadNonce, sealedPayload, plainHeader);
}

/**
 * Idempotent runtime hydration controller used by carrier-backed protected modules.
 * Guarantees concurrent `initMirage()` calls share a single promise and throws
 * `MirageNotInitializedError` if protected functions are invoked before hydration completes.
 */
export interface MirageRuntimeHandle {
  initMirage(carrier: CarrierSource): Promise<Uint8Array>;
  getPayload(): Uint8Array;
  isInitialized(): boolean;
  reset(): void;
}

export function createMirageRuntime(
  keyMaterialOrSeed: CarrierKeyMaterial | Uint8Array | string | number
): MirageRuntimeHandle {
  let payload: Uint8Array | null = null;
  let initPromise: Promise<Uint8Array> | null = null;

  return {
    initMirage(carrier: CarrierSource): Promise<Uint8Array> {
      if (payload) return Promise.resolve(payload);
      if (initPromise) return initPromise;

      initPromise = extractCarrierPayload(carrier, keyMaterialOrSeed)
        .then((bytes) => {
          payload = bytes;
          return bytes;
        })
        .catch((err) => {
          initPromise = null;
          throw err;
        });

      return initPromise;
    },

    getPayload(): Uint8Array {
      if (!payload) {
        throw new MirageNotInitializedError();
      }
      return payload;
    },

    isInitialized(): boolean {
      return payload !== null;
    },

    reset(): void {
      payload = null;
      initPromise = null;
    },
  };
}
