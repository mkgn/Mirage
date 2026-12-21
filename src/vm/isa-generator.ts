import { createPrng, type SeedInput } from '../core/prng';
import type { IsaManifestEntry } from '../core/manifest';
import { ALL_IR_OPCODES, type IrOpcode } from './ir';
import type { SynthesizedHandlerSpec } from './synthesizer';

export interface IsaOptions {
  seed: SeedInput;
  architecture?: 'random' | 'stack' | 'register';
  opcodeShuffle?: boolean;
  synthesizedHandlers?: readonly SynthesizedHandlerSpec[];
}

export interface GeneratedIsa {
  architecture: 'stack' | 'register';
  /** Per-build randomized 32-bit bytecode container magic (never static MVM1). */
  containerMagic: number;
  opcodeMap: Record<IrOpcode, number>;
  /** Assigned unique byte opcodes for each program-specific synthesized handler. */
  synthesizedHandlers: SynthesizedHandlerSpec[];
  rollingKeyInit: number;
  rollingMultiplier: number;
  rollingIncrement: number;
  constMaskKey: number;
  /** Bijective affine domain parameters (odd A, inverse A_inv mod 2^32, offset B). */
  affineA: number;
  affineAInv: number;
  affineB: number;
  superinstructions: Record<string, string[]>;
}

/**
 * Compute modular multiplicative inverse of odd `a` modulo 2^32 using Newton-Raphson.
 */
export function modInverse32(a: number): number {
  let x = 1;
  for (let i = 0; i < 5; i++) {
    x = Math.imul(x, (2 - Math.imul(a, x)) | 0) >>> 0;
  }
  return x >>> 0;
}

/**
 * Deterministic position-dependent rolling opcode mask.
 * Safe across arbitrary backward jumps and loops because it depends strictly on `ip`.
 */
export function computeOpcodeMask(
  ip: number,
  rollingKeyInit: number,
  rollingMultiplier: number,
  rollingIncrement: number
): number {
  return (Math.imul((ip ^ rollingKeyInit) | 0, rollingMultiplier) + rollingIncrement) & 0xff;
}

/**
 * Generate a deterministic per-build Polymorphic Micro-VM ISA from `seed`.
 */
export function generateIsa(options: IsaOptions): GeneratedIsa {
  const rng = createPrng(options.seed).fork('vm-isa');
  const archChoice = options.architecture ?? 'random';
  const architecture: 'stack' | 'register' =
    archChoice === 'random' ? (rng.nextInt(2) === 0 ? 'stack' : 'register') : archChoice;

  const opcodeShuffle = options.opcodeShuffle ?? true;
  const opcodeMap = {} as Record<IrOpcode, number>;
  const rawSynth = options.synthesizedHandlers ?? [];
  const synthesizedHandlers: SynthesizedHandlerSpec[] = [];

  if (opcodeShuffle) {
    // Pick unique non-contiguous bytes in 0x00..0xFF for core opcodes + synthesized handlers
    const byteSpace = Array.from({ length: 256 }, (_, i) => i);
    const shuffled = rng.shuffle(byteSpace);
    let cursor = 0;
    for (let i = 0; i < ALL_IR_OPCODES.length; i++) {
      opcodeMap[ALL_IR_OPCODES[i]] = shuffled[cursor++];
    }
    for (const h of rawSynth) {
      synthesizedHandlers.push({ ...h, id: shuffled[cursor++] });
    }
  } else {
    let cursor = 0;
    for (let i = 0; i < ALL_IR_OPCODES.length; i++) {
      opcodeMap[ALL_IR_OPCODES[i]] = cursor++;
    }
    for (const h of rawSynth) {
      synthesizedHandlers.push({ ...h, id: cursor++ });
    }
  }

  const containerMagic = rng.nextUint32() || 0x3b7a91c5;
  const rollingKeyInit = rng.nextRange(0x100, 0xffff);
  // Odd multiplier ensures good bit mixing under Math.imul
  const rollingMultiplier = (rng.nextRange(0x1001, 0x7fff) | 1) >>> 0;
  const rollingIncrement = rng.nextRange(0x11, 0xff);
  const constMaskKey = rng.nextUint32();
  const affineA = (rng.nextUint32() | 1) >>> 0;
  const affineAInv = modInverse32(affineA);
  const affineB = rng.nextUint32();

  return {
    architecture,
    containerMagic,
    opcodeMap,
    synthesizedHandlers,
    rollingKeyInit,
    rollingMultiplier,
    rollingIncrement,
    constMaskKey,
    affineA,
    affineAInv,
    affineB,
    superinstructions: {
      SUPER_LOAD_LOCAL_CONST: ['LOAD_LOCAL', 'LOAD_CONST'],
      SUPER_LOAD_LOCAL2: ['LOAD_LOCAL', 'LOAD_LOCAL'],
    },
  };
}

export function isaToManifestEntry(isa: GeneratedIsa): IsaManifestEntry {
  return {
    architecture: isa.architecture,
    rollingKeyInit: isa.rollingKeyInit,
    rollingMultiplier: isa.rollingMultiplier,
    rollingIncrement: isa.rollingIncrement,
    opcodeMap: { ...isa.opcodeMap },
    superinstructions: { ...isa.superinstructions },
  };
}
