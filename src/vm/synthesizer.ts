import type { CompiledVmFunction, IrConstant, IrInstruction } from './ir';
import { createPrng, type SeedInput } from '../core/prng';

export type SynthesizedHandlerKind =
  | 'IMUL_ADD_U32'     // (Math.imul(top, c1) + c2) >>> 0
  | 'IMUL_U32'         // Math.imul(top, c1) >>> 0
  | 'XOR_U32'          // (top ^ c1) >>> 0
  | 'ROTL32_U32'       // ((top << s1) | (top >>> (32 - s1))) >>> 0
  | 'XOR_RSHIFT_U32';  // (top ^ (top >>> s1)) >>> 0

export interface SynthesizedHandlerSpec {
  /** Unique synthetic opcode ID in 0x00..0xFF assigned during ISA generation. */
  id: number;
  kind: SynthesizedHandlerKind;
  /** Absorbed primary constant (split via maskA ^ maskB at emit time). */
  c1: number;
  /** Optional absorbed secondary constant (for IMUL_ADD_U32). */
  c2?: number;
  /** Per-handler XOR split masks so constants never appear verbatim in emitted JS. */
  mask1: number;
  mask2: number;
}

export interface SynthesisResult {
  functions: CompiledVmFunction[];
  handlers: SynthesizedHandlerSpec[];
}

const JUMP_OPS = new Set(['JMP', 'JMP_IF_FALSE', 'JMP_IF_TRUE']);

function isUint32Const(c: IrConstant | undefined): c is number {
  return typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 0xffffffff;
}

function isZeroConst(c: IrConstant | undefined): boolean {
  return typeof c === 'number' && c === 0;
}

/**
 * Mine program-specific 2–6 instruction patterns with embedded numeric constants across
 * `functions`, replace them with bespoke synthesized superinstructions (`op: 'SYNTH'`, `a: handlerIdx`),
 * and garbage-collect absorbed constants from each function's constant pool so magic primes
 * (e.g., FNV-1a / MurmurHash3) disappear from the bytecode completely.
 */
