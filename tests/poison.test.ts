import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  poisonCode,
  stripTypeScript,
  DECOY_DICTIONARIES,
  type DecoyDomain,
} from '../src';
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

describe('Phase 1: Semantic Poisoner (src/transforms/semantic-poisoner.ts)', () => {
  test('renames child block-scoped variables (if/for/while) and strips static globalThis tell', () => {
    const src = loadCorpus('astar-pathfinder.ts');
    const { code, mapping } = poisonCode(src, {
      decoyDomain: 'auth',
      seed: 'poison-scope-test',
    });

    // Block-scoped inner variables must be renamed!
    expect(mapping).toHaveProperty('tentativeG');
    expect(mapping).toHaveProperty('nIdx');
    expect(mapping).toHaveProperty('bestF');
    expect(code).not.toContain('tentativeG');
    expect(code).not.toContain('bestF');
    // Static typeof globalThis tell must not appear
    expect(code).not.toContain('typeof globalThis');
    // Dictionary-specific fallback (never hardcoded fiscalEntry_ under auth domain)
    expect(code).not.toContain('fiscalEntry_');
    // Exported function name preserved by default
    expect(code).toContain('export function findNextPathStep');
  });

  test('is strictly deterministic across identical seeds for all 4 decoy domains', () => {
    const src = loadCorpus('aabb-collision.ts');
    const domains = Object.keys(DECOY_DICTIONARIES) as DecoyDomain[];

    for (const domain of domains) {
      const a = poisonCode(src, { decoyDomain: domain, seed: 'det-seed-7', algebraicCamouflage: true });
      const b = poisonCode(src, { decoyDomain: domain, seed: 'det-seed-7', algebraicCamouflage: true });
      expect(a.code).toBe(b.code);
      expect(a.mapping).toEqual(b.mapping);
    }
  });

  test('algebraicCamouflage replaces Math.min/Math.max while preserving exact AABB physics parity', () => {
    const src = loadCorpus('aabb-collision.ts');
    const { code } = poisonCode(src, {
      decoyDomain: 'dom-layout',
      seed: 101,
      algebraicCamouflage: true,
    });

    expect(code).not.toContain('Math.min');
    expect(code).not.toContain('Math.max');

    const poisonedFn = compileExportedFn<typeof resolveBounceCollision>(code);

    const pOrig = new Float32Array([0, 0, 4, -2, 10, 10]);
    const pPois = new Float32Array(pOrig);
    const wall = new Float32Array([7, 0, 0, 0, 10, 10]);

    expect(poisonedFn(pPois, wall, 0.75)).toBe(resolveBounceCollision(pOrig, wall, 0.75));
    expect(Array.from(pPois)).toEqual(Array.from(pOrig));
  });

  test('algebraicCamouflage masks FNV-1a/MurmurHash3 magic constants while preserving uint32 parity', () => {
    const src = loadCorpus('anticheat-checksum.ts');
    const { code } = poisonCode(src, {
      decoyDomain: 'dom-layout',
      seed: 'mask-magic-42',
      algebraicCamouflage: true,
    });

    for (const leaked of ['811c9dc5', '2166136261', '01000193', 'cc9e2d51', '1b873593', '85ebca6b', 'c2b2ae35']) {
      expect(code.toLowerCase()).not.toContain(leaked);
    }

    const poisonedFn = compileExportedFn<typeof computeStateChecksum>(code);
    const state = new Uint32Array([0xdeadbeef, 0x12345678, 0xffffffff, 42]);
    expect(poisonedFn(state, 0xabcdef01, 3)).toBe(computeStateChecksum(state, 0xabcdef01, 3));
  });

  test('preserves exact mathematical parity across all 6 corpus algorithms and all 4 domains', () => {
    const domains: DecoyDomain[] = ['accounting', 'auth', 'dom-layout', 'telemetry'];

    for (let d = 0; d < domains.length; d++) {
      const domain = domains[d];
      const seed = `parity-${domain}-${d}`;

      // 1. aabb-collision
      {
        const fn = compileExportedFn<typeof resolveBounceCollision>(
          poisonCode(loadCorpus('aabb-collision.ts'), { decoyDomain: domain, seed }).code
        );
        const a = new Float32Array([2, 3, -5, 6, 8, 8]);
        const b = new Float32Array(a);
        const w = new Float32Array([2, 9, 0, 0, 8, 8]);
        expect(fn(b, w, 0.6)).toBe(resolveBounceCollision(a, w, 0.6));
        expect(Array.from(b)).toEqual(Array.from(a));
      }

      // 2. astar-pathfinder
      {
        const fn = compileExportedFn<typeof findNextPathStep>(
          poisonCode(loadCorpus('astar-pathfinder.ts'), { decoyDomain: domain, seed }).code
        );
        const grid = new Uint8Array([
          0, 0, 0, 0, 0,
          1, 1, 1, 1, 0,
          0, 0, 0, 0, 0,
          0, 1, 1, 1, 1,
          0, 0, 0, 0, 0,
        ]);
        expect(fn(grid, 5, 5, 0, 0, 4, 4)).toBe(findNextPathStep(grid, 5, 5, 0, 0, 4, 4));
        expect(fn(grid, 5, 5, 0, 0, 0, 1)).toBe(-1);
      }

      // 3. match3-validator
      {
        const fn = compileExportedFn<typeof evaluateMatch3Swap>(
          poisonCode(loadCorpus('match3-validator.ts'), { decoyDomain: domain, seed }).code
        );
        const b1 = new Uint8Array([
          1, 2, 1, 1,
          3, 1, 4, 5,
          2, 3, 2, 4,
        ]);
        const b2 = new Uint8Array(b1);
        expect(fn(b2, 4, 3, 1, 0, 1, 1)).toBe(evaluateMatch3Swap(b1, 4, 3, 1, 0, 1, 1));
        expect(Array.from(b2)).toEqual(Array.from(b1));
      }

      // 4. anticheat-checksum
      {
        const fn = compileExportedFn<typeof computeStateChecksum>(
          poisonCode(loadCorpus('anticheat-checksum.ts'), { decoyDomain: domain, seed }).code
        );
        const state = new Uint32Array([0xdeadbeef, 0x12345678, 0xffffffff, 42]);
        expect(fn(state, 0xabcdef01, 3)).toBe(computeStateChecksum(state, 0xabcdef01, 3));
      }

      // 5. dynamic-pricing
      {
        const fn = compileExportedFn<typeof calculateDynamicPrice>(
          poisonCode(loadCorpus('dynamic-pricing.ts'), { decoyDomain: domain, seed }).code
        );
        expect(fn(1999, 60, 3, 95, 0b111)).toBe(calculateDynamicPrice(1999, 60, 3, 95, 0b111));
        expect(fn(500, 1, 0, 10, 0)).toBe(calculateDynamicPrice(500, 1, 0, 10, 0));
      }

      // 6. level-generator
      {
        const fn = compileExportedFn<typeof generateProceduralLevel>(
          poisonCode(loadCorpus('level-generator.ts'), { decoyDomain: domain, seed }).code
        );
        const m1 = new Uint8Array(24 * 24);
        const m2 = new Uint8Array(24 * 24);
        expect(fn(m2, 24, 24, 987654321, 6)).toBe(generateProceduralLevel(m1, 24, 24, 987654321, 6));
        expect(Array.from(m2)).toEqual(Array.from(m1));
      }
    }
  });
});
