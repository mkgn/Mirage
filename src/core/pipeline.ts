import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parse } from '@babel/parser';
import traverseModule, { type NodePath } from '@babel/traverse';
import generateModule from '@babel/generator';
import * as t from '@babel/types';
import {
  resolveConfig,
  shouldStripTypes,
  type DeepPartial,
  type MirageConfig,
} from '../config';
import { createPrng } from './prng';
import {
  directiveHasModule,
  getProtectDirective,
  stripProtectComments,
  type ProtectDirective,
} from './directives';
import { stripTypeScriptAst } from './ts-strip';
import { ManifestBuilder, type DebugManifest } from './manifest';
import { applyLevel1Ast } from '../transforms/level1-human';
import { poisonAst } from '../transforms/semantic-poisoner';
import { getDictionary } from '../dictionaries';
import { entangleStateAst } from '../transforms/state-entanglement';
import { packCarrierPng } from '../transforms/carrier-packer';
import { createSyntheticCarrierPng } from '../png/codec';
import { compileFunctionToIr, VmUnsupportedNodeError } from '../vm/compiler';
import { synthesizeSuperinstructions } from '../vm/synthesizer';
import { generateIsa, isaToManifestEntry } from '../vm/isa-generator';
import { encodeVmProgram } from '../vm/encoder';
import { emitVmInterpreter } from '../vm/interpreter-emitter';
import { packKeyMaterial } from '../runtime/carrier-loader';
import type { CompiledVmFunction } from '../vm/ir';

const traverse = (traverseModule as any).default ?? traverseModule;
const generate = (generateModule as any).default ?? generateModule;

export interface ProtectCodeOptions {
  inputPath?: string;
  outputPath?: string;
  config?: DeepPartial<MirageConfig>;
  /** Raw carrier PNG bytes (if omitted when carrier is enabled, reads `config.level2.carrier.imagePath` or generates synthetic PNG). */
  carrierInputPng?: Uint8Array;
  /** Override runtime import specifier for `createMirageRuntime` (default: '@mirage/protect/runtime'). */
  runtimeImportSpecifier?: string;
  /** Optional default relative URL baked into `initMirage(carrier = defaultUrl)` for Vite `base: './'` builds. */
  defaultCarrierUrl?: string;
}

export interface ProtectResult {
  code: string;
  modified: boolean;
  bytecode?: Uint8Array;
  carrierPng?: Uint8Array;
  manifest: DebugManifest;
}

/**
 * Emit a non-linearly scrambled single opaque Uint8Array expression so no labeled
 * `{ key, headerNonce, payloadNonce, scatterKey }` object or linear XOR pattern appears.
 */
function buildScrambledOpaqueBytesExpr(bytes: Uint8Array, seedA: number, seedB: number): string {
  const scrambled = Array.from(bytes, (b, i) => {
    const m = (Math.imul((i ^ seedA) | 0, seedB | 1) >>> 8) & 0xff;
    return (b ^ m) & 0xff;
  });
  return `new Uint8Array([${scrambled.join(',')}].map((v,i)=>v^((Math.imul((i^${seedA})|0,${seedB | 1})>>>8)&255)))`;
}

