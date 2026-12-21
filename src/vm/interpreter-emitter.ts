import { parse } from '@babel/parser';
import generateModule from '@babel/generator';
import type * as t from '@babel/types';
import type { DecoyDomain } from '../config';
import { createPrng, type SeedInput } from '../core/prng';
import { poisonAst } from '../transforms/semantic-poisoner';
import { getDictionary } from '../dictionaries';
import { BuiltinId, TypedArrayKind, type IrOpcode } from './ir';
import type { GeneratedIsa } from './isa-generator';
import type { SynthesizedHandlerSpec } from './synthesizer';

const generate = (generateModule as any).default ?? generateModule;

export interface EmitInterpreterOptions {
  isa: GeneratedIsa;
  seed: SeedInput;
  decoyDomain?: DecoyDomain;
  poisonInterpreter?: boolean;
  /** Internal symbol name for the bytecode hydration function (auto-decoyed if omitted). */
  hydrateFnName?: string;
  /** Internal symbol name for the synchronous VM dispatch function (auto-decoyed if omitted). */
  execFnName?: string;
  /** When true (default), strips all Mirage/VM branding from symbols and error strings. */
  stealth?: boolean;
}

export interface EmittedInterpreter {
  ast: t.File;
  code: string;
  hydrateFnName: string;
  execFnName: string;
  mapping: Record<string, string>;
}

interface SwitchCaseEntry {
  opcode: number;
  code: string;
}

function buildSynthesizedHandlerBody(
  handler: SynthesizedHandlerSpec,
  popStmt: (target: string) => string,
  pushExpr: (val: string) => string
): string {
  const c1Split = `((${handler.mask1} ^ ${((handler.c1 ^ handler.mask1) >>> 0)}) >>> 0)`;
  const c2Split =
    handler.c2 !== undefined
      ? `((${handler.mask2} ^ ${((handler.c2 ^ handler.mask2) >>> 0)}) >>> 0)`
      : '0';

  switch (handler.kind) {
    case 'IMUL_ADD_U32':
      return `case ${handler.id}: { let v; ${popStmt('v')} ${pushExpr(`(Math.imul(v, ${c1Split}) + ${c2Split}) >>> 0`)} break; }`;
    case 'IMUL_U32':
      return `case ${handler.id}: { let v; ${popStmt('v')} ${pushExpr(`Math.imul(v, ${c1Split}) >>> 0`)} break; }`;
    case 'XOR_U32':
      return `case ${handler.id}: { let v; ${popStmt('v')} ${pushExpr(`(v ^ ${c1Split}) >>> 0`)} break; }`;
    case 'ROTL32_U32': {
      const s = handler.c1 & 31;
      const inv = 32 - s;
      return `case ${handler.id}: { let v; ${popStmt('v')} ${pushExpr(`((v << ${s}) | (v >>> ${inv})) >>> 0`)} break; }`;
    }
    case 'XOR_RSHIFT_U32': {
      const s = handler.c1 & 31;
      return `case ${handler.id}: { let v; ${popStmt('v')} ${pushExpr(`(v ^ (v >>> ${s})) >>> 0`)} break; }`;
    }
  }
}

/**
 * Emit a self-contained v2 Polymorphic VM interpreter:
 * - Zero `DataView` (inline bitwise shifts + Float64Array view; immune to DataView dump hooks)
 * - Zeros decrypted bytecode buffer immediately after hydration (`bytes.fill(0)`)
 * - Position-masked opcodes AND position-masked 16-bit operands
 * - Bijective affine-decoded uint32 constant pool + program-specific synthesized superinstructions
 * - 2-level dispatch (4 buckets by `opcode & 3`) to break 1-line regex `switch` instrumentation
 * - Stealth naming & generic error strings (no `__mirage*`, no `MVM1`, no recognizable dead-code guards)
 */
