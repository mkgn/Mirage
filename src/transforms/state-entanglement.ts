import { parse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import { createPrng, type SeedInput } from '../core/prng';
import {
  directiveHasModule,
  getProtectDirective,
  stripProtectComments,
} from '../core/directives';

const traverse = (traverseModule as any).default ?? traverseModule;
const generate = (generateModule as any).default ?? generateModule;

export interface EntangleOptions {
  seed?: SeedInput;
  /** Shared Float64Array backing pool size in slots (default: 4096). */
  poolSize?: number;
  /** Entangle all functions in the AST even without `@protect:level2(entangle)`. */
  forceAllFunctions?: boolean;
  defaultLevel?: 1 | 2;
}

export interface EntangleResult {
  entangledFunctions: string[];
  totalSlotsAllocated: number;
}

const NUMERIC_BINARY_OPS = new Set([
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
]);

function isObviouslyNumericExpr(expr: t.Expression | null | undefined): boolean {
  if (!expr) return false;
  if (t.isNumericLiteral(expr)) return true;
  if (t.isUnaryExpression(expr) && (expr.operator === '-' || expr.operator === '+' || expr.operator === '~')) {
    return true;
  }
  if (t.isBinaryExpression(expr) && NUMERIC_BINARY_OPS.has(expr.operator)) {
    return true;
  }
  if (
    t.isCallExpression(expr) &&
    t.isMemberExpression(expr.callee) &&
    t.isIdentifier(expr.callee.object, { name: 'Math' })
  ) {
    return true;
  }
  return false;
}

function hasNumericTypeAnnotation(id: t.Identifier): boolean {
  const ann = id.typeAnnotation;
  return Boolean(ann && t.isTSTypeAnnotation(ann) && t.isTSNumberKeyword(ann.typeAnnotation));
}

function buildSlotAccessExpr(
  stateVar: string,
  bpVar: string,
  slot: number,
  mask: number
): t.MemberExpression {
  // __state[__bp + ((encoded ^ mask) & 0x7f)]
  const encoded = slot ^ mask;
  const indexExpr = t.binaryExpression(
    '+',
    t.identifier(bpVar),
    t.binaryExpression(
      '&',
      t.binaryExpression('^', t.numericLiteral(encoded), t.numericLiteral(mask)),
      t.numericLiteral(0x7f)
    )
  );
  return t.memberExpression(t.identifier(stateVar), indexExpr, true);
}

/**
 * Virtualize numeric local variables inside `entangle`-annotated functions into a
 * module-scoped `Float64Array` with a re-entrant frame-pointer stack (`__bp` / `__sp` + `try/finally`).
 */
export function entangleStateAst(ast: t.File, options: EntangleOptions = {}): EntangleResult {
  const seed = options.seed ?? Date.now();
  const rng = createPrng(seed).fork('state-entangle');
  const poolSize = options.poolSize ?? 4096;
  const forceAllFunctions = options.forceAllFunctions ?? false;
  const defaultLevel = options.defaultLevel ?? 2;

  const stateVar = `_0xst_${(rng.nextUint32() & 0xffff).toString(16)}`;
  const spVar = `_0xsp_${(rng.nextUint32() & 0xffff).toString(16)}`;
  const entangledFunctions: string[] = [];
  let totalSlotsAllocated = 0;

  const entangleFunction = (fnPath: NodePath<t.FunctionDeclaration>) => {
    if (!t.isBlockStatement(fnPath.node.body)) return;

    // Collect top-level function-scoped numeric bindings (params + function-body declarations)
    const candidates: Array<{
      name: string;
      isParam: boolean;
      slot: number;
      mask: number;
    }> = [];

    const candidateNames = new Set<string>();

    // 1. Check numeric-typed parameters
    for (const param of fnPath.node.params) {
      if (t.isIdentifier(param) && hasNumericTypeAnnotation(param)) {
        candidateNames.add(param.name);
      }
    }

    // 2. Check function-level variable declarations (not shadowed in child blocks)
    for (const [name, binding] of Object.entries(fnPath.scope.bindings)) {
      if (candidateNames.has(name)) continue;
      if (binding.kind !== 'let' && binding.kind !== 'const' && binding.kind !== 'var') continue;
      if (!binding.path.isVariableDeclarator()) continue;
      const decl = binding.path.node;
      if (!t.isIdentifier(decl.id)) continue;
      if (hasNumericTypeAnnotation(decl.id) || isObviouslyNumericExpr(decl.init)) {
        // Ensure no nested function captures this binding and no non-numeric assignment occurs
        const safe = binding.constantViolations.every((v) => {
          if (v.isUpdateExpression()) return true;
          if (v.isAssignmentExpression()) {
            const rhs = v.node.right;
            return !t.isStringLiteral(rhs) && !t.isBooleanLiteral(rhs) && !t.isObjectExpression(rhs) && !t.isArrayExpression(rhs) && !t.isNewExpression(rhs);
          }
          return true;
        });
        if (safe) {
          candidateNames.add(name);
        }
      }
    }

    if (candidateNames.size === 0) return;

    // Allocate randomized non-contiguous slot offsets within [0..frameSize) (max 127 per frame)
    const maxSlots = Math.min(candidateNames.size, 64);
    const frameSize = Math.min(127, maxSlots + rng.nextRange(2, 6));
    const availableSlots = rng.shuffle(Array.from({ length: frameSize }, (_, i) => i));

    let slotIdx = 0;
    const slotMap = new Map<string, { slot: number; mask: number; isParam: boolean }>();

    for (const name of candidateNames) {
      if (slotIdx >= maxSlots) break;
      const isParam = fnPath.node.params.some((p) => t.isIdentifier(p) && p.name === name);
      const slot = availableSlots[slotIdx++];
      const mask = rng.nextRange(0x11, 0x7e);
      slotMap.set(name, { slot, mask, isParam });
      candidates.push({ name, isParam, slot, mask });
    }

    const bpVar = `_0xbp_${(rng.nextUint32() & 0xffff).toString(16)}`;
    const makeAccess = (name: string) => {
      const info = slotMap.get(name)!;
      return buildSlotAccessExpr(stateVar, bpVar, info.slot, info.mask);
    };

    // Rewrite every reference and mutation of each virtualized binding using Babel scope tracking
    for (const { name, isParam } of candidates) {
      const binding = fnPath.scope.getBinding(name);
      if (!binding) continue;

      // Replace read references
      for (const refPath of [...binding.referencePaths]) {
        if (refPath.isIdentifier()) {
          refPath.replaceWith(makeAccess(name));
        }
      }

      // Replace write references (assignments & updates)
      for (const violPath of [...binding.constantViolations]) {
        if (violPath.isAssignmentExpression() && t.isIdentifier(violPath.node.left, { name })) {
          violPath.node.left = makeAccess(name);
        } else if (violPath.isUpdateExpression() && t.isIdentifier(violPath.node.argument, { name })) {
          violPath.node.argument = makeAccess(name);
        }
      }

      // Replace non-param variable declaration with an assignment into the Float64Array slot
      if (!isParam && binding.path.isVariableDeclarator()) {
        const declPath = binding.path;
        const parentDecl = declPath.parentPath;
        const init = declPath.node.init ?? t.identifier('undefined');
        const assignStmt = t.expressionStatement(
          t.assignmentExpression('=', makeAccess(name), init)
        );

        if (parentDecl.isVariableDeclaration() && parentDecl.node.declarations.length === 1) {
          // If inside a ForStatement init (`for (let i = 0; ...)`), replace with expression
          if (parentDecl.parentPath.isForStatement() && parentDecl.parentPath.node.init === parentDecl.node) {
            parentDecl.replaceWith(t.assignmentExpression('=', makeAccess(name), init));
          } else {
            parentDecl.replaceWith(assignStmt);
          }
        } else if (parentDecl.isVariableDeclaration()) {
          declPath.remove();
          parentDecl.insertAfter(assignStmt);
        }
      }
    }

    // Build re-entrant frame setup + try/finally teardown
    const preamble: t.Statement[] = [];
    for (const { name, isParam } of candidates) {
      if (isParam) {
        preamble.push(
          t.expressionStatement(
            t.assignmentExpression('=', makeAccess(name), t.identifier(name))
          )
        );
      }
    }

    // Add a seeded decoy slot write into an unused frame slot
    const unusedSlot = availableSlots[slotIdx];
    if (unusedSlot !== undefined) {
      const decoyMask = rng.nextRange(0x11, 0x7e);
      preamble.push(
        t.expressionStatement(
          t.assignmentExpression(
            '=',
            buildSlotAccessExpr(stateVar, bpVar, unusedSlot, decoyMask),
            t.numericLiteral(rng.nextRange(1, 999))
          )
        )
      );
    }

    const originalBody = fnPath.node.body.body;
    const wrappedBody: t.Statement[] = [
      t.variableDeclaration('const', [
        t.variableDeclarator(t.identifier(bpVar), t.identifier(spVar)),
      ]),
      t.expressionStatement(
        t.assignmentExpression('+=', t.identifier(spVar), t.numericLiteral(frameSize))
      ),
      t.tryStatement(
        t.blockStatement([...preamble, ...originalBody]),
        null,
        t.blockStatement([
          t.expressionStatement(
            t.assignmentExpression('=', t.identifier(spVar), t.identifier(bpVar))
          ),
        ])
      ),
    ];

    fnPath.node.body.body = wrappedBody;
    entangledFunctions.push(fnPath.node.id?.name ?? '<anonymous>');
    totalSlotsAllocated += frameSize;
  };

  const shouldEntangle = (node: t.Node): boolean => {
    if (forceAllFunctions) return true;
    const dir = getProtectDirective(node, defaultLevel);
    return directiveHasModule(dir, 'entangle');
  };

  traverse(ast, {
    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      if (!shouldEntangle(path.node)) return;
      stripProtectComments(path.node);
      const decl = path.get('declaration');
      if (decl.isFunctionDeclaration()) {
        entangleFunction(decl);
      }
    },
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      if (!shouldEntangle(path.node)) return;
      stripProtectComments(path.node);
      entangleFunction(path);
    },
  });

  if (entangledFunctions.length > 0) {
    const poolAst = parse(
      `const ${stateVar} = new Float64Array(${poolSize}); let ${spVar} = 0;`,
      { sourceType: 'module' }
    );
    ast.program.body.unshift(...poolAst.program.body);
  }

  return { entangledFunctions, totalSlotsAllocated };
}

export function entangleStateCode(
  source: string,
  options: EntangleOptions = {}
): { code: string; entangledFunctions: string[]; totalSlotsAllocated: number } {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: ['typescript'],
  });
  const res = entangleStateAst(ast, options);
  const output = generate(ast, { comments: true, concise: false });
  return { code: output.code, ...res };
}
