/**
 * Normalized Intermediate Representation (IR) for the @mirage/protect Polymorphic Micro-VM.
 * Supports both Stack-based and Register-based (R0-R7 mixed-type) lowering.
 */

export type IrOpcode =
  | 'LOAD_CONST'
  | 'LOAD_LOCAL'
  | 'STORE_LOCAL'
  | 'POP'
  | 'DUP'
  | 'ADD'
  | 'SUB'
  | 'MUL'
  | 'DIV'
  | 'MOD'
  | 'LT'
  | 'LTE'
  | 'GT'
  | 'GTE'
  | 'EQ'
  | 'NEQ'
  | 'STRICT_EQ'
  | 'STRICT_NEQ'
  | 'BIT_AND'
  | 'BIT_OR'
  | 'BIT_XOR'
  | 'SHL'
  | 'SHR'
  | 'USHR'
  | 'NEG'
  | 'POS'
  | 'NOT'
  | 'BIT_NOT'
  | 'TYPEOF'
  | 'GET_INDEX'
  | 'SET_INDEX'
  | 'GET_LENGTH'
  | 'NEW_ARRAY'
  | 'NEW_TYPED_ARRAY'
  | 'CALL_BUILTIN'
  | 'JMP'
  | 'JMP_IF_FALSE'
  | 'JMP_IF_TRUE'
  | 'RET'
  // Fused superinstructions (generated during ISA encoding)
  | 'SUPER_LOAD_LOCAL_CONST'
  | 'SUPER_LOAD_LOCAL2'
  // Program-specific synthesized superinstruction (`a` = handler index)
  | 'SYNTH';

export const ALL_IR_OPCODES: readonly IrOpcode[] = [
  'LOAD_CONST',
  'LOAD_LOCAL',
  'STORE_LOCAL',
  'POP',
  'DUP',
  'ADD',
  'SUB',
  'MUL',
  'DIV',
  'MOD',
  'LT',
  'LTE',
  'GT',
  'GTE',
  'EQ',
  'NEQ',
  'STRICT_EQ',
  'STRICT_NEQ',
  'BIT_AND',
  'BIT_OR',
  'BIT_XOR',
  'SHL',
  'SHR',
  'USHR',
  'NEG',
  'POS',
  'NOT',
  'BIT_NOT',
  'TYPEOF',
  'GET_INDEX',
  'SET_INDEX',
  'GET_LENGTH',
  'NEW_ARRAY',
  'NEW_TYPED_ARRAY',
  'CALL_BUILTIN',
  'JMP',
  'JMP_IF_FALSE',
  'JMP_IF_TRUE',
  'RET',
  'SUPER_LOAD_LOCAL_CONST',
  'SUPER_LOAD_LOCAL2',
  'SYNTH',
];

export enum BuiltinId {
  MathMin = 0,
  MathMax = 1,
  MathFloor = 2,
  MathCeil = 3,
  MathAbs = 4,
  MathSqrt = 5,
  MathImul = 6,
  MathTrunc = 7,
  MathClz32 = 8,
  MathSin = 9,
  MathCos = 10,
  MathAcos = 11,
  MathRound = 12,
  MathPow = 13,
}

export enum TypedArrayKind {
  Int32Array = 0,
  Uint8Array = 1,
  Uint32Array = 2,
  Float32Array = 3,
  Float64Array = 4,
}

export type IrConstant = number | boolean | string | null | undefined;

export interface IrInstruction {
  op: IrOpcode;
  /** Primary immediate operand (const index, local slot, jump target instruction index, builtin id, array len, etc.) */
  a?: number;
  /** Secondary immediate operand (arg count for CALL_BUILTIN, second slot/const for superinstructions) */
  b?: number;
}

export interface CompiledVmFunction {
  name: string;
  paramCount: number;
  localCount: number;
  constants: IrConstant[];
  instructions: IrInstruction[];
}
