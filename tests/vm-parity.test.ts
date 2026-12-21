import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import * as t from '@babel/types';
import {
  compileFunctionToIr,
  synthesizeSuperinstructions,
  VmUnsupportedNodeError,
  generateIsa,
  encodeVmProgram,
  emitVmInterpreter,
  createSyntheticCarrierPng,
  packCarrierPng,
  createMirageRuntime,
} from '../src';
import { resolveBounceCollision } from '../benchmarks/corpus/aabb-collision';
import { findNextPathStep } from '../benchmarks/corpus/astar-pathfinder';
import { evaluateMatch3Swap } from '../benchmarks/corpus/match3-validator';
import { computeStateChecksum } from '../benchmarks/corpus/anticheat-checksum';
import { calculateDynamicPrice } from '../benchmarks/corpus/dynamic-pricing';
import { generateProceduralLevel } from '../benchmarks/corpus/level-generator';

function loadAndParseExportedFn(file: string): t.FunctionDeclaration {
  const src = readFileSync(new URL(`../benchmarks/corpus/${file}`, import.meta.url), 'utf-8');
  const ast = parse(src, { sourceType: 'module', plugins: ['typescript'] });
  for (const stmt of ast.program.body) {
    if (t.isExportNamedDeclaration(stmt) && t.isFunctionDeclaration(stmt.declaration)) {
      return stmt.declaration;
    }
  }
  throw new Error(`No exported FunctionDeclaration in ${file}`);
}

function instantiateVm(emitted: { code: string; hydrateFnName: string; execFnName: string }) {
  return new Function(
    `${emitted.code}\nreturn { hydrate: ${emitted.hydrateFnName}, exec: ${emitted.execFnName} };`
  )() as {
    hydrate: (bytes: Uint8Array) => void;
    exec: (fnId: number, args: unknown[]) => any;
  };
}

const CORPUS_FILES = [
  'aabb-collision.ts',
  'astar-pathfinder.ts',
  'match3-validator.ts',
  'anticheat-checksum.ts',
  'dynamic-pricing.ts',
  'level-generator.ts',
] as const;

