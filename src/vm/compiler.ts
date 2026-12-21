import * as t from '@babel/types';
import {
  BuiltinId,
  TypedArrayKind,
  type CompiledVmFunction,
  type IrConstant,
  type IrInstruction,
  type IrOpcode,
} from './ir';

export class VmUnsupportedNodeError extends Error {
  readonly nodeType: string;
  readonly functionName: string;
  readonly line?: number;
  readonly column?: number;

  constructor(functionName: string, nodeType: string, detail?: string, loc?: t.SourceLocation | null) {
    const pos = loc ? ` at ${loc.start.line}:${loc.start.column}` : '';
    const extra = detail ? ` (${detail})` : '';
    super(
      `Micro-VM compilation failed in "${functionName}": unsupported AST construct "${nodeType}"${extra}${pos}`
    );
    this.name = 'VmUnsupportedNodeError';
    this.functionName = functionName;
    this.nodeType = nodeType;
    this.line = loc?.start.line;
    this.column = loc?.start.column;
  }
}

const BINARY_OP_MAP: Record<string, IrOpcode> = {
  '+': 'ADD',
  '-': 'SUB',
  '*': 'MUL',
  '/': 'DIV',
  '%': 'MOD',
  '<': 'LT',
  '<=': 'LTE',
  '>': 'GT',
  '>=': 'GTE',
  '==': 'EQ',
  '!=': 'NEQ',
  '===': 'STRICT_EQ',
  '!==': 'STRICT_NEQ',
  '&': 'BIT_AND',
  '|': 'BIT_OR',
  '^': 'BIT_XOR',
  '<<': 'SHL',
  '>>': 'SHR',
  '>>>': 'USHR',
};

const COMPOUND_ASSIGN_MAP: Record<string, IrOpcode> = {
  '+=': 'ADD',
  '-=': 'SUB',
  '*=': 'MUL',
  '/=': 'DIV',
  '%=': 'MOD',
  '&=': 'BIT_AND',
  '|=': 'BIT_OR',
  '^=': 'BIT_XOR',
  '<<=': 'SHL',
  '>>=': 'SHR',
  '>>>=': 'USHR',
};

const MATH_BUILTIN_MAP: Record<string, BuiltinId> = {
  min: BuiltinId.MathMin,
  max: BuiltinId.MathMax,
  floor: BuiltinId.MathFloor,
  ceil: BuiltinId.MathCeil,
  abs: BuiltinId.MathAbs,
  sqrt: BuiltinId.MathSqrt,
  imul: BuiltinId.MathImul,
  trunc: BuiltinId.MathTrunc,
  clz32: BuiltinId.MathClz32,
  sin: BuiltinId.MathSin,
  cos: BuiltinId.MathCos,
  acos: BuiltinId.MathAcos,
  round: BuiltinId.MathRound,
  pow: BuiltinId.MathPow,
};

const TYPED_ARRAY_MAP: Record<string, TypedArrayKind> = {
  Int32Array: TypedArrayKind.Int32Array,
  Uint8Array: TypedArrayKind.Uint8Array,
  Uint32Array: TypedArrayKind.Uint32Array,
  Float32Array: TypedArrayKind.Float32Array,
  Float64Array: TypedArrayKind.Float64Array,
};

interface LoopContext {
  breakJumps: number[];
  continueJumps: number[];
}

/**
 * Compile a Babel `FunctionDeclaration` or `FunctionExpression` into normalized Micro-VM IR.
 * Throws `VmUnsupportedNodeError` on any unsupported AST node (fail-closed).
 */
