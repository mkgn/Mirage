import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { applyLevel1Code, stripTypeScript } from '../src';
import { resolveBounceCollision } from '../benchmarks/corpus/aabb-collision';
import { findNextPathStep } from '../benchmarks/corpus/astar-pathfinder';
import { evaluateMatch3Swap } from '../benchmarks/corpus/match3-validator';
import { computeStateChecksum } from '../benchmarks/corpus/anticheat-checksum';
import { calculateDynamicPrice } from '../benchmarks/corpus/dynamic-pricing';
import { generateProceduralLevel } from '../benchmarks/corpus/level-generator';

function compileExportedFn<T extends Function>(tsSource: string): T {
  const js = stripTypeScript(tsSource);
  const runnable = js.replace(/export\s+function\s+([A-Za-z0-9_$]+)/, 'function $1');
  const nameMatch = js.match(/export\s+function\s+([A-Za-z0-9_$]+)/);
  if (!nameMatch) throw new Error('No exported function found');
  return new Function(`${runnable}\nreturn ${nameMatch[1]};`)() as T;
}

function loadCorpus(file: string): string {
  return readFileSync(new URL(`../benchmarks/corpus/${file}`, import.meta.url), 'utf-8');
}

describe('Phase 1: Level 1 Human Deterrence (src/transforms/level1-human.ts)', () => {
  test('extracts string literals into encoded pool, encodes hex ints, flattens CF, and mangles locals', () => {
    const src = `
      /* @protect:level1 */
      export function formatTierLabel(score: number): string {
        const prefix = "RANK-";
        const bonus = 42;
        if (score + bonus >= 100) {
          return prefix + "GOLD";
        }
        return prefix + "SILVER";
      }

      export function untouchedHotLoop(x: number): number {
        return x * 2;
      }
    `;

    const { code, mapping, transformedFunctions } = applyLevel1Code(src, { seed: 'l1-seed-1' });
    expect(transformedFunctions).toEqual(['formatTierLabel']);
    expect(code).not.toContain('"RANK-"');
    expect(code).not.toContain('"GOLD"');
    expect(code).not.toContain('"SILVER"');
    expect(code).toContain('0x2a'); // 42 in hex
    expect(code).toContain('switch'); // control-flow flattening
    expect(mapping).toHaveProperty('prefix');
    expect(mapping).toHaveProperty('bonus');
    // Unannotated function remains untouched
    expect(code).toContain('export function untouchedHotLoop(x: number): number');

    // Runtime parity check
    const js = stripTypeScript(code);
    const fn = new Function(
      `${js.replace(/export\s+function\s+/g, 'function ')}\nreturn { formatTierLabel, untouchedHotLoop };`
    )() as { formatTierLabel: (n: number) => string; untouchedHotLoop: (n: number) => number };

    expect(fn.formatTierLabel(60)).toBe('RANK-GOLD');
    expect(fn.formatTierLabel(10)).toBe('RANK-SILVER');
    expect(fn.untouchedHotLoop(21)).toBe(42);
  });

  test('is strictly deterministic with identical seeds', () => {
    const src = loadCorpus('dynamic-pricing.ts');
    const a = applyLevel1Code(src, { seed: 2026, forceAllFunctions: true });
    const b = applyLevel1Code(src, { seed: 2026, forceAllFunctions: true });
    expect(a.code).toBe(b.code);
    expect(a.mapping).toEqual(b.mapping);
  });

  test('preserves exact mathematical parity across all 6 corpus algorithms', () => {
    const seed = 'l1-corpus-parity';

    // 1. aabb-collision
    {
      const fn = compileExportedFn<typeof resolveBounceCollision>(
        applyLevel1Code(loadCorpus('aabb-collision.ts'), { seed, forceAllFunctions: true }).code
      );
      const a = new Float32Array([0, 0, 5, 0, 10, 10]);
      const b = new Float32Array(a);
      const w = new Float32Array([8, 0, 0, 0, 10, 10]);
      expect(fn(b, w, 0.5)).toBe(resolveBounceCollision(a, w, 0.5));
      expect(Array.from(b)).toEqual(Array.from(a));
    }

    // 2. astar-pathfinder
    {
      const fn = compileExportedFn<typeof findNextPathStep>(
        applyLevel1Code(loadCorpus('astar-pathfinder.ts'), { seed, forceAllFunctions: true }).code
      );
      const grid = new Uint8Array(25);
      grid[1] = 1;
      grid[6] = 1;
      expect(fn(grid, 5, 5, 0, 0, 4, 4)).toBe(findNextPathStep(grid, 5, 5, 0, 0, 4, 4));
    }

    // 3. match3-validator
    {
      const fn = compileExportedFn<typeof evaluateMatch3Swap>(
        applyLevel1Code(loadCorpus('match3-validator.ts'), { seed, forceAllFunctions: true }).code
      );
      const b1 = new Uint8Array([1, 2, 1, 1, 3, 1, 4, 5, 2, 3, 2, 4]);
      const b2 = new Uint8Array(b1);
      expect(fn(b2, 4, 3, 1, 0, 1, 1)).toBe(evaluateMatch3Swap(b1, 4, 3, 1, 0, 1, 1));
      expect(Array.from(b2)).toEqual(Array.from(b1));
    }

    // 4. anticheat-checksum
    {
      const fn = compileExportedFn<typeof computeStateChecksum>(
        applyLevel1Code(loadCorpus('anticheat-checksum.ts'), { seed, forceAllFunctions: true }).code
      );
      const state = new Uint32Array([1, 2, 3, 0x80000000]);
      expect(fn(state, 12345, 2)).toBe(computeStateChecksum(state, 12345, 2));
    }

    // 5. dynamic-pricing
    {
      const fn = compileExportedFn<typeof calculateDynamicPrice>(
        applyLevel1Code(loadCorpus('dynamic-pricing.ts'), { seed, forceAllFunctions: true }).code
      );
      expect(fn(2500, 120, 2, 90, 0b101)).toBe(calculateDynamicPrice(2500, 120, 2, 90, 0b101));
    }

    // 6. level-generator
    {
      const fn = compileExportedFn<typeof generateProceduralLevel>(
        applyLevel1Code(loadCorpus('level-generator.ts'), { seed, forceAllFunctions: true }).code
      );
      const m1 = new Uint8Array(20 * 20);
      const m2 = new Uint8Array(20 * 20);
      expect(fn(m2, 20, 20, 424242, 5)).toBe(generateProceduralLevel(m1, 20, 20, 424242, 5));
      expect(Array.from(m2)).toEqual(Array.from(m1));
    }
  });
});