export async function protectCode(
  source: string,
  options: ProtectCodeOptions = {}
): Promise<ProtectResult> {
  const cfg = resolveConfig(options.config);
  const inputPath = options.inputPath ?? '<memory>';
  const outputPath = options.outputPath;
  const manifestBuilder = new ManifestBuilder(cfg.seed);

  // Zero-overhead fast path for unannotated source files
  if (!source.includes('@protect')) {
    const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
    if (shouldStripTypes(outputPath, cfg)) {
      stripTypeScriptAst(ast);
    }
    const out = generate(ast, { comments: true, concise: false });
    return {
      code: out.code,
      modified: false,
      manifest: manifestBuilder.build(),
    };
  }

  const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  const rng = createPrng(cfg.seed).fork('pipeline');

  const symbolMap: Record<string, string> = {};
  const vmFunctions: string[] = [];
  const entangledFunctions: string[] = [];
  const level1Functions: string[] = [];

  const compiledVmFns: CompiledVmFunction[] = [];
  const vmTargets: Array<{
    fnPath: NodePath<t.FunctionDeclaration>;
    fnId: number;
    isExported: boolean;
  }> = [];
  let wantsCarrier = false;

  // Stage 1: Inspect directives and compile VM targets (fail-closed or opt-in warn fallback)
  const inspectAnnotatedFn = (
    containerNode: t.Node,
    fnPath: NodePath<t.FunctionDeclaration>,
    dir: ProtectDirective,
    isExported: boolean
  ) => {
    const fnName = fnPath.node.id?.name ?? '<anonymous>';

    if (dir.level === 2 && cfg.level2.carrier.enabled && directiveHasModule(dir, 'carrier')) {
      wantsCarrier = true;
    }

    if (dir.level === 2 && cfg.level2.vm.enabled && directiveHasModule(dir, 'vm')) {
      try {
        const ir = compileFunctionToIr(fnPath.node);
        const fnId = compiledVmFns.length;
        compiledVmFns.push(ir);
        vmTargets.push({ fnPath, fnId, isExported });
        vmFunctions.push(fnName);
        stripProtectComments(containerNode);
      } catch (err) {
        if (err instanceof VmUnsupportedNodeError && cfg.level2.vm.onUnsupported === 'warn') {
          console.warn(`[mirage] WARNING: ${err.message}. Falling back to Semantic Poisoning + Level 1.`);
          manifestBuilder.addFallback({
            file: inputPath,
            functionName: fnName,
            reason: err.message,
            line: err.line,
            column: err.column,
            fallbackApplied: 'poison+level1',
          });
          // Re-tag container with level1 + poison fallback via direct comments
          stripProtectComments(containerNode);
          t.addComment(containerNode, 'leading', ' @protect:level1 ', false);
          t.addComment(containerNode, 'leading', ' @protect:level2(poison) ', false);
        } else {
          throw err;
        }
      }
    }
  };

  traverse(ast, {
    ExportNamedDeclaration(path: NodePath<t.ExportNamedDeclaration>) {
      const dir = getProtectDirective(path.node, cfg.defaultLevel);
      if (!dir) return;
      const decl = path.get('declaration');
      if (decl.isFunctionDeclaration()) {
        inspectAnnotatedFn(path.node, decl, dir, true);
      }
    },
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      if (path.parentPath.isExportNamedDeclaration()) return;
      const dir = getProtectDirective(path.node, cfg.defaultLevel);
      if (!dir) return;
      inspectAnnotatedFn(path.node, path, dir, false);
    },
  });

  let bytecode: Uint8Array | undefined;
  let carrierPng: Uint8Array | undefined;

  // Stage 2: Level 1 Obfuscation Pass
  const l1Res = applyLevel1Ast(ast, {
    seed: cfg.seed,
    mangle: cfg.level1.mangle,
    strings: cfg.level1.strings,
    deadcode: cfg.level1.deadcode,
    flattenControlFlow: cfg.level1.flattenControlFlow,
    preserveGlobals: cfg.level2.poison.preserveGlobals,
    defaultLevel: cfg.defaultLevel,
  });
  Object.assign(symbolMap, l1Res.mapping);
  level1Functions.push(...l1Res.transformedFunctions);

  // Stage 3A: State Entanglement Pass (for non-VM entangled functions)
  if (cfg.level2.entangle.enabled) {
    const entRes = entangleStateAst(ast, {
      seed: cfg.seed,
      defaultLevel: cfg.defaultLevel,
    });
    entangledFunctions.push(...entRes.entangledFunctions);
  }

  // Stage 3B: Semantic Poisoning Pass (for non-VM poisoned functions)
  if (cfg.level2.poison.enabled) {
    const poisRes = poisonAst(ast, {
      decoyDomain: cfg.level2.poison.decoyDomain,
      seed: cfg.seed,
      renameExports: cfg.level2.poison.renameExports,
      injectDecoys: true,
      injectDecoyComments: cfg.level2.poison.injectDecoyComments,
      preserveGlobals: cfg.level2.poison.preserveGlobals,
      defaultLevel: cfg.defaultLevel,
    });
    Object.assign(symbolMap, poisRes.mapping);
  }

  // Stage 3C: Emit v2 Polymorphic Micro-VM (synthesized superinstructions + stealth) + Carrier PNG
  if (compiledVmFns.length > 0) {
    const synth = synthesizeSuperinstructions(compiledVmFns, cfg.seed);
    const isa = generateIsa({
      seed: cfg.seed,
      architecture: cfg.level2.vm.architecture,
      opcodeShuffle: cfg.level2.vm.opcodeShuffle,
      synthesizedHandlers: synth.handlers,
    });
    manifestBuilder.setIsa(isaToManifestEntry(isa));
    bytecode = encodeVmProgram(synth.functions, isa);

    const emitted = emitVmInterpreter({
      isa,
      seed: cfg.seed,
      decoyDomain: cfg.level2.poison.decoyDomain,
      poisonInterpreter: cfg.level2.poison.enabled,
      stealth: true,
    });
    Object.assign(symbolMap, emitted.mapping);

    // Replace each VM-compiled function body with a synchronous call to __mirageExec
    // and poison wrapper parameter names (plus function name when renameExports || !isExported)
    const wrapperDict = cfg.level2.poison.enabled
      ? getDictionary(cfg.level2.poison.decoyDomain)
      : null;
    const wrapperRng = createPrng(cfg.seed).fork('vm-wrapper-names');
    const fnPool = wrapperDict ? wrapperRng.shuffle(wrapperDict.functions) : [];
    const varPool = wrapperDict ? wrapperRng.shuffle(wrapperDict.variables) : [];
    let fnFallback = 0;
    let varFallback = 0;

    for (const { fnPath, fnId, isExported } of vmTargets) {
      if (wrapperDict && fnPath.node.id && (!isExported || cfg.level2.poison.renameExports)) {
        const oldName = fnPath.node.id.name;
        const newName = fnPool.pop() ?? `${wrapperDict.fallbackPrefix}Fn_${++fnFallback}`;
        if (isExported) {
          // Directly rename exported declaration so Babel does not emit `export { newName as oldName }`
          fnPath.node.id.name = newName;
        } else {
          fnPath.parentPath.scope.rename(oldName, newName);
        }
        symbolMap[oldName] = newName;
      }

      const paramIds = fnPath.node.params.map((p) => {
        if (!t.isIdentifier(p)) throw new Error('Expected identifier param');
        if (wrapperDict) {
          const oldParam = p.name;
          const newParam = varPool.pop() ?? `${wrapperDict.fallbackPrefix}_${++varFallback}`;
          p.name = newParam;
          symbolMap[oldParam] = newParam;
          return t.identifier(newParam);
        }
        return t.identifier(p.name);
      });
      fnPath.node.body = t.blockStatement([
        t.returnStatement(
          t.callExpression(t.identifier(emitted.execFnName), [
            t.numericLiteral(fnId),
            t.arrayExpression(paramIds),
          ])
        ),
      ]);
    }

    const prependStmts: t.Statement[] = [...emitted.ast.program.body];

    if (wantsCarrier || options.carrierInputPng) {
      let basePng = options.carrierInputPng;
      if (!basePng) {
        if (cfg.level2.carrier.imagePath) {
          const buf = await readFile(cfg.level2.carrier.imagePath);
          basePng = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } else {
          // Auto-size synthetic carrier with generous headroom if no imagePath supplied
          const minPixels = Math.ceil(((bytecode.length + 64) * 8) / 3);
          const side = Math.max(64, Math.ceil(Math.sqrt(minPixels * 2)));
          basePng = await createSyntheticCarrierPng(side, side, `${cfg.seed}::default-carrier`);
        }
      }

      const packed = await packCarrierPng(basePng, bytecode, { seed: cfg.seed });
      carrierPng = packed.pngBytes;
      manifestBuilder.setCarrier({
        carrierInputPath: cfg.level2.carrier.imagePath || '<synthetic>',
        carrierOutputPath: cfg.level2.carrier.outputPath || '<memory>',
        width: packed.width,
        height: packed.height,
        opaquePixels: packed.opaquePixels,
        capacityBytes: packed.capacityBytes,
        payloadBytes: packed.payloadBytes,
        utilizationRatio: packed.utilizationRatio,
      });

      const rtSpec = options.runtimeImportSpecifier ?? '@mirage/protect/runtime';
      const kSeedA = rng.nextRange(0x101, 0x7fff);
      const kSeedB = rng.nextRange(0x1001, 0x7fff) | 1;
      const packedKm = packKeyMaterial(packed.keyMaterial);
      const rtImportAlias = `_${varPool.pop() ?? 'rtInit'}`;
      const rtInstanceAlias = `_${varPool.pop() ?? 'rtCtx'}`;
      const bufAlias = `_${varPool.pop() ?? 'rawBuf'}`;
      const carrierParam = options.defaultCarrierUrl
        ? `carrier = ${JSON.stringify(options.defaultCarrierUrl)}`
        : 'carrier';
      const bootstrapCode = `
        import { createMirageRuntime as ${rtImportAlias} } from ${JSON.stringify(rtSpec)};
        const ${rtInstanceAlias} = ${rtImportAlias}(${buildScrambledOpaqueBytesExpr(packedKm, kSeedA, kSeedB)});
        export async function initMirage(${carrierParam}) {
          const ${bufAlias} = await ${rtInstanceAlias}.initMirage(carrier);
          ${emitted.hydrateFnName}(${bufAlias});
        }
      `;
      const bootAst = parse(bootstrapCode, { sourceType: 'module' });
      prependStmts.unshift(...bootAst.program.body);
    } else {
      // Inline non-linearly scrambled bytecode auto-hydration (synchronous startup, buffer zeroed post-hydrate)
      const maskA = rng.nextRange(0x101, 0x7fff);
      const maskB = rng.nextRange(0x1001, 0x7fff) | 1;
      const inlineAst = parse(
        `${emitted.hydrateFnName}(${buildScrambledOpaqueBytesExpr(bytecode, maskA, maskB)});`,
        { sourceType: 'module' }
      );
      prependStmts.push(...inlineAst.program.body);
    }

    ast.program.body.unshift(...prependStmts);
  }

  // Stage 4: Auto-strip TypeScript annotations when emitting .js/.mjs
  if (shouldStripTypes(outputPath, cfg)) {
    stripTypeScriptAst(ast);
  }

  manifestBuilder.addFile({
    inputPath,
    outputPath,
    symbolMap,
    vmFunctions,
    entangledFunctions,
    level1Functions,
  });

  const output = generate(ast, { comments: true, concise: false });
  return {
    code: output.code,
    modified: true,
    bytecode,
    carrierPng,
    manifest: manifestBuilder.build(),
  };
}

export async function protectFile(
  inputPath: string,
  options: Omit<ProtectCodeOptions, 'inputPath'> = {}
): Promise<ProtectResult> {
  const source = await readFile(inputPath, 'utf-8');
  const result = await protectCode(source, { ...options, inputPath });

  if (options.outputPath) {
    await mkdir(dirname(options.outputPath), { recursive: true });
    await writeFile(options.outputPath, result.code, 'utf-8');
  }

  const carrierOut = options.config?.level2?.carrier?.outputPath;
  if (result.carrierPng && carrierOut) {
    await mkdir(dirname(carrierOut), { recursive: true });
    await writeFile(carrierOut, result.carrierPng);
  }

  const manifestOut = options.config?.manifestPath;
  if (manifestOut) {
    await mkdir(dirname(manifestOut), { recursive: true });
    await writeFile(manifestOut, JSON.stringify(result.manifest, null, 2), 'utf-8');
  }

  return result;
}
