import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { protectCode, poisonCode, applyLevel1Code, compileFunctionToIr, generateIsa, encodeVmProgram, emitVmInterpreter } from '../src';
import { parse } from '@babel/parser';
import * as t from '@babel/types';

describe('Real-World Readiness (Lumina3D Patterns: Classes, File Pragmas, Math.clz32, Browser Runtime)', () => {
  test('protects ES6 ClassDeclaration methods via file-level pragma with exact parity', () => {
    const prngSrc = `
      /* @protect:file:level2(poison) */
      export class PRNG {
        constructor(seed = 42) {
          this.seed = typeof seed === 'string' ? PRNG.hashString(seed) : (seed >>> 0);
          this.state = this.seed || 0x9e3779b9;
        }
        static hashString(str) {
          let h = 2166136261 >>> 0;
          for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619);
          }
          return h >>> 0;
        }
        next() {
          let t = (this.state += 0x6d2b79f5);
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        }
      }
    `;

    const { code, mapping } = poisonCode(prngSrc, {
      decoyDomain: 'dom-layout',
      seed: 'lumina-prng-seed',
      algebraicCamouflage: true,
    });

    // Public class/method names preserved; internal locals poisoned
    expect(code).toContain('export class PRNG');
    expect(code).toContain('static hashString(');
    expect(code).toContain('next()');
    expect(mapping).toHaveProperty('h');
    expect(mapping).toHaveProperty('t');

    const OrigClass = new Function(
      `${prngSrc.replace('export class PRNG', 'class PRNG')}\nreturn PRNG;`
    )();
    const PoisClass = new Function(
      `${code.replace('export class PRNG', 'class PRNG')}\nreturn PRNG;`
    )();

    const r1 = new OrigClass('daily-2026-12-16');
    const r2 = new PoisClass('daily-2026-12-16');
    expect(r2.seed).toBe(r1.seed);
    for (let i = 0; i < 10; i++) {
      expect(r2.next()).toBe(r1.next());
    }
  });

  test('protects exported arrow functions via Level 1', () => {
    const src = `
      /* @protect:level1 */
      export const computeBonus = (score, label) => {
        const tag = "BONUS-" + label;
        return score > 10 ? tag : "NONE";
      };
    `;
    const { code } = applyLevel1Code(src, { seed: 'arrow-l1' });
    expect(code).not.toContain('"BONUS-"');
    expect(code).not.toContain('"NONE"');

    const fn = new Function(`${code.replace('export const ', 'const ')}\nreturn computeBonus;`)();
    expect(fn(20, 'X')).toBe('BONUS-X');
    expect(fn(5, 'X')).toBe('NONE');
  });

  test('Micro-VM supports Math.clz32, sin, cos, acos, round, pow used in Lumina3D', () => {
    const src = `
      function trailingZerosAndTrig(x, angle) {
        const tz = Math.clz32(x & -x) ^ 31;
        const s = Math.sin(angle) + Math.cos(angle);
        return Math.round(Math.pow(2, tz) + s * 10);
      }
    `;
    const ast = parse(src, { sourceType: 'module' });
    const ir = compileFunctionToIr(ast.program.body[0] as t.FunctionDeclaration);
    const isa = generateIsa({ seed: 'math-ext', architecture: 'stack', opcodeShuffle: true });
    const bc = encodeVmProgram([ir], isa);
    const em = emitVmInterpreter({ isa, seed: 'math-ext', stealth: true });

    const vm = new Function(`${em.code}\nreturn { h: ${em.hydrateFnName}, e: ${em.execFnName} };`)();
    vm.h(bc);

    const native = new Function(`${src}\nreturn trailingZerosAndTrig;`)();
    expect(vm.e(0, [24, 0.75])).toBe(native(24, 0.75));
    expect(vm.e(0, [16, 1.2])).toBe(native(16, 1.2));
  });

  test('hybrid protection on real Lumina3D GF2Solver.js preserves exact solver parity', async () => {
    const gf2Path = 'E:\\Personal\\Lumina3D\\src\\graph\\GF2Solver.js';
    if (!existsSync(gf2Path)) return; // Skip cleanly on machines without Lumina3D

    const raw = readFileSync(gf2Path, 'utf-8');
    // Annotate pure bitwise kernel `popcount32` for VM and `solveGF2` for Semantic Poisoning
    const annotated = raw
      .replace('function popcount32(x)', '/* @protect:level2(poison, vm) */\nfunction popcount32(x)')
      .replace('export function solveGF2(', '/* @protect:level2(poison) */\nexport function solveGF2(');

    const res = await protectCode(annotated, {
      inputPath: 'GF2Solver.js',
      outputPath: 'GF2Solver.js',
      config: {
        seed: 'lumina-gf2-test',
        level2: {
          poison: { enabled: true, decoyDomain: 'accounting', renameExports: false },
          carrier: { enabled: false },
          vm: { enabled: true, architecture: 'register', opcodeShuffle: true },
        },
      },
    });

    expect(res.modified).toBe(true);
    expect(res.manifest.files[0].vmFunctions).toEqual(['popcount32']);

    // Load both original and protected solveGF2 and verify parity on a 4-node Lights-Out graph
    const origSolve = new Function(
      `${raw.replace(/export\s+function\s+/g, 'function ')}\nreturn solveGF2;`
    )();
    const protSolve = new Function(
      `${res.code.replace(/export\s+function\s+/g, 'function ')}\nreturn solveGF2;`
    )();

    const nodes = [
      { id: 0, active: true, type: 'normal', counter: 0, clickable: true },
      { id: 1, active: true, type: 'normal', counter: 0, clickable: true },
      { id: 2, active: true, type: 'volatile', counter: 2, clickable: true },
      { id: 3, active: true, type: 'normal', counter: 0, clickable: true },
    ];
    const connections = new Map([
      [0, [1]],
      [1, [0, 2]],
      [2, [1, 3]],
      [3, [2]],
    ]);
    const states = [0, 0, 1, 0];

    expect(protSolve(nodes, states, connections)).toEqual(origSolve(nodes, states, connections));
  });
});
