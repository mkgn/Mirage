import { parse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import { DEFAULT_PRESERVE_GLOBALS } from '../config';
import { createPrng, type DeterministicRng, type SeedInput } from '../core/prng';
import {
  directiveHasModule,
  getFileProtectDirective,
  getProtectDirective,
  stripProtectComments,
} from '../core/directives';

// Handle Babel CJS/ESM interop cleanly in Bun and Node
const traverse = (traverseModule as any).default ?? traverseModule;
const generate = (generateModule as any).default ?? generateModule;

export interface Level1Options {
  seed?: SeedInput;
  mangle?: boolean;
  strings?: boolean;
  deadcode?: boolean;
  flattenControlFlow?: boolean;
  renameExports?: boolean;
  preserveGlobals?: readonly string[];
  /** Apply Level 1 transforms to all functions even without `@protect:level1` comments. */
  forceAllFunctions?: boolean;
  defaultLevel?: 1 | 2;
}

function makeMangledName(rng: DeterministicRng, used: Set<string>): string {
  for (;;) {
    const hex = (rng.nextUint32() & 0xfffff).toString(16).padStart(5, '0');
    const candidate = `_0x${hex}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/**
 * Encode a JS string into a compact XOR-masked hex string of UTF-16 code units
 * so decoding works identically in Browser, Bun, and Node with zero globals.
 */
function encodeStringHex(value: string, xorKey: number): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i) ^ ((xorKey + i * 13) & 0xffff);
    out += code.toString(16).padStart(4, '0');
  }
  return out;
}

/**
 * Flatten a function's top-level statement sequence into a seeded `while/switch` state machine
 * when safe (at least 3 statements, no nested hoisted function/class declarations).
 */
function flattenBlockStatements(
  body: t.BlockStatement,
  rng: DeterministicRng,
  usedNames: Set<string>
): void {
  const stmts = body.body;
  if (stmts.length < 3) return;

  // Skip flattening if top-level statements contain declarations that cannot be cleanly hoisted
  for (const stmt of stmts) {
    if (t.isFunctionDeclaration(stmt) || t.isClassDeclaration(stmt)) {
      return;
    }
    if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        if (!t.isIdentifier(decl.id)) return;
      }
    }
  }

  const hoistedIds: t.VariableDeclarator[] = [];
  const execSteps: t.Statement[] = [];

  for (const stmt of stmts) {
    if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        if (!t.isIdentifier(decl.id)) continue;
        // Preserve TS typeAnnotation on hoisted let if present
        const idClone = t.identifier(decl.id.name);
        idClone.typeAnnotation = decl.id.typeAnnotation ?? null;
        hoistedIds.push(t.variableDeclarator(idClone, null));

        if (decl.init) {
          execSteps.push(
            t.expressionStatement(
              t.assignmentExpression('=', t.identifier(decl.id.name), decl.init)
            )
          );
        }
      }
    } else {
      execSteps.push(stmt);
    }
  }

  if (execSteps.length < 2) return;

  // Generate unique random state IDs for each step + terminal exit state
  const stateIds: number[] = [];
  const stateSet = new Set<number>();
  while (stateIds.length < execSteps.length + 1) {
    const candidate = rng.nextRange(0x10, 0xfff);
    if (!stateSet.has(candidate)) {
      stateSet.add(candidate);
      stateIds.push(candidate);
    }
  }

  const exitState = stateIds[execSteps.length];
  const stateVar = makeMangledName(rng, usedNames);

  const cases: t.SwitchCase[] = execSteps.map((step, idx) => {
    const nextState = stateIds[idx + 1];
    const consequent: t.Statement[] = [step];
    if (!t.isReturnStatement(step) && !t.isThrowStatement(step)) {
      consequent.push(
        t.expressionStatement(
          t.assignmentExpression('=', t.identifier(stateVar), t.numericLiteral(nextState))
        )
      );
    }
    consequent.push(t.breakStatement());
    return t.switchCase(t.numericLiteral(stateIds[idx]), consequent);
  });

  // Shuffle switch cases deterministically so reading order != execution order
  const shuffledCases = rng.shuffle(cases);

  const newBody: t.Statement[] = [];
  if (hoistedIds.length > 0) {
    newBody.push(t.variableDeclaration('let', hoistedIds));
  }
  newBody.push(
    t.variableDeclaration('let', [
      t.variableDeclarator(t.identifier(stateVar), t.numericLiteral(stateIds[0])),
    ])
  );
  newBody.push(
    t.whileStatement(
      t.binaryExpression('!==', t.identifier(stateVar), t.numericLiteral(exitState)),
      t.blockStatement([t.switchStatement(t.identifier(stateVar), shuffledCases)])
    )
  );

  body.body = newBody;
}

export function applyLevel1Ast(
  ast: t.File,
  options: Level1Options = {}
): { mapping: Record<string, string>; transformedFunctions: string[] } {
  const seed = options.seed ?? Date.now();
  const rootRng = createPrng(seed);
  const mangleRng = rootRng.fork('l1-mangle');
  const stringRng = rootRng.fork('l1-strings');
  const deadRng = rootRng.fork('l1-dead');
  const cfRng = rootRng.fork('l1-cf');

  const enableMangle = options.mangle ?? true;
  const enableStrings = options.strings ?? true;
  const enableDeadcode = options.deadcode ?? true;
  const enableFlatten = options.flattenControlFlow ?? true;
  const renameExports = options.renameExports ?? false;
  const forceAllFunctions = options.forceAllFunctions ?? false;
  const defaultLevel = options.defaultLevel ?? 1;

  const preserveGlobals = new Set<string>([
    ...DEFAULT_PRESERVE_GLOBALS,
    ...(options.preserveGlobals ?? []),
  ]);

  const usedNames = new Set<string>(preserveGlobals);
  const mapping: Record<string, string> = {};
  const transformedFunctions: string[] = [];

  // Module-scoped encoded string pool
  const stringPool: string[] = [];
  const stringIndexMap = new Map<string, number>();
  const stringXorKey = stringRng.nextRange(0x101, 0x7fff);
  const poolVarName = makeMangledName(stringRng, usedNames);
  const decodeFnName = makeMangledName(stringRng, usedNames);

  const internString = (raw: string): t.CallExpression => {
    let idx = stringIndexMap.get(raw);
    if (idx === undefined) {
      idx = stringPool.length;
      stringPool.push(encodeStringHex(raw, stringXorKey));
      stringIndexMap.set(raw, idx);
    }
    return t.callExpression(t.identifier(decodeFnName), [t.numericLiteral(idx)]);
  };

  const transformFunction = (
    fnPath: NodePath<t.Function>,
    isExported: boolean,
    modules: { mangle: boolean; strings: boolean; deadcode: boolean }
  ) => {
    const originalName =
      fnPath.isFunctionDeclaration() && fnPath.node.id ? fnPath.node.id.name : '<anonymous>';
    transformedFunctions.push(originalName);

    // 1. String pool extraction & hex literal encoding
    if (modules.strings || modules.deadcode) {
      fnPath.traverse({
        StringLiteral(strPath: NodePath<t.StringLiteral>) {
          if (!modules.strings) return;
          // Never rewrite non-computed property keys (e.g. { "foo": 1 })
          if (
            strPath.parentPath.isObjectProperty() &&
            strPath.parentPath.node.key === strPath.node &&
            !strPath.parentPath.node.computed
          ) {
            return;
          }
          strPath.replaceWith(internString(strPath.node.value));
        },
        NumericLiteral(numPath: NodePath<t.NumericLiteral>) {
          if (!modules.deadcode) return;
          const val = numPath.node.value;
          if (!Number.isInteger(val) || val < 0 || val > 0x7fffffff) return;
          if (
            numPath.parentPath.isObjectProperty() &&
            numPath.parentPath.node.key === numPath.node &&
            !numPath.parentPath.node.computed
          ) {
            return;
          }
          // Format integer literal as hexadecimal in emitted JS
          numPath.node.extra = {
            rawValue: val,
            raw: `0x${val.toString(16)}`,
          };
        },
      });
    }

    // 2. Inject seeded opaque dead-code branch
    if (modules.deadcode && t.isBlockStatement(fnPath.node.body)) {
      const deadVar = makeMangledName(deadRng, usedNames);
      const maskConst = deadRng.nextRange(0x11, 0xff);
      const pivot =
        fnPath.node.params.length > 0 && t.isIdentifier(fnPath.node.params[0])
          ? fnPath.node.params[0].name
          : '0';
      const deadAst = parse(
        `const ${deadVar} = (${pivot} | 0); if ((Math.imul(${deadVar}, (${deadVar} + 1) | 0) & 1) !== 0) { void (${deadVar} ^ 0x${maskConst.toString(16)}); }`,
        { sourceType: 'module' }
      );
      fnPath.node.body.body.unshift(...deadAst.program.body);
    }

    // 3. Control-flow flattening
    if (modules.deadcode && enableFlatten && t.isBlockStatement(fnPath.node.body)) {
      flattenBlockStatements(fnPath.node.body, cfRng, usedNames);
    }

    // 4. Scope-safe identifier mangling (function + all child lexical scopes)
    if (modules.mangle) {
      if (fnPath.isFunctionDeclaration() && fnPath.node.id) {
        const oldName = fnPath.node.id.name;
        if ((!isExported || renameExports) && !preserveGlobals.has(oldName)) {
          const mangled = makeMangledName(mangleRng, usedNames);
          fnPath.parentPath.scope.rename(oldName, mangled);
          mapping[oldName] = mangled;
        }
      }

      const renameScope = (scope: NodePath['scope']) => {
        for (const oldName of Object.keys(scope.bindings)) {
          if (preserveGlobals.has(oldName)) continue;
          if (oldName.startsWith('_0x')) continue;
          const mangled = makeMangledName(mangleRng, usedNames);
          scope.rename(oldName, mangled);
          mapping[oldName] = mangled;
        }
      };

      const visitedScopes = new Set<object>([fnPath.scope]);
      renameScope(fnPath.scope);
      fnPath.traverse({
        Scopable(childPath: NodePath<t.Scopable>) {
          if (visitedScopes.has(childPath.scope)) return;
          visitedScopes.add(childPath.scope);
          renameScope(childPath.scope);
        },
      });
    }
  };

  const fileDir = getFileProtectDirective(ast, defaultLevel);

  const resolveModulesForNode = (
    node: t.Node
  ): { mangle: boolean; strings: boolean; deadcode: boolean } | null => {
    if (forceAllFunctions) {
      return {
        mangle: enableMangle,
        strings: enableStrings,
        deadcode: enableDeadcode,
      };
    }
    const dir = getProtectDirective(node, defaultLevel) ?? fileDir;
    if (!dir || dir.level !== 1) return null;
    return {
      mangle: enableMangle && directiveHasModule(dir, 'mangle'),
      strings: enableStrings && directiveHasModule(dir, 'strings'),
      deadcode: enableDeadcode && directiveHasModule(dir, 'deadcode'),
    };
  };

  const transformClass = (
    classPath: NodePath<t.ClassDeclaration>,
    mods: { mangle: boolean; strings: boolean; deadcode: boolean }
  ) => {
    for (const memberPath of classPath.get('body.body')) {
      if (memberPath.isClassMethod()) {
        transformFunction(memberPath as unknown as NodePath<t.Function>, true, mods);
      }
    }
  };

  traverse(ast, {
    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      const mods = resolveModulesForNode(path.node);
      if (!mods) return;
      stripProtectComments(path.node);
      const decl = path.get('declaration');
      if (decl.isFunctionDeclaration()) {
        transformFunction(decl, true, mods);
      } else if (decl.isClassDeclaration()) {
        transformClass(decl, mods);
      } else if (decl.isVariableDeclaration()) {
        for (const d of decl.get('declarations')) {
          const init = d.get('init');
          if (init.isArrowFunctionExpression() || init.isFunctionExpression()) {
            transformFunction(init as NodePath<t.Function>, true, mods);
          }
        }
      }
    },
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      const mods = resolveModulesForNode(path.node);
      if (!mods) return;
      stripProtectComments(path.node);
      transformFunction(path, false, mods);
    },
    ClassDeclaration(path: NodePath<t.ClassDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      const mods = resolveModulesForNode(path.node);
      if (!mods) return;
      stripProtectComments(path.node);
      transformClass(path, mods);
    },
  });

  // Prepend encoded string pool + decoder helper if any strings were extracted
  if (stringPool.length > 0) {
    const poolLiterals = stringPool.map((hex) => JSON.stringify(hex)).join(', ');
    const helperAst = parse(
      `
      const ${poolVarName} = [${poolLiterals}];
      function ${decodeFnName}(i) {
        const h = ${poolVarName}[i];
        let s = "";
        for (let j = 0, k = 0; j < h.length; j += 4, k++) {
          s += String.fromCharCode(parseInt(h.slice(j, j + 4), 16) ^ ((0x${stringXorKey.toString(16)} + k * 13) & 0xffff));
        }
        return s;
      }
      `,
      { sourceType: 'module' }
    );
    ast.program.body.unshift(...helperAst.program.body);
  }

  return { mapping, transformedFunctions };
}

export function applyLevel1Code(
  source: string,
  options: Level1Options = {}
): {
  code: string;
  mapping: Record<string, string>;
  transformedFunctions: string[];
} {
  const ast = parse(source, {
    sourceType: 'module',
    plugins: ['typescript'],
  });

  const { mapping, transformedFunctions } = applyLevel1Ast(ast, options);
  const output = generate(ast, { comments: true, concise: false });
  return { code: output.code, mapping, transformedFunctions };
}