export function emitVmInterpreter(options: EmitInterpreterOptions): EmittedInterpreter {
  const { isa, seed } = options;
  const rng = createPrng(seed).fork('vm-emitter');
  const stealth = options.stealth ?? true;
  const decoyDomain = options.decoyDomain ?? 'accounting';
  const dict = getDictionary(decoyDomain);
  const namePool = rng.shuffle(dict.variables);

  const hydrateFnName =
    options.hydrateFnName ??
    (stealth ? `_${namePool.pop() ?? 'hydrateState'}` : '__mirageHydrate');
  const execFnName =
    options.execFnName ??
    (stealth ? `_${namePool.pop() ?? 'evaluateState'}` : '__mirageExec');
  const programVarName = stealth ? `_${namePool.pop() ?? 'stateTable'}` : '__mirageProgram';

  const uninitMsg = stealth
    ? 'State not initialized'
    : 'MirageNotInitializedError: Call await initMirage(carrier) before invoking protected functions.';
  const uninitName = stealth ? 'Error' : 'MirageNotInitializedError';
  const corruptMsg = stealth ? 'Invalid state buffer' : 'Invalid Mirage bytecode container';
  const illegalMsg = stealth ? 'Invalid state transition' : 'Illegal VM opcode';

  const op = isa.opcodeMap;
  const isRegister = isa.architecture === 'register';

  const storageInit = isRegister
    ? `const regBank = new Array(8); const spill = []; let rp = 0;`
    : `const stack = [];`;

  const pushExpr = (val: string) =>
    isRegister
      ? `{ if (rp >= 8) spill.push(regBank[rp & 7]); regBank[rp & 7] = (${val}); rp++; }`
      : `stack.push(${val});`;

  const popStmt = (target: string) =>
    isRegister
      ? `{ rp--; ${target} = regBank[rp & 7]; if (rp >= 8) regBank[rp & 7] = spill.pop(); }`
      : `${target} = stack.pop();`;

  const peekExpr = () => (isRegister ? `regBank[(rp - 1) & 7]` : `stack[stack.length - 1]`);

  // Every byte (opcode AND operand) is unmasked using its exact `ip` position
  const readU8 = `((code[ip] ^ ((Math.imul((ip ^ ${isa.rollingKeyInit}) | 0, ${isa.rollingMultiplier}) + ${isa.rollingIncrement}) & 0xff)) & 0xff)`;
  const nextByte = `(() => { const _b = ${readU8}; ip++; return _b; })()`;
  const readU16 = `((${nextByte} << 8) | ${nextByte})`;

  const binCase = (codeName: IrOpcode, expr: string): SwitchCaseEntry => ({
    opcode: op[codeName],
    code: `case ${op[codeName]}: { let rhs, lhs; ${popStmt('rhs')} ${popStmt('lhs')} ${pushExpr(expr)} break; }`,
  });

  const unCase = (codeName: IrOpcode, expr: string): SwitchCaseEntry => ({
    opcode: op[codeName],
    code: `case ${op[codeName]}: { let operand; ${popStmt('operand')} ${pushExpr(expr)} break; }`,
  });

  const allCases: SwitchCaseEntry[] = [
    {
      opcode: op.LOAD_CONST,
      code: `case ${op.LOAD_CONST}: { const ci = ${readU16}; ${pushExpr('consts[ci]')} break; }`,
    },
    {
      opcode: op.LOAD_LOCAL,
      code: `case ${op.LOAD_LOCAL}: { const li = ${readU16}; ${pushExpr('locals[li]')} break; }`,
    },
    {
      opcode: op.STORE_LOCAL,
      code: `case ${op.STORE_LOCAL}: { const li = ${readU16}; let v; ${popStmt('v')} locals[li] = v; break; }`,
    },
    {
      opcode: op.POP,
      code: `case ${op.POP}: { let _d; ${popStmt('_d')} break; }`,
    },
    {
      opcode: op.DUP,
      code: `case ${op.DUP}: { const top = ${peekExpr()}; ${pushExpr('top')} break; }`,
    },
    {
      opcode: op.SUPER_LOAD_LOCAL_CONST,
      code: `case ${op.SUPER_LOAD_LOCAL_CONST}: { const li = ${readU16}; const ci = ${readU16}; ${pushExpr('locals[li]')} ${pushExpr('consts[ci]')} break; }`,
    },
    {
      opcode: op.SUPER_LOAD_LOCAL2,
      code: `case ${op.SUPER_LOAD_LOCAL2}: { const l1 = ${readU16}; const l2 = ${readU16}; ${pushExpr('locals[l1]')} ${pushExpr('locals[l2]')} break; }`,
    },
    binCase('ADD', 'lhs + rhs'),
    binCase('SUB', 'lhs - rhs'),
    binCase('MUL', 'lhs * rhs'),
    binCase('DIV', 'lhs / rhs'),
    binCase('MOD', 'lhs % rhs'),
    binCase('LT', 'lhs < rhs'),
    binCase('LTE', 'lhs <= rhs'),
    binCase('GT', 'lhs > rhs'),
    binCase('GTE', 'lhs >= rhs'),
    binCase('EQ', 'lhs == rhs'),
    binCase('NEQ', 'lhs != rhs'),
    binCase('STRICT_EQ', 'lhs === rhs'),
    binCase('STRICT_NEQ', 'lhs !== rhs'),
    binCase('BIT_AND', 'lhs & rhs'),
    binCase('BIT_OR', 'lhs | rhs'),
    binCase('BIT_XOR', 'lhs ^ rhs'),
    binCase('SHL', 'lhs << rhs'),
    binCase('SHR', 'lhs >> rhs'),
    binCase('USHR', 'lhs >>> rhs'),
    unCase('NEG', '-operand'),
    unCase('POS', '+operand'),
    unCase('NOT', '!operand'),
    unCase('BIT_NOT', '~operand'),
    unCase('TYPEOF', 'typeof operand'),
    {
      opcode: op.GET_INDEX,
      code: `case ${op.GET_INDEX}: { let idx, obj; ${popStmt('idx')} ${popStmt('obj')} ${pushExpr('obj[idx]')} break; }`,
    },
    {
      opcode: op.SET_INDEX,
      code: `case ${op.SET_INDEX}: { let val, idx, obj; ${popStmt('val')} ${popStmt('idx')} ${popStmt('obj')} obj[idx] = val; ${pushExpr('val')} break; }`,
    },
    {
      opcode: op.GET_LENGTH,
      code: `case ${op.GET_LENGTH}: { let obj; ${popStmt('obj')} ${pushExpr('obj.length')} break; }`,
    },
    {
      opcode: op.NEW_ARRAY,
      code: `case ${op.NEW_ARRAY}: { const count = ${readU16}; const arr = new Array(count); for (let k = count - 1; k >= 0; k--) { let el; ${popStmt('el')} arr[k] = el; } ${pushExpr('arr')} break; }`,
    },
    {
      opcode: op.NEW_TYPED_ARRAY,
      code: `case ${op.NEW_TYPED_ARRAY}: { const kind = ${readU16}; let arg; ${popStmt('arg')} let ta; if (kind === ${TypedArrayKind.Int32Array}) ta = new Int32Array(arg); else if (kind === ${TypedArrayKind.Uint8Array}) ta = new Uint8Array(arg); else if (kind === ${TypedArrayKind.Uint32Array}) ta = new Uint32Array(arg); else if (kind === ${TypedArrayKind.Float32Array}) ta = new Float32Array(arg); else ta = new Float64Array(arg); ${pushExpr('ta')} break; }`,
    },
    {
      opcode: op.CALL_BUILTIN,
      code: `case ${op.CALL_BUILTIN}: { const bid = ${readU16}; const argc = ${readU16}; const callArgs = new Array(argc); for (let k = argc - 1; k >= 0; k--) { let a; ${popStmt('a')} callArgs[k] = a; } let res; if (bid === ${BuiltinId.MathMin}) res = Math.min(...callArgs); else if (bid === ${BuiltinId.MathMax}) res = Math.max(...callArgs); else if (bid === ${BuiltinId.MathFloor}) res = Math.floor(callArgs[0]); else if (bid === ${BuiltinId.MathCeil}) res = Math.ceil(callArgs[0]); else if (bid === ${BuiltinId.MathAbs}) res = Math.abs(callArgs[0]); else if (bid === ${BuiltinId.MathSqrt}) res = Math.sqrt(callArgs[0]); else if (bid === ${BuiltinId.MathImul}) res = Math.imul(callArgs[0], callArgs[1]); else if (bid === ${BuiltinId.MathClz32}) res = Math.clz32(callArgs[0]); else if (bid === ${BuiltinId.MathSin}) res = Math.sin(callArgs[0]); else if (bid === ${BuiltinId.MathCos}) res = Math.cos(callArgs[0]); else if (bid === ${BuiltinId.MathAcos}) res = Math.acos(callArgs[0]); else if (bid === ${BuiltinId.MathRound}) res = Math.round(callArgs[0]); else if (bid === ${BuiltinId.MathPow}) res = Math.pow(callArgs[0], callArgs[1]); else res = Math.trunc(callArgs[0]); ${pushExpr('res')} break; }`,
    },
    {
      opcode: op.JMP,
      code: `case ${op.JMP}: { ip = ${readU16}; break; }`,
    },
    {
      opcode: op.JMP_IF_FALSE,
      code: `case ${op.JMP_IF_FALSE}: { const target = ${readU16}; let cond; ${popStmt('cond')} if (!cond) ip = target; break; }`,
    },
    {
      opcode: op.JMP_IF_TRUE,
      code: `case ${op.JMP_IF_TRUE}: { const target = ${readU16}; let cond; ${popStmt('cond')} if (cond) ip = target; break; }`,
    },
    {
      opcode: op.RET,
      code: `case ${op.RET}: { let retVal; ${popStmt('retVal')} return retVal; }`,
    },
  ];

  // Add program-specific synthesized superinstruction handlers
  for (const h of isa.synthesizedHandlers) {
    allCases.push({
      opcode: h.id,
      code: buildSynthesizedHandlerBody(h, popStmt, pushExpr),
    });
  }

  // Partition handlers into 4 dispatch buckets by (opcode & 3) for 2-level dispatch
  const buckets: SwitchCaseEntry[][] = [[], [], [], []];
  for (const entry of rng.shuffle(allCases)) {
    buckets[entry.opcode & 3].push(entry);
  }

  const dispatchBlocks = buckets
    .map(
      (bCases, bIdx) =>
        `${bIdx === 0 ? 'if' : 'else if'} ((opcode & 3) === ${bIdx}) { switch (opcode) { ${bCases.map((c) => c.code).join('\n')} default: throw new Error(${JSON.stringify(illegalMsg)}); } }`
    )
    .join('\n');

  // Split container magic so even the 32-bit magic doesn't appear as one literal
  const magicMask = rng.nextUint32() || 0x1a2b3c4d;
  const magicXor = (isa.containerMagic ^ magicMask) >>> 0;

  const rawSource = `
let ${programVarName} = null;

function ${hydrateFnName}(bytes) {
  let pos = 0;
  const magic = (((bytes[pos++] << 24) | (bytes[pos++] << 16) | (bytes[pos++] << 8) | bytes[pos++]) >>> 0);
  if (magic !== ((${magicMask} ^ ${magicXor}) >>> 0)) {
    throw new Error(${JSON.stringify(corruptMsg)});
  }
  const arch = bytes[pos++];
  void arch;
  const fnCount = (bytes[pos++] << 8) | bytes[pos++];
  const funcs = new Array(fnCount);
  const f64Buf = new ArrayBuffer(8);
  const f64Bytes = new Uint8Array(f64Buf);
  const f64Arr = new Float64Array(f64Buf);

  for (let f = 0; f < fnCount; f++) {
    const paramCount = (bytes[pos++] << 8) | bytes[pos++];
    const localCount = (bytes[pos++] << 8) | bytes[pos++];
    const constCount = (bytes[pos++] << 8) | bytes[pos++];
    const consts = new Array(constCount);
    for (let c = 0; c < constCount; c++) {
      const tag = bytes[pos++];
      if (tag === 0) {
        consts[c] = undefined;
      } else if (tag === 1) {
        consts[c] = null;
      } else if (tag === 2) {
        consts[c] = bytes[pos++] === 1;
      } else if (tag === 5) {
        let raw = 0;
        for (let b = 0; b < 4; b++) {
          const m = (Math.imul((${isa.constMaskKey} + c * 31 + b * 17) | 0, 0x45d9f3b) >>> 16) & 0xff;
          raw = ((raw << 8) | (bytes[pos++] ^ m)) >>> 0;
        }
        consts[c] = Math.imul((raw - ${isa.affineB}) | 0, ${isa.affineAInv}) >>> 0;
      } else if (tag === 3) {
        for (let b = 0; b < 8; b++) {
          const m = (Math.imul((${isa.constMaskKey} + c * 31 + b * 17) | 0, 0x45d9f3b) >>> 16) & 0xff;
          f64Bytes[b] = bytes[pos++] ^ m;
        }
        consts[c] = f64Arr[0];
      } else if (tag === 4) {
        const sLen = (bytes[pos++] << 8) | bytes[pos++];
        let str = "";
        for (let ch = 0; ch < sLen; ch++) {
          const m = (${isa.constMaskKey} + c * 17 + ch * 31) & 0xffff;
          const unit = (bytes[pos++] << 8) | bytes[pos++];
          str += String.fromCharCode(unit ^ m);
        }
        consts[c] = str;
      }
    }
    const codeLen = (((bytes[pos++] << 24) | (bytes[pos++] << 16) | (bytes[pos++] << 8) | bytes[pos++]) >>> 0);
    const code = bytes.slice(pos, pos + codeLen);
    pos += codeLen;
    funcs[f] = { paramCount, localCount, consts, code };
  }
  bytes.fill(0);
  ${programVarName} = funcs;
}

function ${execFnName}(fnId, args) {
  if (${programVarName} === null) {
    const err = new Error(${JSON.stringify(uninitMsg)});
    err.name = ${JSON.stringify(uninitName)};
    throw err;
  }
  const fn = ${programVarName}[fnId];
  const consts = fn.consts;
  const code = fn.code;
  const locals = new Array(fn.localCount);
  for (let i = 0; i < fn.paramCount; i++) {
    locals[i] = args[i];
  }
  ${storageInit}
  let ip = 0;
  while (ip < code.length) {
    const mask = (Math.imul((ip ^ ${isa.rollingKeyInit}) | 0, ${isa.rollingMultiplier}) + ${isa.rollingIncrement}) & 0xff;
    const opcode = (code[ip++] ^ mask) & 0xff;
    ${dispatchBlocks}
  }
  return undefined;
}
`;

  const ast = parse(rawSource, { sourceType: 'module' });
  let mapping: Record<string, string> = {};

  if (options.poisonInterpreter !== false) {
    const res = poisonAst(ast, {
      decoyDomain,
      seed: `${seed}::vm-poison`,
      forceAllFunctions: true,
      renameExports: false,
      // Do NOT inject recognizable Math.imul(x, x + 1) & 1 dead guards into the VM interpreter
      injectDecoys: false,
      injectDecoyComments: true,
      preserveGlobals: [hydrateFnName, execFnName, programVarName],
    });
    mapping = res.mapping;
  }

  const output = generate(ast, { comments: true, concise: false });
  return {
    ast,
    code: output.code,
    hydrateFnName,
    execFnName,
    mapping,
  };
}
