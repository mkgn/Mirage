import { chacha20Poly1305Encrypt } from '../crypto/chacha20-poly1305';
import { decodePng, encodePng } from '../png/codec';
import {
  CARRIER_MAGIC,
  CARRIER_HEADER_PLAIN_BYTES,
  CARRIER_TOTAL_OVERHEAD_BYTES,
  buildOpaquePixelPermutation,
  deriveCarrierKeyMaterial,
  extractCarrierPayload,
  type CarrierKeyMaterial,
} from '../runtime/carrier-loader';

export class CarrierCapacityError extends Error {
  readonly requiredBytes: number;
  readonly capacityBytes: number;
  readonly opaquePixels: number;
  readonly recommendedSideLength: number;

  constructor(requiredBytes: number, capacityBytes: number, opaquePixels: number) {
    const requiredOpaquePixels = Math.ceil((requiredBytes * 8) / 3);
    const recommendedSideLength = Math.ceil(Math.sqrt(requiredOpaquePixels));
    super(
      `Carrier PNG capacity exceeded: need ${requiredBytes} bytes (${requiredOpaquePixels} opaque pixels), ` +
        `but carrier only has ${capacityBytes} bytes (${opaquePixels} opaque pixels with Alpha === 255). ` +
        `Use a carrier with at least ${recommendedSideLength}x${recommendedSideLength} opaque pixels.`
    );
    this.name = 'CarrierCapacityError';
    this.requiredBytes = requiredBytes;
    this.capacityBytes = capacityBytes;
    this.opaquePixels = opaquePixels;
    this.recommendedSideLength = recommendedSideLength;
  }
}

export interface PackCarrierOptions {
  seed: string | number;
  /** Verify round-trip extraction & AEAD decryption after packing (default: true). */
  verifyRoundTrip?: boolean;
}

export interface PackCarrierResult {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  opaquePixels: number;
  capacityBytes: number;
  payloadBytes: number;
  utilizationRatio: number;
  keyMaterial: CarrierKeyMaterial;
}

function writeScatteredLsbBytes(
  rgba: Uint8Array,
  permutedOpaquePixels: Uint32Array,
  packet: Uint8Array
): void {
  let bitIndex = 0;
  for (let b = 0; b < packet.length; b++) {
    const byteVal = packet[b];
    for (let bit = 7; bit >= 0; bit--) {
      const bitVal = (byteVal >>> bit) & 1;
      const pixelSlot = Math.floor(bitIndex / 3);
      const channel = bitIndex % 3; // 0 = R, 1 = G, 2 = B
      const pixelIdx = permutedOpaquePixels[pixelSlot];
      const byteOff = (pixelIdx << 2) + channel;
      rgba[byteOff] = (rgba[byteOff] & 0xfe) | bitVal;
      bitIndex++;
    }
  }
}

/**
 * Encrypt `payload` with ChaCha20-Poly1305 AEAD (encrypted MRG1 header + authenticated body)
 * and pack its bits into scattered opaque pixels (`Alpha === 255` ONLY) of `carrierPngBytes`.
 */
export async function packCarrierPng(
  carrierPngBytes: Uint8Array,
  payload: Uint8Array,
  options: PackCarrierOptions
): Promise<PackCarrierResult> {
  const keyMaterial = deriveCarrierKeyMaterial(options.seed);
  const { width, height, data: rgba } = await decodePng(carrierPngBytes);

  const permutedOpaque = buildOpaquePixelPermutation(rgba, keyMaterial.scatterKey);
  const opaquePixels = permutedOpaque.length;
  const capacityBytes = Math.floor((opaquePixels * 3) / 8);
  const requiredBytes = CARRIER_TOTAL_OVERHEAD_BYTES + payload.length;

  if (requiredBytes > capacityBytes) {
    throw new CarrierCapacityError(requiredBytes, capacityBytes, opaquePixels);
  }

  // Frame 1: Plaintext header [Magic (4B) | PayloadLen (4B)] -> AEAD sealed (24B)
  const plainHeader = new Uint8Array(CARRIER_HEADER_PLAIN_BYTES);
  const hdrView = new DataView(plainHeader.buffer);
  hdrView.setUint32(0, CARRIER_MAGIC, false);
  hdrView.setUint32(4, payload.length, false);

  const sealedHeader = chacha20Poly1305Encrypt(
    keyMaterial.key,
    keyMaterial.headerNonce,
    plainHeader
  );

  // Frame 2: Payload AEAD sealed (payload.length + 16B) with header bound as AAD
  const sealedPayload = chacha20Poly1305Encrypt(
    keyMaterial.key,
    keyMaterial.payloadNonce,
    payload,
    plainHeader
  );

  const packet = new Uint8Array(sealedHeader.length + sealedPayload.length);
  packet.set(sealedHeader, 0);
  packet.set(sealedPayload, sealedHeader.length);

  // Mutate ONLY RGB LSBs of opaque pixels (Alpha === 255)
  const outRgba = new Uint8Array(rgba);
  writeScatteredLsbBytes(outRgba, permutedOpaque, packet);

  const outPng = await encodePng({ width, height, data: outRgba });

  if (options.verifyRoundTrip !== false) {
    const verified = await extractCarrierPayload(outPng, keyMaterial);
    if (verified.length !== payload.length) {
      throw new Error('Carrier round-trip verification failed: length mismatch');
    }
    for (let i = 0; i < payload.length; i++) {
      if (verified[i] !== payload[i]) {
        throw new Error(`Carrier round-trip verification failed at byte ${i}`);
      }
    }
  }

  return {
    pngBytes: outPng,
    width,
    height,
    opaquePixels,
    capacityBytes,
    payloadBytes: payload.length,
    utilizationRatio: requiredBytes / capacityBytes,
    keyMaterial,
  };
}
