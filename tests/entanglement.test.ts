import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { entangleStateCode, stripTypeScript } from '../src';
import { resolveBounceCollision } from '../benchmarks/corpus/aabb-collision';
import { computeStateChecksum } from '../benchmarks/corpus/anticheat-checksum';
import { calculateDynamicPrice } from '../benchmarks/corpus/dynamic-pricing';
import { generateProceduralLevel } from '../benchmarks/corpus/level-generator';

function compileExportedFn<T extends Function>(tsSource: string): T {
  const js = stripTypeScript(tsSource);
  const nameMatch = js.match(/export\s+function\s+([A-Za-z0-9_$]+)/);
  if (!nameMatch) throw new Error('No exported function found');
  const runnable = js.replace(/export\s+function\s+([A-Za-z0-9_$]+)/, 'function $1');
  return new Function(`${runnable}\nreturn ${nameMatch[1]};`)() as T;
}

function loadCorpus(file: string): string {
  return readFileSync(new URL(`../benchmarks/corpus/${file}`, import.meta.url), 'utf-8');
}

describe('Phase 3: Re-Entrant Float64Array State Entanglement', () => {
  test('uses Float64Array (lossless uint32 precision) and try/finally frame teardown', () => {
    const src = loadCorpus('anticheat-checksum.ts');
    const { code, entangledFunctions, totalSlotsAllocated } = entangleStateCode(src, {
      seed: 'entangle-seed-1',
      forceAllFunctions: true,
    });

    expect(entangledFunctions).toEqual(['computeStateChecksum']);
    expect(totalSlotsAllocated).toBeGreaterThan(0);
    expect(code).toContain('new Float64Array');
    expect(code).not.toContain('new Float32Array');
    expect(code).toContain('finally');

    const entangledFn = compileExportedFn<typeof computeStateChecksum>(code);
    const state = new Uint32Array([0xdeadbeef, 0xffffffff, 0x811c9dc5, 0x7fffffff]);
    expect(entangledFn(state, 0xabcdef01, 4)).toBe(computeStateChecksum(state, 0xabcdef01, 4));
  });

  test('is 100% re-entrant and recursion-safe (nested frames do not clobber outer locals)', () => {
    const recursiveSrc = `
      /* @protect:level2(entangle) */
      export function fib(n: number): number {
        if (n <= 1) return n;
        const a: number = fib(n - 1);
        const b: number = fib(n - 2);
        return a + b;
      }
    `;

    const { code } = entangleStateCode(recursiveSrc, { seed: 'rec-seed' });
    const fib = compileExportedFn<(n: number) => number>(code);

    expect(fib(0)).toBe(0);
    expect(fib(1)).toBe(1);
    expect(fib(10)).toBe(55);
    expect(fib(15)).toBe(610);
  });

  test('preserves exact parity on corpus algorithms and is deterministic', () => {
    const a1 = entangleStateCode(loadCorpus('dynamic-pricing.ts'), {
      seed: 'det-ent',
      forceAllFunctions: true,
    });
    const a2 = entangleStateCode(loadCorpus('dynamic-pricing.ts'), {
      seed: 'det-ent',
      forceAllFunctions: true,
    });
    expect(a1.code).toBe(a2.code);

    const priceFn = compileExportedFn<typeof calculateDynamicPrice>(a1.code);
    expect(priceFn(1999, 60, 3, 95, 0b111)).toBe(calculateDynamicPrice(1999, 60, 3, 95, 0b111));

    const aabbFn = compileExportedFn<typeof resolveBounceCollision>(
      entangleStateCode(loadCorpus('aabb-collision.ts'), {
        seed: 'aabb-ent',
        forceAllFunctions: true,
      }).code
    );
    const p1 = new Float32Array([0, 0, 5, 0, 10, 10]);
    const p2 = new Float32Array(p1);
    const w = new Float32Array([8, 0, 0, 0, 10, 10]);
    expect(aabbFn(p2, w, 0.5)).toBe(resolveBounceCollision(p1, w, 0.5));
    expect(Array.from(p2)).toEqual(Array.from(p1));

    const lvlFn = compileExportedFn<typeof generateProceduralLevel>(
      entangleStateCode(loadCorpus('level-generator.ts'), {
        seed: 'lvl-ent',
        forceAllFunctions: true,
      }).code
    );
    const m1 = new Uint8Array(20 * 20);
    const m2 = new Uint8Array(20 * 20);
    expect(lvlFn(m2, 20, 20, 123456, 5)).toBe(generateProceduralLevel(m1, 20, 20, 123456, 5));
    expect(Array.from(m2)).toEqual(Array.from(m1));
  });
});
