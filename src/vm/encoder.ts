import {
  computeOpcodeMask,
  type GeneratedIsa,
} from './isa-generator';
import type { CompiledVmFunction, IrConstant, IrInstruction, IrOpcode } from './ir';

export const VM_BYTECODE_MAGIC = 0x4d564d31; // Legacy constant retained for backward export compatibility

const ONE_OPERAND_OPS = new Set<IrOpcode>([
  'LOAD_CONST',
  'LOAD_LOCAL',
  'STORE_LOCAL',
  'NEW_ARRAY',
  'NEW_TYPED_ARRAY',
  'JMP',
  'JMP_IF_FALSE',
  'JMP_IF_TRUE',
]);

const TWO_OPERAND_OPS = new Set<IrOpcode>([
  'CALL_BUILTIN',
  'SUPER_LOAD_LOCAL_CONST',
  'SUPER_LOAD_LOCAL2',
]);

const JUMP_OPS = new Set<IrOpcode>(['JMP', 'JMP_IF_FALSE', 'JMP_IF_TRUE']);

/**
 * Fuse common 2-instruction sequences into build-specific superinstructions while
 * strictly preserving all jump targets.
 */
export function fuseSuperinstructions(instructions: readonly IrInstruction[]): IrInstruction[] {
  const jumpTargets = new Set<number>();
  for (const ins of instructions) {
    if (JUMP_OPS.has(ins.op) && ins.a !== undefined) {
      jumpTargets.add(ins.a);
    }
  }

  const fused: IrInstruction[] = [];
  const oldToNew = new Map<number, number>();

  let i = 0;
  while (i < instructions.length) {
    oldToNew.set(i, fused.length);
    const cur = instructions[i];
    const next = i + 1 < instructions.length ? instructions[i + 1] : undefined;

    // Never fuse if `i + 1` is a jump target
    if (next && !jumpTargets.has(i + 1)) {
      if (cur.op === 'LOAD_LOCAL' && next.op === 'LOAD_CONST') {
        fused.push({ op: 'SUPER_LOAD_LOCAL_CONST', a: cur.a!, b: next.a! });
        i += 2;
        continue;
      }
      if (cur.op === 'LOAD_LOCAL' && next.op === 'LOAD_LOCAL') {
        fused.push({ op: 'SUPER_LOAD_LOCAL2', a: cur.a!, b: next.a! });
        i += 2;
        continue;
      }
    }

    fused.push({ ...cur });
    i += 1;
  }
  oldToNew.set(instructions.length, fused.length);

  for (const ins of fused) {
    if (JUMP_OPS.has(ins.op) && ins.a !== undefined) {
      const mapped = oldToNew.get(ins.a);
      if (mapped === undefined) {
        throw new Error(`Invalid jump target ${ins.a} during superinstruction fusion`);
      }
      ins.a = mapped;
    }
  }

  return fused;
}

function instructionByteSize(op: IrOpcode): number {
  if (op === 'SYNTH') return 1; // Bespoke 1-byte opcode with absorbed constants
  if (TWO_OPERAND_OPS.has(op)) return 5; // 1B opcode + 2B masked a + 2B masked b
  if (ONE_OPERAND_OPS.has(op)) return 3; // 1B opcode + 2B masked a
  return 1; // 1B opcode
}

