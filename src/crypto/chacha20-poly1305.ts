/**
 * Zero-dependency pure-TypeScript RFC 8439 ChaCha20-Poly1305 AEAD.
 * Works identically in Browser (including insecure HTTP/file contexts), Bun, and Node.js.
 */

export class CarrierAuthError extends Error {
  constructor(message: string = 'ChaCha20-Poly1305 authentication tag verification failed') {
    super(message);
    this.name = 'CarrierAuthError';
  }
}

const CHACHA_CONSTANTS = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
const POLY1305_P = (1n << 130n) - 5n;
const POLY1305_CLAMP = 0x0ffffffc0ffffffc0ffffffc0fffffffn;
const MASK_128 = (1n << 128n) - 1n;

function rotl32(v: number, c: number): number {
  return ((v << c) | (v >>> (32 - c))) >>> 0;
}

function quarterRound(s: Uint32Array, a: number, b: number, c: number, d: number): void {
  s[a] = (s[a] + s[b]) >>> 0;
  s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0;
  s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotl32(s[b] ^ s[c], 7);
}

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  const keyView = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const nonceView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);

  const init = new Uint32Array(16);
  init[0] = CHACHA_CONSTANTS[0];
  init[1] = CHACHA_CONSTANTS[1];
  init[2] = CHACHA_CONSTANTS[2];
  init[3] = CHACHA_CONSTANTS[3];
  for (let i = 0; i < 8; i++) {
    init[4 + i] = keyView.getUint32(i * 4, true);
  }
  init[12] = counter >>> 0;
  init[13] = nonceView.getUint32(0, true);
  init[14] = nonceView.getUint32(4, true);
  init[15] = nonceView.getUint32(8, true);

  const working = new Uint32Array(init);
  for (let i = 0; i < 10; i++) {
    // Column rounds
    quarterRound(working, 0, 4, 8, 12);
    quarterRound(working, 1, 5, 9, 13);
    quarterRound(working, 2, 6, 10, 14);
    quarterRound(working, 3, 7, 11, 15);
    // Diagonal rounds
    quarterRound(working, 0, 5, 10, 15);
    quarterRound(working, 1, 6, 11, 12);
    quarterRound(working, 2, 7, 8, 13);
    quarterRound(working, 3, 4, 9, 14);
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) {
    outView.setUint32(i * 4, (working[i] + init[i]) >>> 0, true);
  }
  return out;
}

export function chacha20Xor(
  key: Uint8Array,
  nonce: Uint8Array,
  counter: number,
  input: Uint8Array
): Uint8Array {
  if (key.length !== 32) throw new Error(`ChaCha20 key must be 32 bytes, got ${key.length}`);
  if (nonce.length !== 12) throw new Error(`ChaCha20 nonce must be 12 bytes, got ${nonce.length}`);

  const out = new Uint8Array(input.length);
  let blockCounter = counter >>> 0;

  for (let offset = 0; offset < input.length; offset += 64) {
    const keystream = chacha20Block(key, blockCounter++, nonce);
    const chunkLen = Math.min(64, input.length - offset);
    for (let i = 0; i < chunkLen; i++) {
      out[offset + i] = input[offset + i] ^ keystream[i];
    }
  }
  return out;
}

function bytesToBigIntLE(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

function bigIntToBytesLE(value: bigint, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = 0; i < length; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export function poly1305Mac(oneTimeKey32: Uint8Array, message: Uint8Array): Uint8Array {
  if (oneTimeKey32.length !== 32) {
    throw new Error(`Poly1305 key must be 32 bytes, got ${oneTimeKey32.length}`);
  }
  const r = bytesToBigIntLE(oneTimeKey32.subarray(0, 16)) & POLY1305_CLAMP;
  const s = bytesToBigIntLE(oneTimeKey32.subarray(16, 32));

  let acc = 0n;
  for (let offset = 0; offset < message.length; offset += 16) {
    const chunk = message.subarray(offset, Math.min(offset + 16, message.length));
    const n = bytesToBigIntLE(chunk) | (1n << BigInt(chunk.length * 8));
    acc = ((acc + n) * r) % POLY1305_P;
  }

  return bigIntToBytesLE((acc + s) & MASK_128, 16);
}

function buildPoly1305AeadInput(aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const aadPad = (16 - (aad.length % 16)) % 16;
  const ctPad = (16 - (ciphertext.length % 16)) % 16;
  const totalLen = aad.length + aadPad + ciphertext.length + ctPad + 16;

  const macData = new Uint8Array(totalLen);
  let pos = 0;
  macData.set(aad, pos);
  pos += aad.length + aadPad;
  macData.set(ciphertext, pos);
  pos += ciphertext.length + ctPad;

  const view = new DataView(macData.buffer);
  view.setBigUint64(pos, BigInt(aad.length), true);
  view.setBigUint64(pos + 8, BigInt(ciphertext.length), true);
  return macData;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Encrypt and authenticate `plaintext` using RFC 8439 ChaCha20-Poly1305.
 * Returns `ciphertext || tag (16 bytes)`.
 */
export function chacha20Poly1305Encrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0)
): Uint8Array {
  const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
  const ciphertext = chacha20Xor(key, nonce, 1, plaintext);
  const macInput = buildPoly1305AeadInput(aad, ciphertext);
  const tag = poly1305Mac(otk, macInput);

  const sealed = new Uint8Array(ciphertext.length + 16);
  sealed.set(ciphertext, 0);
  sealed.set(tag, ciphertext.length);
  return sealed;
}

/**
 * Verify authentication tag and decrypt `sealed` (`ciphertext || tag (16 bytes)`).
 * Throws `CarrierAuthError` if tampered or wrong key/nonce.
 */
export function chacha20Poly1305Decrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
  aad: Uint8Array = new Uint8Array(0)
): Uint8Array {
  if (sealed.length < 16) {
    throw new CarrierAuthError('Sealed payload shorter than 16-byte Poly1305 tag');
  }
  const ciphertext = sealed.subarray(0, sealed.length - 16);
  const receivedTag = sealed.subarray(sealed.length - 16);

  const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
  const macInput = buildPoly1305AeadInput(aad, ciphertext);
  const expectedTag = poly1305Mac(otk, macInput);

  if (!constantTimeEqual(receivedTag, expectedTag)) {
    throw new CarrierAuthError('Carrier payload failed ChaCha20-Poly1305 authentication');
  }

  return chacha20Xor(key, nonce, 1, ciphertext);
}