describe('Phase 3: Polymorphic Micro-VM (Stack & Register Parity + Hardening)', () => {
  test('achieves 100% mathematical parity across all 6 corpus algorithms in BOTH Stack and Register modes', () => {
    const compiled = CORPUS_FILES.map((file) => compileFunctionToIr(loadAndParseExportedFn(file)));

    for (const architecture of ['stack', 'register'] as const) {
      const seed = `vm-parity-${architecture}-2026`;
      const synth = synthesizeSuperinstructions(compiled, seed);
      expect(synth.handlers.length).toBeGreaterThan(0);

      const isa = generateIsa({
        seed,
        architecture,
        opcodeShuffle: true,
        synthesizedHandlers: synth.handlers,
      });
      const bytecode = encodeVmProgram(synth.functions, isa);
      const emitted = emitVmInterpreter({
        isa,
        seed,
        decoyDomain: architecture === 'stack' ? 'accounting' : 'telemetry',
        poisonInterpreter: true,
        stealth: true,
      });

      // Verify stealth properties: zero DataView, zero __mirage* symbols
      expect(emitted.code).not.toContain('DataView');
      expect(emitted.code).not.toContain('__mirage');

      const vm = instantiateVm(emitted);

      // Must throw before hydrate()
      expect(() => vm.exec(0, [])).toThrow(/State not initialized/);

      const bcCopy = new Uint8Array(bytecode);
      vm.hydrate(bcCopy);
      // Decrypted buffer must be zeroed immediately after hydration
      expect(bcCopy.every((b) => b === 0)).toBe(true);

      // 0. aabb-collision (horizontal & vertical bounce + non-collision)
      {
        const a1 = new Float32Array([0, 0, 5, 0, 10, 10]);
        const a2 = new Float32Array(a1);
        const w = new Float32Array([8, 0, 0, 0, 10, 10]);
        expect(vm.exec(0, [a2, w, 0.5])).toBe(resolveBounceCollision(a1, w, 0.5));
        expect(Array.from(a2)).toEqual(Array.from(a1));

        const miss1 = new Float32Array([0, 0, 1, 1, 5, 5]);
        const miss2 = new Float32Array(miss1);
        const farWall = new Float32Array([50, 50, 0, 0, 5, 5]);
        expect(vm.exec(0, [miss2, farWall, 0.8])).toBe(resolveBounceCollision(miss1, farWall, 0.8));
      }

      // 1. astar-pathfinder
      {
        const grid = new Uint8Array([
          0, 0, 0, 0, 0,
          1, 1, 1, 1, 0,
          0, 0, 0, 0, 0,
          0, 1, 1, 1, 1,
          0, 0, 0, 0, 0,
        ]);
        expect(vm.exec(1, [grid, 5, 5, 0, 0, 4, 4])).toBe(findNextPathStep(grid, 5, 5, 0, 0, 4, 4));
        expect(vm.exec(1, [grid, 5, 5, 0, 0, 0, 1])).toBe(-1);
      }

      // 2. match3-validator (valid swap + invalid swap revert)
      {
        const b1 = new Uint8Array([1, 2, 1, 1, 3, 1, 4, 5, 2, 3, 2, 4]);
        const b2 = new Uint8Array(b1);
        expect(vm.exec(2, [b2, 4, 3, 1, 0, 1, 1])).toBe(evaluateMatch3Swap(b1, 4, 3, 1, 0, 1, 1));
        expect(Array.from(b2)).toEqual(Array.from(b1));

        const inv1 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        const inv2 = new Uint8Array(inv1);
        expect(vm.exec(2, [inv2, 3, 3, 0, 0, 1, 0])).toBe(evaluateMatch3Swap(inv1, 3, 3, 0, 0, 1, 0));
        expect(Array.from(inv2)).toEqual(Array.from(inv1));
      }

      // 3. anticheat-checksum (full uint32 precision)
      {
        const state = new Uint32Array([0xdeadbeef, 0x12345678, 0xffffffff, 0x80000001, 42]);
        expect(vm.exec(3, [state, 0xabcdef01, 3])).toBe(computeStateChecksum(state, 0xabcdef01, 3));
      }

      // 4. dynamic-pricing
      {
        expect(vm.exec(4, [1999, 60, 3, 95, 0b111])).toBe(
          calculateDynamicPrice(1999, 60, 3, 95, 0b111)
        );
        expect(vm.exec(4, [500, 1, 0, 10, 0])).toBe(calculateDynamicPrice(500, 1, 0, 10, 0));
        expect(vm.exec(4, [0, 10, 2, 50, 1])).toBe(0);
      }

      // 5. level-generator
      {
        const m1 = new Uint8Array(24 * 24);
        const m2 = new Uint8Array(24 * 24);
        expect(vm.exec(5, [m2, 24, 24, 987654321, 6])).toBe(
          generateProceduralLevel(m1, 24, 24, 987654321, 6)
        );
        expect(Array.from(m2)).toEqual(Array.from(m1));
      }
    }
  });

  test('masks numeric constants in bytecode (no plaintext FNV-1a prime bytes) and is strictly deterministic', () => {
    const fn = compileFunctionToIr(loadAndParseExportedFn('anticheat-checksum.ts'));
    const isa1 = generateIsa({ seed: 'det-vm-42', architecture: 'random', opcodeShuffle: true });
    const isa2 = generateIsa({ seed: 'det-vm-42', architecture: 'random', opcodeShuffle: true });

    const bc1 = encodeVmProgram([fn], isa1);
    const bc2 = encodeVmProgram([fn], isa2);
    expect(bc1).toEqual(bc2);

    const em1 = emitVmInterpreter({ isa: isa1, seed: 'det-vm-42', decoyDomain: 'auth' });
    const em2 = emitVmInterpreter({ isa: isa2, seed: 'det-vm-42', decoyDomain: 'auth' });
    expect(em1.code).toBe(em2.code);

    // Check that float64 big-endian bytes of 0x811c9dc5 (2166136261) do NOT appear verbatim in bc1
    const probe = new Uint8Array(8);
    new DataView(probe.buffer).setFloat64(0, 0x811c9dc5, false);
    let foundPlain = false;
    for (let i = 0; i <= bc1.length - 8; i++) {
      let match = true;
      for (let j = 0; j < 8; j++) {
        if (bc1[i + j] !== probe[j]) {
          match = false;
          break;
        }
      }
      if (match) foundPlain = true;
    }
    expect(foundPlain).toBe(false);
  });

  test('fails closed with VmUnsupportedNodeError on unsupported AST constructs', () => {
    const parseFn = (src: string) => {
      const ast = parse(src, { sourceType: 'module', plugins: ['typescript'] });
      return ast.program.body[0] as t.FunctionDeclaration;
    };

    expect(() => compileFunctionToIr(parseFn('async function f() { return 1; }'))).toThrow(
      VmUnsupportedNodeError
    );
    expect(() =>
      compileFunctionToIr(parseFn('function f() { try { return 1; } catch (e) { return 0; } }'))
    ).toThrow(VmUnsupportedNodeError);
    expect(() =>
      compileFunctionToIr(parseFn('function f(x: number) { return eval("x"); }'))
    ).toThrow(VmUnsupportedNodeError);
  });

  test('end-to-end Carrier PNG + ChaCha20-Poly1305 AEAD + Polymorphic Micro-VM hydration', async () => {
    const compiled = CORPUS_FILES.map((file) => compileFunctionToIr(loadAndParseExportedFn(file)));
    const seed = 'full-l2-e2e-seed';
    const isa = generateIsa({ seed, architecture: 'register', opcodeShuffle: true });
    const bytecode = encodeVmProgram(compiled, isa);
    const emitted = emitVmInterpreter({ isa, seed, decoyDomain: 'dom-layout' });

    const basePng = await createSyntheticCarrierPng(128, 128, 'e2e-carrier', 0.2);
    const packed = await packCarrierPng(basePng, bytecode, { seed });

    const rt = createMirageRuntime(seed);
    const extractedBytecode = await rt.initMirage(packed.pngBytes);

    const vm = instantiateVm(emitted);
    vm.hydrate(extractedBytecode);

    const state = new Uint32Array([11, 22, 33, 44]);
    expect(vm.exec(3, [state, 999, 2])).toBe(computeStateChecksum(state, 999, 2));
    expect(vm.exec(4, [1500, 25, 2, 85, 0b011])).toBe(calculateDynamicPrice(1500, 25, 2, 85, 0b011));
  });
});
