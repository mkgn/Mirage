/**
 * Deterministic seeded PRNG utilities (FNV-1a 32-bit -> Mulberry32).
 *
 * NOTE: This PRNG is strictly for deterministic AST transforms, identifier picking,
 * and opcode shuffling — NEVER for cryptographic key derivation (use SHA-256 KDF
 * over the full UTF-8 seed string for ChaCha20-Poly1305 keys/nonces).
 */

export type SeedInput = string | number;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * Hash an arbitrary UTF-8 string into a deterministic unsigned 32-bit integer (FNV-1a).
 */
export function hashString32(input: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Normalize a string or numeric seed into a deterministic unsigned 32-bit integer
 * and canonical string representation.
 */
export function normalizeSeed(seed: SeedInput): { numeric: number; raw: string } {
  if (typeof seed === 'number') {
    if (!Number.isFinite(seed)) {
      throw new Error(`Invalid numeric seed: ${seed}`);
    }
    const normalized = seed >>> 0;
    return { numeric: normalized, raw: String(seed) };
  }
  const raw = String(seed);
  return { numeric: hashString32(raw), raw };
}

export interface DeterministicRng {
  /** Returns a deterministic float in [0, 1). */
  next(): number;
  /** Returns a deterministic unsigned 32-bit integer. */
  nextUint32(): number;
  /** Returns a deterministic integer in [0, max). */
  nextInt(max: number): number;
  /** Returns a deterministic integer in [min, max] (inclusive). */
  nextRange(min: number, max: number): number;
  /** Returns a new deterministically shuffled copy of `items` (Fisher-Yates). */
  shuffle<T>(items: readonly T[]): T[];
  /** Picks one item deterministically without mutating `items`. */
  pick<T>(items: readonly T[]): T;
  /** Creates an independent child RNG stream derived from this seed + `label`. */
  fork(label: string): DeterministicRng;
}

/**
 * Create a deterministic Mulberry32 PRNG from a string or numeric seed.
 */
export function createPrng(seed: SeedInput): DeterministicRng {
  const { numeric: baseSeed, raw: rawSeed } = normalizeSeed(seed);
  let state = baseSeed >>> 0;

  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0);
  };

  const next = (): number => nextUint32() / 0x100000000;

  const nextInt = (max: number): number => {
    if (!Number.isInteger(max) || max <= 0) {
      throw new Error(`nextInt(max) requires a positive integer, received ${max}`);
    }
    return nextUint32() % max;
  };

  const nextRange = (min: number, max: number): number => {
    if (!Number.isInteger(min) || !Number.isInteger(max) || max < min) {
      throw new Error(`nextRange(min, max) requires integers with max >= min, received [${min}, ${max}]`);
    }
    return min + nextInt(max - min + 1);
  };

  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = nextInt(i + 1);
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  };

  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) {
      throw new Error('Cannot pick from an empty array');
    }
    return items[nextInt(items.length)];
  };

  const fork = (label: string): DeterministicRng => {
    return createPrng(`${rawSeed}::${label}`);
  };

  return {
    next,
    nextUint32,
    nextInt,
    nextRange,
    shuffle,
    pick,
    fork,
  };
}