export function synthesizeSuperinstructions(
  functions: readonly CompiledVmFunction[],
  seed: SeedInput
): SynthesisResult {
  const rng = createPrng(seed).fork('vm-synth');
  const handlers: SynthesizedHandlerSpec[] = [];
  const dedupeMap = new Map<string, number>();

  const registerHandler = (
    kind: SynthesizedHandlerKind,
    c1: number,
    c2?: number
  ): number => {
    const key = `${kind}:${c1}:${c2 ?? ''}`;
    const existing = dedupeMap.get(key);
    if (existing !== undefined) return existing;
    const idx = handlers.length;
    handlers.push({
      id: idx, // remapped to randomized byte opcode by ISA generator
      kind,
      c1: c1 >>> 0,
      c2: c2 !== undefined ? c2 >>> 0 : undefined,
      mask1: rng.nextUint32() || 0x5a3c96e1,
      mask2: rng.nextUint32() || 0x3c6ef372,
    });
    dedupeMap.set(key, idx);
    return idx;
  };

  const outFunctions: CompiledVmFunction[] = functions.map((fn) => {
    const ins = fn.instructions;
    const consts = fn.constants;

    const jumpTargets = new Set<number>();
    for (const inst of ins) {
      if (JUMP_OPS.has(inst.op) && inst.a !== undefined) {
        jumpTargets.add(inst.a);
      }
    }

    const canFuseRange = (start: number, len: number): boolean => {
      if (start + len > ins.length) return false;
      for (let k = start + 1; k < start + len; k++) {
        if (jumpTargets.has(k)) return false;
      }
      return true;
    };

    const rewritten: IrInstruction[] = [];
    const oldToNew = new Map<number, number>();

    let i = 0;
    while (i < ins.length) {
      oldToNew.set(i, rewritten.length);

      // Pattern 1 (6 ops): LOAD_CONST(c1) -> CALL_BUILTIN(MathImul=6, 2) -> LOAD_CONST(c2) -> ADD -> LOAD_CONST(0) -> USHR
      // Matches `(Math.imul(x, 5) + 0xe6546b64) >>> 0`
      if (
        canFuseRange(i, 6) &&
        ins[i].op === 'LOAD_CONST' &&
        ins[i + 1].op === 'CALL_BUILTIN' &&
        ins[i + 1].a === 6 &&
        ins[i + 1].b === 2 &&
        ins[i + 2].op === 'LOAD_CONST' &&
        ins[i + 3].op === 'ADD' &&
        ins[i + 4].op === 'LOAD_CONST' &&
        ins[i + 5].op === 'USHR'
      ) {
        const c1 = consts[ins[i].a!];
        const c2 = consts[ins[i + 2].a!];
        const c0 = consts[ins[i + 4].a!];
        if (isUint32Const(c1) && isUint32Const(c2) && isZeroConst(c0)) {
          const hIdx = registerHandler('IMUL_ADD_U32', c1, c2);
          rewritten.push({ op: 'SYNTH', a: hIdx });
          i += 6;
          continue;
        }
      }

      // Pattern 2 (9 ops): LOAD_LOCAL(x) -> LOAD_CONST(s1) -> SHL -> LOAD_LOCAL(x) -> LOAD_CONST(s2) -> USHR -> BIT_OR -> LOAD_CONST(0) -> USHR
      // Matches `((x << 15) | (x >>> 17)) >>> 0` when s1 + s2 === 32
      if (
        canFuseRange(i, 9) &&
        ins[i].op === 'LOAD_LOCAL' &&
        ins[i + 1].op === 'LOAD_CONST' &&
        ins[i + 2].op === 'SHL' &&
        ins[i + 3].op === 'LOAD_LOCAL' &&
        ins[i + 3].a === ins[i].a &&
        ins[i + 4].op === 'LOAD_CONST' &&
        ins[i + 5].op === 'USHR' &&
        ins[i + 6].op === 'BIT_OR' &&
        ins[i + 7].op === 'LOAD_CONST' &&
        ins[i + 8].op === 'USHR'
      ) {
        const s1 = consts[ins[i + 1].a!];
        const s2 = consts[ins[i + 4].a!];
        const c0 = consts[ins[i + 7].a!];
        if (
          typeof s1 === 'number' &&
          typeof s2 === 'number' &&
          s1 > 0 &&
          s1 < 32 &&
          s1 + s2 === 32 &&
          isZeroConst(c0)
        ) {
          const hIdx = registerHandler('ROTL32_U32', s1);
          rewritten.push({ op: 'LOAD_LOCAL', a: ins[i].a });
          rewritten.push({ op: 'SYNTH', a: hIdx });
          i += 9;
          continue;
        }
      }

      // Pattern 3 (7 ops): LOAD_LOCAL(x) -> LOAD_LOCAL(x) -> LOAD_CONST(s) -> USHR -> BIT_XOR -> LOAD_CONST(0) -> USHR
      // Matches `(x ^ (x >>> 16)) >>> 0`
      if (
        canFuseRange(i, 7) &&
        ins[i].op === 'LOAD_LOCAL' &&
        ins[i + 1].op === 'LOAD_LOCAL' &&
        ins[i + 1].a === ins[i].a &&
        ins[i + 2].op === 'LOAD_CONST' &&
        ins[i + 3].op === 'USHR' &&
        ins[i + 4].op === 'BIT_XOR' &&
        ins[i + 5].op === 'LOAD_CONST' &&
        ins[i + 6].op === 'USHR'
      ) {
        const s = consts[ins[i + 2].a!];
        const c0 = consts[ins[i + 5].a!];
        if (typeof s === 'number' && Number.isInteger(s) && s > 0 && s < 32 && isZeroConst(c0)) {
          const hIdx = registerHandler('XOR_RSHIFT_U32', s);
          rewritten.push({ op: 'LOAD_LOCAL', a: ins[i].a });
          rewritten.push({ op: 'SYNTH', a: hIdx });
          i += 7;
          continue;
        }
      }

      // Pattern 4 (4 ops): LOAD_CONST(c) -> CALL_BUILTIN(MathImul=6, 2) -> LOAD_CONST(0) -> USHR
      // Matches `Math.imul(x, 0xcc9e2d51) >>> 0`
      if (
        canFuseRange(i, 4) &&
        ins[i].op === 'LOAD_CONST' &&
        ins[i + 1].op === 'CALL_BUILTIN' &&
        ins[i + 1].a === 6 &&
        ins[i + 1].b === 2 &&
        ins[i + 2].op === 'LOAD_CONST' &&
        ins[i + 3].op === 'USHR'
      ) {
        const c1 = consts[ins[i].a!];
        const c0 = consts[ins[i + 2].a!];
        if (isUint32Const(c1) && c1 >= 0x100 && isZeroConst(c0)) {
          const hIdx = registerHandler('IMUL_U32', c1);
          rewritten.push({ op: 'SYNTH', a: hIdx });
          i += 4;
          continue;
        }
      }

      // Pattern 5 (4 ops): LOAD_CONST(c) -> BIT_XOR -> LOAD_CONST(0) -> USHR
      if (
        canFuseRange(i, 4) &&
        ins[i].op === 'LOAD_CONST' &&
        ins[i + 1].op === 'BIT_XOR' &&
        ins[i + 2].op === 'LOAD_CONST' &&
        ins[i + 3].op === 'USHR'
      ) {
        const c1 = consts[ins[i].a!];
        const c0 = consts[ins[i + 2].a!];
        if (isUint32Const(c1) && c1 >= 0x100 && isZeroConst(c0)) {
          const hIdx = registerHandler('XOR_U32', c1);
          rewritten.push({ op: 'SYNTH', a: hIdx });
          i += 4;
          continue;
        }
      }

      rewritten.push({ ...ins[i] });
      i += 1;
    }
    oldToNew.set(ins.length, rewritten.length);

    // Remap jump targets
    for (const inst of rewritten) {
      if (JUMP_OPS.has(inst.op) && inst.a !== undefined) {
        const mapped = oldToNew.get(inst.a);
        if (mapped === undefined) {
          throw new Error(`Invalid jump target ${inst.a} during superinstruction synthesis`);
        }
        inst.a = mapped;
      }
    }

    // Compact constant pool to drop absorbed magic constants completely
    const usedConstIndices = new Set<number>();
    for (const inst of rewritten) {
      if (inst.op === 'LOAD_CONST' && inst.a !== undefined) {
        usedConstIndices.add(inst.a);
      } else if (inst.op === 'SUPER_LOAD_LOCAL_CONST' && inst.b !== undefined) {
        usedConstIndices.add(inst.b);
      }
    }

    const newConsts: IrConstant[] = [];
    const constRemap = new Map<number, number>();
    for (let ci = 0; ci < consts.length; ci++) {
      if (usedConstIndices.has(ci)) {
        constRemap.set(ci, newConsts.length);
        newConsts.push(consts[ci]);
      }
    }

    for (const inst of rewritten) {
      if (inst.op === 'LOAD_CONST' && inst.a !== undefined) {
        inst.a = constRemap.get(inst.a)!;
      } else if (inst.op === 'SUPER_LOAD_LOCAL_CONST' && inst.b !== undefined) {
        inst.b = constRemap.get(inst.b)!;
      }
    }

    return {
      ...fn,
      constants: newConsts,
      instructions: rewritten,
    };
  });

  return { functions: outFunctions, handlers };
}