function encodeConstantPool(constants: readonly IrConstant[], isa: GeneratedIsa): Uint8Array {
  const chunks: Uint8Array[] = [];
  const header = new Uint8Array([
    (constants.length >>> 8) & 0xff,
    constants.length & 0xff,
  ]);
  chunks.push(header);

  const f64Buf = new ArrayBuffer(8);
  const f64View = new DataView(f64Buf);
  const f64Bytes = new Uint8Array(f64Buf);

  for (let idx = 0; idx < constants.length; idx++) {
    const val = constants[idx];
    if (val === undefined) {
      chunks.push(new Uint8Array([0]));
    } else if (val === null) {
      chunks.push(new Uint8Array([1]));
    } else if (typeof val === 'boolean') {
      chunks.push(new Uint8Array([2, val ? 1 : 0]));
    } else if (
      typeof val === 'number' &&
      Number.isInteger(val) &&
      val >= 0 &&
      val <= 0xffffffff &&
      !Object.is(val, -0)
    ) {
      // Tag 5: Bijective affine-encoded uint32 E(c) = (imul(c, A) + B) >>> 0
      const aff = (Math.imul(val >>> 0, isa.affineA) + isa.affineB) >>> 0;
      const entry = new Uint8Array(5);
      entry[0] = 5;
      const bytes = [
        (aff >>> 24) & 0xff,
        (aff >>> 16) & 0xff,
        (aff >>> 8) & 0xff,
        aff & 0xff,
      ];
      for (let b = 0; b < 4; b++) {
        const mask =
          (Math.imul((isa.constMaskKey + idx * 31 + b * 17) | 0, 0x45d9f3b) >>> 16) & 0xff;
        entry[1 + b] = bytes[b] ^ mask;
      }
      chunks.push(entry);
    } else if (typeof val === 'number') {
      // Tag 3: Little-endian IEEE-754 float64 XOR-masked (avoids DataView in decoder)
      f64View.setFloat64(0, val, true);
      const entry = new Uint8Array(9);
      entry[0] = 3;
      for (let b = 0; b < 8; b++) {
        const mask =
          (Math.imul((isa.constMaskKey + idx * 31 + b * 17) | 0, 0x45d9f3b) >>> 16) & 0xff;
        entry[1 + b] = f64Bytes[b] ^ mask;
      }
      chunks.push(entry);
    } else if (typeof val === 'string') {
      const entry = new Uint8Array(3 + val.length * 2);
      entry[0] = 4;
      entry[1] = (val.length >>> 8) & 0xff;
      entry[2] = val.length & 0xff;
      for (let c = 0; c < val.length; c++) {
        const mask = (isa.constMaskKey + idx * 17 + c * 31) & 0xffff;
        const enc = val.charCodeAt(c) ^ mask;
        entry[3 + c * 2] = (enc >>> 8) & 0xff;
        entry[4 + c * 2] = enc & 0xff;
      }
      chunks.push(entry);
    } else {
      throw new Error(`Unsupported IR constant type: ${typeof val}`);
    }
  }

  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function encodeFunctionInstructions(
  rawInstructions: readonly IrInstruction[],
  isa: GeneratedIsa
): Uint8Array {
  const fused = fuseSuperinstructions(rawInstructions);

  // Pass 1: compute byte offset of each instruction
  const offsets: number[] = new Array(fused.length + 1);
  let totalBytes = 0;
  for (let i = 0; i < fused.length; i++) {
    offsets[i] = totalBytes;
    totalBytes += instructionByteSize(fused[i].op);
  }
  offsets[fused.length] = totalBytes;

  // Pass 2: emit position-masked opcodes AND position-masked operand bytes
  const code = new Uint8Array(totalBytes);
  let ip = 0;

  const writeMaskedByte = (raw: number) => {
    const mask = computeOpcodeMask(
      ip,
      isa.rollingKeyInit,
      isa.rollingMultiplier,
      isa.rollingIncrement
    );
    code[ip] = (raw ^ mask) & 0xff;
    ip += 1;
  };

  const writeMaskedU16 = (val: number) => {
    writeMaskedByte((val >>> 8) & 0xff);
    writeMaskedByte(val & 0xff);
  };

  for (let i = 0; i < fused.length; i++) {
    const ins = fused[i];
    if (ins.op === 'SYNTH') {
      const handler = isa.synthesizedHandlers[ins.a!];
      if (!handler) {
        throw new Error(`Missing synthesized handler index ${ins.a}`);
      }
      writeMaskedByte(handler.id);
      continue;
    }

    writeMaskedByte(isa.opcodeMap[ins.op]);

    if (JUMP_OPS.has(ins.op)) {
      writeMaskedU16(offsets[ins.a!]);
    } else if (ONE_OPERAND_OPS.has(ins.op)) {
      writeMaskedU16(ins.a! & 0xffff);
    } else if (TWO_OPERAND_OPS.has(ins.op)) {
      writeMaskedU16(ins.a! & 0xffff);
      writeMaskedU16(ins.b! & 0xffff);
    }
  }

  return code;
}

/**
 * Serialize one or more compiled VM functions into a per-build polymorphic bytecode container
 * using `isa.containerMagic`, affine-encoded constants, and full opcode+operand byte masking.
 */
export function encodeVmProgram(
  functions: readonly CompiledVmFunction[],
  isa: GeneratedIsa
): Uint8Array {
  const parts: Uint8Array[] = [];

  const m = isa.containerMagic >>> 0;
  const header = new Uint8Array([
    (m >>> 24) & 0xff,
    (m >>> 16) & 0xff,
    (m >>> 8) & 0xff,
    m & 0xff,
    isa.architecture === 'register' ? 1 : 0,
    (functions.length >>> 8) & 0xff,
    functions.length & 0xff,
  ]);
  parts.push(header);

  for (const fn of functions) {
    parts.push(
      new Uint8Array([
        (fn.paramCount >>> 8) & 0xff,
        fn.paramCount & 0xff,
        (fn.localCount >>> 8) & 0xff,
        fn.localCount & 0xff,
      ])
    );

    parts.push(encodeConstantPool(fn.constants, isa));

    const code = encodeFunctionInstructions(fn.instructions, isa);
    const len = code.length >>> 0;
    parts.push(
      new Uint8Array([
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      ])
    );
    parts.push(code);
  }

  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
