import { parse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import {
  DEFAULT_PRESERVE_GLOBALS,
  type DecoyDomain,
} from '../config';
import {
  getDictionary,
  accountingDictionary,
  type DecoyDictionary,
} from '../dictionaries';
import { createPrng, type SeedInput } from '../core/prng';
import {
  directiveHasModule,
  getFileProtectDirective,
  getProtectDirective,
  stripProtectComments,
} from '../core/directives';

// Handle Babel CJS/ESM interop cleanly in Bun and Node
const traverse = (traverseModule as any).default ?? traverseModule;
const generate = (generateModule as any).default ?? generateModule;

export interface PoisonOptions {
  dictionary?: DecoyDictionary;
  decoyDomain?: DecoyDomain;
  renameExports?: boolean;
  injectDecoys?: boolean;
  injectDecoyComments?: boolean;
  algebraicCamouflage?: boolean;
  preserveGlobals?: readonly string[];
  seed?: SeedInput;
  /** Poison all functions in the AST even without `@protect` directives (used for VM interpreters). */
  forceAllFunctions?: boolean;
  defaultLevel?: 1 | 2;
}

function createSeededPicker(items: readonly string[], prefix: string, seed: SeedInput) {
  const rng = createPrng(seed);
  const pool = rng.shuffle(items);
  let fallbackCounter = 0;

  return (): string => {
    if (pool.length === 0) {
      return `${prefix}_${++fallbackCounter}`;
    }
    return pool.pop()!;
  };
}

/**
 * Infer a return-type-compatible decoy return expression for opaque dead branches
 * so injected branches never mismatch the host function's return type.
 */
function inferDecoyReturnExpr(fnPath: NodePath<t.Function>): string {
  const retType = (fnPath.node as t.Function & { returnType?: t.TSTypeAnnotation | t.TypeAnnotation | t.Noop | null }).returnType;
  if (retType && t.isTSTypeAnnotation(retType)) {
    const ann = retType.typeAnnotation;
    if (t.isTSBooleanKeyword(ann)) return 'false';
    if (t.isTSNumberKeyword(ann)) return '0';
    if (t.isTSStringKeyword(ann)) return '""';
    if (t.isTSVoidKeyword(ann) || t.isTSUndefinedKeyword(ann)) return 'undefined';
    if (t.isTSNullKeyword(ann)) return 'null';
  }

  let inferred: string | null = null;
  fnPath.traverse({
    Function(innerPath: NodePath<t.Function>) {
      innerPath.skip();
    },
    ReturnStatement(retPath: NodePath<t.ReturnStatement>) {
      if (inferred !== null) return;
      const arg = retPath.node.argument;
      if (!arg) {
        inferred = 'undefined';
      } else if (t.isBooleanLiteral(arg)) {
        inferred = 'false';
      } else if (t.isNumericLiteral(arg)) {
        inferred = '0';
      } else if (t.isStringLiteral(arg)) {
        inferred = '""';
      } else if (t.isNullLiteral(arg)) {
        inferred = 'null';
      }
    },
  });

  return inferred ?? 'undefined';
}

/**
 * Pick a live renamed parameter identifier to anchor a data-dependent opaque predicate.
 * Never picks body-declared `let`/`const` bindings (which would trigger a TDZ ReferenceError
 * when the opaque guard is unshifted to the top of the function body).
 */
function findPivotIdentifier(fnPath: NodePath<t.Function>): string {
  for (const param of fnPath.node.params) {
    if (t.isIdentifier(param)) {
      return param.name;
    }
    if (t.isAssignmentPattern(param) && t.isIdentifier(param.left)) {
      return param.left.name;
    }
  }
  return '0';
}

export function poisonAst(
  ast: t.File,
  options: PoisonOptions = {}
): { mapping: Record<string, string> } {
  const dict =
    options.dictionary ??
    (options.decoyDomain ? getDictionary(options.decoyDomain) : accountingDictionary);
  const renameExports = options.renameExports ?? false;
  const injectDecoys = options.injectDecoys ?? true;
  const injectDecoyComments = options.injectDecoyComments ?? true;
  const algebraicCamouflage = options.algebraicCamouflage ?? false;
  const forceAllFunctions = options.forceAllFunctions ?? false;
  const defaultLevel = options.defaultLevel ?? 2;
  const seed = options.seed ?? Date.now();
  const preserveGlobals = new Set<string>([
    ...DEFAULT_PRESERVE_GLOBALS,
    ...(options.preserveGlobals ?? []),
  ]);

  const rootRng = createPrng(seed);
  const pickFn = createSeededPicker(dict.functions, `${dict.fallbackPrefix}Fn`, `${seed}::fn`);
  const pickVar = createSeededPicker(dict.variables, dict.fallbackPrefix, `${seed}::var`);
  const mapping: Record<string, string> = {};

  // Track hoisted algebraic camouflage helpers (e.g., Math.min / Math.max wrappers)
  let minHelperName: string | null = null;
  let maxHelperName: string | null = null;

  const renameScopeBindings = (scope: NodePath['scope']) => {
    const bindings = Object.keys(scope.bindings);
    for (const oldName of bindings) {
      if (preserveGlobals.has(oldName)) continue;
      const binding = scope.bindings[oldName];
      // Do not clobber already-renamed identifiers in this pass
      if (Object.values(mapping).includes(oldName)) continue;
      // Preserve function declarations that were handled at parent scope
      if (binding && binding.kind === 'hoisted' && t.isFunctionDeclaration(binding.path.node)) {
        const newFnName = pickFn();
        scope.rename(oldName, newFnName);
        mapping[oldName] = newFnName;
        continue;
      }
      const newName = pickVar();
      scope.rename(oldName, newName);
      mapping[oldName] = newName;
    }
  };

  const poisonFunctionScope = (fnPath: NodePath<t.Function>, isExported: boolean) => {
    // 1. Rename function identifier if present and allowed
    if (fnPath.isFunctionDeclaration() && fnPath.node.id) {
      const oldName = fnPath.node.id.name;
      if ((!isExported || renameExports) && !preserveGlobals.has(oldName)) {
        const newName = pickFn();
        fnPath.parentPath.scope.rename(oldName, newName);
        mapping[oldName] = newName;
      }
    }

    // 2. Rename function-level bindings (params + var/fn-level let/const)
    renameScopeBindings(fnPath.scope);

    // 3. Traverse ALL child lexical scopes (BlockStatement, ForStatement, CatchClause, nested fns)
    const visitedScopes = new Set<object>([fnPath.scope]);
    fnPath.traverse({
      Scopable(childPath: NodePath<t.Scopable>) {
        if (visitedScopes.has(childPath.scope)) return;
        visitedScopes.add(childPath.scope);
        renameScopeBindings(childPath.scope);
      },
    });

    // 4. Optional algebraic/structural camouflage:
    //    - Replace Math.min / Math.max with domain-named helpers
    //    - Split large magic integer literals (>= 0x100) via seeded 32-bit XOR masks
    if (algebraicCamouflage) {
      const fnLabel = fnPath.isFunctionDeclaration() && fnPath.node.id ? fnPath.node.id.name : 'fn';
      const constRng = rootRng.fork(`const-mask::${fnLabel}`);
      fnPath.traverse({
        CallExpression(callPath: NodePath<t.CallExpression>) {
          const callee = callPath.node.callee;
          if (
            t.isMemberExpression(callee) &&
            t.isIdentifier(callee.object, { name: 'Math' }) &&
            t.isIdentifier(callee.property) &&
            callPath.node.arguments.length === 2
          ) {
            if (callee.property.name === 'min') {
              if (!minHelperName) minHelperName = pickFn();
              callPath.node.callee = t.identifier(minHelperName);
            } else if (callee.property.name === 'max') {
              if (!maxHelperName) maxHelperName = pickFn();
              callPath.node.callee = t.identifier(maxHelperName);
            }
          }
        },
        NumericLiteral(numPath: NodePath<t.NumericLiteral>) {
          const val = numPath.node.value;
          if (!Number.isInteger(val) || val < 0x100 || val > 0xffffffff) return;
          if (
            numPath.parentPath.isObjectProperty() &&
            numPath.parentPath.node.key === numPath.node &&
            !numPath.parentPath.node.computed
          ) {
            return;
          }
          // Replace `val` with `((mask ^ (val ^ mask)) >>> 0)` — zero runtime cost under JIT
          const mask = constRng.nextUint32() || 0x5a3c96e1;
          const masked = ((val >>> 0) ^ mask) >>> 0;
          const expr = t.binaryExpression(
            '>>>',
            t.binaryExpression('^', t.numericLiteral(mask), t.numericLiteral(masked)),
            t.numericLiteral(0)
          );
          numPath.replaceWith(expr);
          numPath.skip();
        },
      });
    }

    // 5. Inject data-dependent, return-type-matched opaque dead branch & misleading JSDoc
    if (injectDecoys && t.isBlockStatement(fnPath.node.body)) {
      const pivotVar = findPivotIdentifier(fnPath);
      const returnExpr = inferDecoyReturnExpr(fnPath);
      const localAlias = pickVar();
      const deadCode = dict.buildOpaqueDeadBranch(pivotVar, returnExpr, localAlias);
      const deadAst = parse(deadCode, {
        sourceType: 'module',
        allowReturnOutsideFunction: true,
      });
      fnPath.node.body.body.unshift(...deadAst.program.body);

      if (injectDecoyComments) {
        const commentTarget =
          isExported && fnPath.parentPath?.node ? fnPath.parentPath.node : fnPath.node;
        t.addComment(commentTarget, 'leading', dict.headerComment, false);
        if (dict.decoyComments.length > 0 && fnPath.node.body.body.length > 2) {
          const inlineComment = rootRng.pick(dict.decoyComments);
          t.addComment(fnPath.node.body.body[2], 'leading', inlineComment, true);
        }
      }
    }
  };

  const fileDir = getFileProtectDirective(ast, defaultLevel);
  const fileWantsPoison = directiveHasModule(fileDir, 'poison');

  const shouldPoisonNode = (node: t.Node): boolean => {
    if (forceAllFunctions || fileWantsPoison) return true;
    const dir = getProtectDirective(node, defaultLevel);
    return directiveHasModule(dir, 'poison');
  };

  const poisonClassDeclaration = (classPath: NodePath<t.ClassDeclaration>) => {
    for (const memberPath of classPath.get('body.body')) {
      if (memberPath.isClassMethod()) {
        // Poison local variables & params inside each class method (never rename method name or `this`)
        poisonFunctionScope(memberPath as unknown as NodePath<t.Function>, true);
      }
    }
  };

  traverse(ast, {
    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      if (!shouldPoisonNode(path.node)) return;
      stripProtectComments(path.node);

      const decl = path.get('declaration');
      if (decl.isFunctionDeclaration()) {
        poisonFunctionScope(decl, true);
      } else if (decl.isClassDeclaration()) {
        poisonClassDeclaration(decl);
      } else if (decl.isVariableDeclaration()) {
        for (const d of decl.get('declarations')) {
          const init = d.get('init');
          if (init.isArrowFunctionExpression() || init.isFunctionExpression()) {
            poisonFunctionScope(init as NodePath<t.Function>, true);
          }
        }
      }
    },
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      if (!shouldPoisonNode(path.node)) return;
      stripProtectComments(path.node);

      poisonFunctionScope(path, false);
    },
    ClassDeclaration(path: NodePath<t.ClassDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      if (!shouldPoisonNode(path.node)) return;
      stripProtectComments(path.node);
      poisonClassDeclaration(path);
    },
    ClassMethod(path: NodePath<t.ClassMethod>) {
      // Allow per-method `/* @protect:level2(poison) */` even if the parent class wasn't annotated
      const dir = getProtectDirective(path.node, defaultLevel);
      if (!directiveHasModule(dir, 'poison')) return;
      stripProtectComments(path.node);
      poisonFunctionScope(path as unknown as NodePath<t.Function>, true);
    },
  });

  // Emit hoisted algebraic camouflage helpers at top of Program if used
  const helperStmts: t.Statement[] = [];
  if (minHelperName) {
    const a = pickVar();
    const b = pickVar();
    const helperAst = parse(
      `function ${minHelperName}(${a}, ${b}) { if (${a} !== ${a} || ${b} !== ${b}) return NaN; return ${a} < ${b} ? ${a} : ${b}; }`,
      { sourceType: 'module' }
    );
    helperStmts.push(...helperAst.program.body);
  }
  if (maxHelperName) {
    const a = pickVar();
    const b = pickVar();
    const helperAst = parse(
      `function ${maxHelperName}(${a}, ${b}) { if (${a} !== ${a} || ${b} !== ${b}) return NaN; return ${a} > ${b} ? ${a} : ${b}; }`,
      { sourceType: 'module' }
    );
    helperStmts.push(...helperAst.program.body);
  }
  if (helperStmts.length > 0) {
    ast.program.body.unshift(...helperStmts);
  }

  return { mapping };
}

export function poisonCode(
  source: string,
  options: PoisonOptions = {}
): {
  code: string;
  mapping: Record<string, string>;
} {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: ['typescript'],
  });

  const { mapping } = poisonAst(ast, options);
  const output = generate(ast, { comments: true, concise: false });
  return { code: output.code, mapping };
}