export function compileFunctionToIr(fnNode: t.FunctionDeclaration | t.FunctionExpression): CompiledVmFunction {
  const fnName = fnNode.id?.name ?? '<anonymous>';
  if (fnNode.async) {
    throw new VmUnsupportedNodeError(fnName, fnNode.type, 'async functions not supported', fnNode.loc);
  }
  if (fnNode.generator) {
    throw new VmUnsupportedNodeError(fnName, fnNode.type, 'generator functions not supported', fnNode.loc);
  }

  const instructions: IrInstruction[] = [];
  const constants: IrConstant[] = [];
  const scopes: Map<string, number>[] = [new Map()];
  const loopStack: LoopContext[] = [];
  let nextSlot = 0;

  const fail = (node: t.Node, detail?: string): never => {
    throw new VmUnsupportedNodeError(fnName, node.type, detail, node.loc);
  };

  const emit = (op: IrOpcode, a?: number, b?: number): number => {
    const idx = instructions.length;
    instructions.push(b !== undefined ? { op, a, b } : a !== undefined ? { op, a } : { op });
    return idx;
  };

  const internConst = (val: IrConstant): number => {
    for (let i = 0; i < constants.length; i++) {
      if (Object.is(constants[i], val)) return i;
    }
    const idx = constants.length;
    constants.push(val);
    return idx;
  };

  const declareLocal = (name: string): number => {
    const slot = nextSlot++;
    scopes[scopes.length - 1].set(name, slot);
    return slot;
  };

  const resolveLocal = (name: string): number | null => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const slot = scopes[i].get(name);
      if (slot !== undefined) return slot;
    }
    return null;
  };

  const pushScope = () => scopes.push(new Map());
  const popScope = () => scopes.pop();

  // Bind parameters to slots 0..paramCount-1
  for (const param of fnNode.params) {
    if (t.isIdentifier(param)) {
      declareLocal(param.name);
    } else {
      fail(param, 'only simple identifier parameters are supported');
    }
  }
  const paramCount = fnNode.params.length;

  const unwrapTs = (expr: t.Expression): t.Expression => {
    let cur: t.Expression = expr;
    while (
      t.isTSAsExpression(cur) ||
      t.isTSSatisfiesExpression(cur) ||
      t.isTSNonNullExpression(cur) ||
      t.isTSTypeAssertion(cur) ||
      t.isParenthesizedExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };

  const compileExpr = (rawExpr: t.Expression): void => {
    const expr = unwrapTs(rawExpr);

    if (t.isNumericLiteral(expr)) {
      emit('LOAD_CONST', internConst(expr.value));
      return;
    }
    if (t.isBooleanLiteral(expr)) {
      emit('LOAD_CONST', internConst(expr.value));
      return;
    }
    if (t.isStringLiteral(expr)) {
      emit('LOAD_CONST', internConst(expr.value));
      return;
    }
    if (t.isNullLiteral(expr)) {
      emit('LOAD_CONST', internConst(null));
      return;
    }
    if (t.isIdentifier(expr)) {
      if (expr.name === 'undefined') {
        emit('LOAD_CONST', internConst(undefined));
        return;
      }
      if (expr.name === 'NaN') {
        emit('LOAD_CONST', internConst(Number.NaN));
        return;
      }
      if (expr.name === 'Infinity') {
        emit('LOAD_CONST', internConst(Number.POSITIVE_INFINITY));
        return;
      }
      const slot = resolveLocal(expr.name);
      if (slot === null) {
        return fail(expr, `unresolved identifier "${expr.name}"`);
      }
      emit('LOAD_LOCAL', slot);
      return;
    }

    if (t.isArrayExpression(expr)) {
      for (const el of expr.elements) {
        if (!el || t.isSpreadElement(el)) {
          return fail(expr, 'sparse or spread arrays not supported');
        }
        compileExpr(el);
      }
      emit('NEW_ARRAY', expr.elements.length);
      return;
    }

    if (t.isNewExpression(expr)) {
      if (!t.isIdentifier(expr.callee)) {
        return fail(expr, 'only TypedArray constructors are supported');
      }
      const kind = TYPED_ARRAY_MAP[expr.callee.name];
      if (kind === undefined) {
        return fail(expr, `unsupported constructor "${expr.callee.name}"`);
      }
      if (expr.arguments.length !== 1 || t.isSpreadElement(expr.arguments[0])) {
        return fail(expr, 'TypedArray constructor expects exactly 1 argument');
      }
      compileExpr(expr.arguments[0] as t.Expression);
      emit('NEW_TYPED_ARRAY', kind);
      return;
    }

    if (t.isUnaryExpression(expr)) {
      if (expr.operator === 'void') {
        compileExpr(expr.argument);
        emit('POP');
        emit('LOAD_CONST', internConst(undefined));
        return;
      }
      compileExpr(expr.argument);
      switch (expr.operator) {
        case '-':
          emit('NEG');
          return;
        case '+':
          emit('POS');
          return;
        case '!':
          emit('NOT');
          return;
        case '~':
          emit('BIT_NOT');
          return;
        case 'typeof':
          emit('TYPEOF');
          return;
        default:
          fail(expr, `unsupported unary operator "${expr.operator}"`);
      }
    }

    if (t.isBinaryExpression(expr)) {
      if (t.isPrivateName(expr.left)) return fail(expr, 'private names not supported');
      const op = BINARY_OP_MAP[expr.operator];
      if (!op) return fail(expr, `unsupported binary operator "${expr.operator}"`);
      compileExpr(expr.left);
      compileExpr(expr.right);
      emit(op);
      return;
    }

    if (t.isLogicalExpression(expr)) {
      compileExpr(expr.left);
      emit('DUP');
      if (expr.operator === '&&') {
        const jmpEnd = emit('JMP_IF_FALSE', 0);
        emit('POP');
        compileExpr(expr.right);
        instructions[jmpEnd].a = instructions.length;
        return;
      }
      if (expr.operator === '||') {
        const jmpEnd = emit('JMP_IF_TRUE', 0);
        emit('POP');
        compileExpr(expr.right);
        instructions[jmpEnd].a = instructions.length;
        return;
      }
      fail(expr, `unsupported logical operator "${expr.operator}"`);
    }

    if (t.isConditionalExpression(expr)) {
      compileExpr(expr.test);
      const jmpElse = emit('JMP_IF_FALSE', 0);
      compileExpr(expr.consequent);
      const jmpEnd = emit('JMP', 0);
      instructions[jmpElse].a = instructions.length;
      compileExpr(expr.alternate);
      instructions[jmpEnd].a = instructions.length;
      return;
    }

    if (t.isMemberExpression(expr)) {
      if (!expr.computed) {
        if (t.isIdentifier(expr.property, { name: 'length' })) {
          compileExpr(expr.object);
          emit('GET_LENGTH');
          return;
        }
        const prop = expr.property as t.Node;
        const propName = t.isIdentifier(prop) ? prop.name : '?';
        return fail(expr, `unsupported property access ".${propName}"`);
      }
      compileExpr(expr.object);
      compileExpr(expr.property as t.Expression);
      emit('GET_INDEX');
      return;
    }

    if (t.isCallExpression(expr)) {
      if (
        t.isMemberExpression(expr.callee) &&
        !expr.callee.computed &&
        t.isIdentifier(expr.callee.object, { name: 'Math' }) &&
        t.isIdentifier(expr.callee.property)
      ) {
        const bid = MATH_BUILTIN_MAP[expr.callee.property.name];
        if (bid === undefined) {
          fail(expr, `unsupported Math.${expr.callee.property.name}`);
        }
        for (const arg of expr.arguments) {
          if (t.isSpreadElement(arg)) fail(arg, 'spread arguments not supported');
          compileExpr(arg as t.Expression);
        }
        emit('CALL_BUILTIN', bid, expr.arguments.length);
        return;
      }
      fail(expr, 'only Math.* builtin calls are supported in Micro-VM');
    }

    if (t.isAssignmentExpression(expr)) {
      const left = expr.left;
      if (t.isIdentifier(left)) {
        const slot = resolveLocal(left.name);
        if (slot === null) return fail(left, `unresolved assignment target "${left.name}"`);
        if (expr.operator === '=') {
          compileExpr(expr.right);
        } else {
          const binOp = COMPOUND_ASSIGN_MAP[expr.operator];
          if (!binOp) return fail(expr, `unsupported assignment operator "${expr.operator}"`);
          emit('LOAD_LOCAL', slot);
          compileExpr(expr.right);
          emit(binOp);
        }
        emit('DUP');
        emit('STORE_LOCAL', slot);
        return;
      }

      if (t.isMemberExpression(left) && left.computed) {
        if (expr.operator === '=') {
          compileExpr(left.object);
          compileExpr(left.property as t.Expression);
          compileExpr(expr.right);
          emit('SET_INDEX'); // leaves assigned value on stack
          return;
        }
        const binOp = COMPOUND_ASSIGN_MAP[expr.operator];
        if (!binOp) return fail(expr, `unsupported compound member assignment "${expr.operator}"`);
        // Evaluate obj and index once into temporary local slots
        const tmpObj = nextSlot++;
        const tmpIdx = nextSlot++;
        compileExpr(left.object);
        emit('STORE_LOCAL', tmpObj);
        compileExpr(left.property as t.Expression);
        emit('STORE_LOCAL', tmpIdx);

        emit('LOAD_LOCAL', tmpObj);
        emit('LOAD_LOCAL', tmpIdx);
        emit('LOAD_LOCAL', tmpObj);
        emit('LOAD_LOCAL', tmpIdx);
        emit('GET_INDEX');
        compileExpr(expr.right);
        emit(binOp);
        emit('SET_INDEX');
        return;
      }

      return fail(left, 'unsupported assignment target');
    }

    if (t.isUpdateExpression(expr)) {
      const delta = expr.operator === '++' ? 1 : -1;
      if (t.isIdentifier(expr.argument)) {
        const slot = resolveLocal(expr.argument.name);
        if (slot === null) return fail(expr.argument, `unresolved update target "${expr.argument.name}"`);
        emit('LOAD_LOCAL', slot);
        if (!expr.prefix) emit('DUP');
        emit('LOAD_CONST', internConst(delta));
        emit('ADD');
        if (expr.prefix) emit('DUP');
        emit('STORE_LOCAL', slot);
        return;
      }
      return fail(expr, 'only local identifier update expressions (++ / --) are supported');
    }

    fail(expr);
  };

  const compileStmt = (stmt: t.Statement): void => {
    if (t.isEmptyStatement(stmt)) return;

    if (t.isBlockStatement(stmt)) {
      pushScope();
      for (const s of stmt.body) compileStmt(s);
      popScope();
      return;
    }

    if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        if (!t.isIdentifier(decl.id)) {
          return fail(decl, 'destructuring declarations are not supported');
        }
        if (decl.init) {
          compileExpr(decl.init);
        } else {
          emit('LOAD_CONST', internConst(undefined));
        }
        const slot = declareLocal(decl.id.name);
        emit('STORE_LOCAL', slot);
      }
      return;
    }

    if (t.isExpressionStatement(stmt)) {
      compileExpr(stmt.expression);
      emit('POP');
      return;
    }

    if (t.isReturnStatement(stmt)) {
      if (stmt.argument) {
        compileExpr(stmt.argument);
      } else {
        emit('LOAD_CONST', internConst(undefined));
      }
      emit('RET');
      return;
    }

    if (t.isIfStatement(stmt)) {
      compileExpr(stmt.test);
      const jmpElse = emit('JMP_IF_FALSE', 0);
      compileStmt(stmt.consequent);
      if (stmt.alternate) {
        const jmpEnd = emit('JMP', 0);
        instructions[jmpElse].a = instructions.length;
        compileStmt(stmt.alternate);
        instructions[jmpEnd].a = instructions.length;
      } else {
        instructions[jmpElse].a = instructions.length;
      }
      return;
    }

    if (t.isWhileStatement(stmt)) {
      const loopStart = instructions.length;
      const ctx: LoopContext = { breakJumps: [], continueJumps: [] };
      loopStack.push(ctx);

      compileExpr(stmt.test);
      const jmpExit = emit('JMP_IF_FALSE', 0);
      compileStmt(stmt.body);
      emit('JMP', loopStart);

      const loopEnd = instructions.length;
      instructions[jmpExit].a = loopEnd;
      for (const bj of ctx.breakJumps) instructions[bj].a = loopEnd;
      for (const cj of ctx.continueJumps) instructions[cj].a = loopStart;
      loopStack.pop();
      return;
    }

    if (t.isForStatement(stmt)) {
      pushScope();
      if (stmt.init) {
        if (t.isVariableDeclaration(stmt.init)) {
          compileStmt(stmt.init);
        } else {
          compileExpr(stmt.init);
          emit('POP');
        }
      }

      const testPos = instructions.length;
      const ctx: LoopContext = { breakJumps: [], continueJumps: [] };
      loopStack.push(ctx);

      let jmpExit = -1;
      if (stmt.test) {
        compileExpr(stmt.test);
        jmpExit = emit('JMP_IF_FALSE', 0);
      }

      compileStmt(stmt.body);

      const updatePos = instructions.length;
      for (const cj of ctx.continueJumps) instructions[cj].a = updatePos;

      if (stmt.update) {
        compileExpr(stmt.update);
        emit('POP');
      }
      emit('JMP', testPos);

      const loopEnd = instructions.length;
      if (jmpExit !== -1) instructions[jmpExit].a = loopEnd;
      for (const bj of ctx.breakJumps) instructions[bj].a = loopEnd;

      loopStack.pop();
      popScope();
      return;
    }

    if (t.isBreakStatement(stmt)) {
      if (stmt.label || loopStack.length === 0) {
        fail(stmt, 'labeled or top-level break not supported');
      }
      const jmp = emit('JMP', 0);
      loopStack[loopStack.length - 1].breakJumps.push(jmp);
      return;
    }

    if (t.isContinueStatement(stmt)) {
      if (stmt.label || loopStack.length === 0) {
        fail(stmt, 'labeled or top-level continue not supported');
      }
      const jmp = emit('JMP', 0);
      loopStack[loopStack.length - 1].continueJumps.push(jmp);
      return;
    }

    fail(stmt);
  };

  for (const stmt of fnNode.body.body) {
    compileStmt(stmt);
  }

  // Ensure implicit `return undefined` at end of function
  if (instructions.length === 0 || instructions[instructions.length - 1].op !== 'RET') {
    emit('LOAD_CONST', internConst(undefined));
    emit('RET');
  }

  return {
    name: fnName,
    paramCount,
    localCount: nextSlot,
    constants,
    instructions,
  };
}
