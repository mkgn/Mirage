import { describe, expect, test } from 'bun:test';
import {
  sha256,
  crc32,
  chacha20Poly1305Encrypt,
  chacha20Poly1305Decrypt,
  CarrierAuthError,
  decodePng,
  encodePng,
  createSyntheticCarrierPng,
  packCarrierPng,
  extractCarrierPayload,
  createMirageRuntime,
  CarrierCapacityError,
  MirageNotInitializedError,
} from '../src';

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('Phase 2: Crypto Primitives (SHA-256, CRC32, RFC 8439 ChaCha20-Poly1305)', () => {
  test('SHA-256 matches official FIPS 180-4 test vectors', () => {
    expect(bytesToHex(sha256('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    expect(bytesToHex(sha256(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    );
  });

  test('CRC32 matches IEEE 802.3 standard test vector ("123456789")', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  test('ChaCha20-Poly1305 matches RFC 8439 Section 2.8.2 test vector', () => {
    const key = hexToBytes(
      '808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f'
    );
    const nonce = hexToBytes('070000004041424344454647');
    const aad = hexToBytes('50515253c0c1c2c3c4c5c6c7');
    const plaintext = new TextEncoder().encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it."
    );
    const expectedCiphertext = hexToBytes(
      'd31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6' +
        '3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36' +
        '92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc' +
        '3ff4def08e4b7a9de576d26586cec64b6116'
    );
    const expectedTag = hexToBytes('1ae10b594f09e26a7e902ecbd0600691');

    const sealed = chacha20Poly1305Encrypt(key, nonce, plaintext, aad);
    expect(bytesToHex(sealed.subarray(0, plaintext.length))).toBe(bytesToHex(expectedCiphertext));
    expect(bytesToHex(sealed.subarray(plaintext.length))).toBe(bytesToHex(expectedTag));

    const decrypted = chacha20Poly1305Decrypt(key, nonce, sealed, aad);
    expect(decrypted).toEqual(plaintext);

    // Flipping 1 bit in ciphertext must fail authentication
    const tampered = new Uint8Array(sealed);
    tampered[5] ^= 0x01;
    expect(() => chacha20Poly1305Decrypt(key, nonce, tampered, aad)).toThrow(CarrierAuthError);
  });
});

describe('Phase 2: Pure-TS PNG Codec & Scattered AEAD Carrier Steganography', () => {
  test('round-trips payload through carrier PNG and is strictly deterministic', async () => {
    const carrier = await createSyntheticCarrierPng(64, 64, 'base-img-1', 0.25);
    const payload = new Uint8Array(512);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37 + 13) & 0xff;

    const r1 = await packCarrierPng(carrier, payload, { seed: 'mirage-carrier-seed' });
    const r2 = await packCarrierPng(carrier, payload, { seed: 'mirage-carrier-seed' });

    expect(r1.pngBytes).toEqual(r2.pngBytes);
    expect(r1.payloadBytes).toBe(512);
    expect(r1.utilizationRatio).toBeGreaterThan(0);
    expect(r1.utilizationRatio).toBeLessThan(1);

    const extracted = await extractCarrierPayload(r1.pngBytes, 'mirage-carrier-seed');
    expect(extracted).toEqual(payload);
  });

  test('never mutates any pixel with Alpha < 255 (strict Alpha === 255 invariant)', async () => {
    const carrier = await createSyntheticCarrierPng(48, 48, 'alpha-guard-img', 0.4);
    const before = await decodePng(carrier);
    const payload = new TextEncoder().encode('mirage-vm-bytecode-payload-alpha-test-1234567890');

    const packed = await packCarrierPng(carrier, payload, { seed: 'alpha-seed' });
    const after = await decodePng(packed.pngBytes);

    let nonOpaqueChecked = 0;
    for (let p = 0; p < before.width * before.height; p++) {
      const off = p * 4;
      // Alpha channel must never change on any pixel
      expect(after.data[off + 3]).toBe(before.data[off + 3]);

      if (before.data[off + 3] < 255) {
        nonOpaqueChecked++;
        // R, G, B must be 100% bit-identical on non-opaque pixels
        expect(after.data[off]).toBe(before.data[off]);
        expect(after.data[off + 1]).toBe(before.data[off + 1]);
        expect(after.data[off + 2]).toBe(before.data[off + 2]);
      } else {
        // On opaque pixels, only the LSB (bit 0) may differ
        expect(after.data[off] & 0xfe).toBe(before.data[off] & 0xfe);
        expect(after.data[off + 1] & 0xfe).toBe(before.data[off + 1] & 0xfe);
        expect(after.data[off + 2] & 0xfe).toBe(before.data[off + 2] & 0xfe);
      }
    }
    expect(nonOpaqueChecked).toBeGreaterThan(200);
  });

  test('rejects tampered carrier pixels and wrong seeds via Poly1305 AEAD', async () => {
    const carrier = await createSyntheticCarrierPng(32, 32, 'tamper-img', 0);
    const payload = new TextEncoder().encode('secret-vm-instructions');
    const packed = await packCarrierPng(carrier, payload, { seed: 'correct-seed' });

    // Wrong seed must throw CarrierAuthError
    await expect(extractCarrierPayload(packed.pngBytes, 'wrong-seed')).rejects.toThrow(
      CarrierAuthError
    );

    // Flip 1 LSB in every opaque pixel (guaranteed to flip at least one payload bit) -> AEAD must reject
    const img = await decodePng(packed.pngBytes);
    for (let p = 0; p < img.width * img.height; p++) {
      img.data[p * 4] ^= 1;
    }
    const tamperedPng = await encodePng(img);
    await expect(extractCarrierPayload(tamperedPng, 'correct-seed')).rejects.toThrow(
      CarrierAuthError
    );
  });

  test('throws CarrierCapacityError with diagnostics when opaque pixels are insufficient', async () => {
    // 10x10 = 100 pixels -> max ~37 bytes capacity, less than 40B AEAD overhead + 100B payload
    const tinyCarrier = await createSyntheticCarrierPng(10, 10, 'tiny', 0.2);
    const bigPayload = new Uint8Array(100);

    await expect(
      packCarrierPng(tinyCarrier, bigPayload, { seed: 'cap-seed' })
    ).rejects.toThrow(CarrierCapacityError);
  });

  test('createMirageRuntime enforces MirageNotInitializedError and caches idempotent initMirage()', async () => {
    const carrier = await createSyntheticCarrierPng(32, 32, 'runtime-img', 0);
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const packed = await packCarrierPng(carrier, payload, { seed: 'rt-seed' });

    const rt = createMirageRuntime('rt-seed');
    expect(rt.isInitialized()).toBe(false);
    expect(() => rt.getPayload()).toThrow(MirageNotInitializedError);

    // Concurrent calls share the same initialization promise
    const [p1, p2] = await Promise.all([
      rt.initMirage(packed.pngBytes),
      rt.initMirage(packed.pngBytes),
    ]);
    expect(p1).toEqual(payload);
    expect(p2).toBe(p1);
    expect(rt.isInitialized()).toBe(true);
    expect(rt.getPayload()).toEqual(payload);
  });
});
