import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';
import {
  createPrng,
  hashString32,
  normalizeSeed,
  parseProtectComment,
  getProtectDirective,
  directiveHasModule,
  stripProtectComments,
  resolveConfig,
  shouldStripTypes,
  stripTypeScript,
  TsStripUnsupportedError,
  ManifestBuilder,
} from '../src';

describe('Phase 0: Deterministic PRNG (src/core/prng.ts)', () => {
  test('identical string and numeric seeds produce identical sequences', () => {
    const a = createPrng('mirage-seed-42');
    const b = createPrng('mirage-seed-42');
    const seqA = Array.from({ length: 16 }, () => a.nextUint32());
    const seqB = Array.from({ length: 16 }, () => b.nextUint32());
    expect(seqA).toEqual(seqB);

    const n1 = createPrng(1337);
    const n2 = createPrng(1337);
    expect(Array.from({ length: 8 }, () => n1.next())).toEqual(
      Array.from({ length: 8 }, () => n2.next())
    );
  });

  test('fork() creates independent deterministic child streams', () => {
    const root1 = createPrng('build-99');
    const root2 = createPrng('build-99');

    // Advance root1 before forking; child stream should still match root2's fork
    root1.nextUint32();
    root1.nextUint32();

    const vm1 = root1.fork('vm-isa');
    const vm2 = root2.fork('vm-isa');
    const poison = root2.fork('poison');

    const vmSeq1 = Array.from({ length: 10 }, () => vm1.nextUint32());
    const vmSeq2 = Array.from({ length: 10 }, () => vm2.nextUint32());
    const poisonSeq = Array.from({ length: 10 }, () => poison.nextUint32());

    expect(vmSeq1).toEqual(vmSeq2);
    expect(vmSeq1).not.toEqual(poisonSeq);
  });

  test('shuffle() is deterministic and does not mutate input array', () => {
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const s1 = createPrng(42).shuffle(input);
    const s2 = createPrng(42).shuffle(input);
    expect(s1).toEqual(s2);
    expect(input).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect([...s1].sort((x, y) => x - y)).toEqual(input);
  });

  test('normalizeSeed and hashString32 handle edge cases', () => {
    expect(normalizeSeed(42)).toEqual({ numeric: 42, raw: '42' });
    expect(normalizeSeed('abc').numeric).toBe(hashString32('abc'));
    expect(() => normalizeSeed(Number.NaN)).toThrow();
  });
});

describe('Phase 0: Directive Parser (src/core/directives.ts)', () => {
  test('parses level1, level2, module lists, and bare @protect', () => {
    expect(parseProtectComment(' @protect:level1 ')).toEqual({
      level: 1,
      modules: ['mangle', 'strings', 'deadcode'],
      raw: '@protect:level1',
    });

    expect(parseProtectComment(' @protect:level2(poison, vm, poison) ')).toEqual({
      level: 2,
      modules: ['poison', 'vm'],
      raw: '@protect:level2(poison, vm, poison)',
    });

    expect(parseProtectComment(' @protect ', 1)).toEqual({
      level: 1,
      modules: ['mangle', 'strings', 'deadcode'],
      raw: '@protect',
    });

    expect(parseProtectComment(' just a normal comment ')).toBeNull();
  });

  test('rejects unknown modules for the specified level', () => {
    expect(() => parseProtectComment('@protect:level1(vm)')).toThrow(/Invalid @protect:level1/);
    expect(() => parseProtectComment('@protect:level2(mangle)')).toThrow(/Invalid @protect:level2/);
  });

  test('getProtectDirective and stripProtectComments preserve unrelated comments', () => {
    const ast = parse(
      `
      // Keep this doc comment
      /* @protect:level2(poison, carrier) */
      export function foo(x: number) { return x + 1; }
      `,
      { sourceType: 'module', plugins: ['typescript'] }
    );
    const stmt = ast.program.body[0];
    const dir = getProtectDirective(stmt);
    expect(dir).not.toBeNull();
    expect(directiveHasModule(dir, 'poison')).toBe(true);
    expect(directiveHasModule(dir, 'carrier')).toBe(true);
    expect(directiveHasModule(dir, 'vm')).toBe(false);

    stripProtectComments(stmt);
    expect(stmt.leadingComments?.length).toBe(1);
    expect(stmt.leadingComments?.[0].value).toContain('Keep this doc comment');
  });
});

describe('Phase 0: Config Resolution (src/config.ts)', () => {
  test('resolves defaults with fail-closed VM onUnsupported="error"', () => {
    const cfg = resolveConfig();
    expect(cfg.defaultLevel).toBe(2);
    expect(cfg.level2.vm.onUnsupported).toBe('error');
    expect(cfg.level2.poison.preserveGlobals).toContain('Float64Array');
  });

  test('resolves seed="random" to a concrete seed and merges preserveGlobals', () => {
    const cfg = resolveConfig({
      seed: 'random',
      level2: { poison: { preserveGlobals: ['MyCustomGlobal'] } },
    });
    expect(cfg.seed).not.toBe('random');
    expect(typeof cfg.seed).toBe('string');
    expect(cfg.level2.poison.preserveGlobals).toContain('Math');
    expect(cfg.level2.poison.preserveGlobals).toContain('MyCustomGlobal');
  });

  test('shouldStripTypes follows output extension and explicit emitTypes override', () => {
    const autoCfg = resolveConfig();
    expect(shouldStripTypes('./dist/physics.js', autoCfg)).toBe(true);
    expect(shouldStripTypes('./dist/physics.mjs', autoCfg)).toBe(true);
    expect(shouldStripTypes('./dist/physics.ts', autoCfg)).toBe(false);
    expect(shouldStripTypes(undefined, autoCfg)).toBe(false);

    const forceKeep = resolveConfig({ emitTypes: true });
    expect(shouldStripTypes('./dist/physics.js', forceKeep)).toBe(false);

    const forceStrip = resolveConfig({ emitTypes: false });
    expect(shouldStripTypes('./dist/physics.ts', forceStrip)).toBe(true);
  });
});

describe('Phase 0: TypeScript Stripping (src/core/ts-strip.ts)', () => {
  test('strips aabb-collision.ts into valid plain ESNext JS with exact runtime parity', () => {
    const tsSource = readFileSync(
      new URL('../benchmarks/corpus/aabb-collision.ts', import.meta.url),
      'utf-8'
    );
    const jsOutput = stripTypeScript(tsSource);

    // Must parse strictly as plain JS (no 'typescript' plugin)
    expect(() => parse(jsOutput, { sourceType: 'module' })).not.toThrow();
    expect(jsOutput).not.toContain('Float32Array');
    expect(jsOutput).not.toContain(': number');
    expect(jsOutput).not.toContain(': boolean');

    // Execute stripped JS and verify bounce math
    const runnable = jsOutput.replace(/export\s+function\s+/, 'return function ');
    const fn = new Function(runnable)() as (
      player: Float32Array,
      wall: Float32Array,
      restitution: number
    ) => boolean;

    const player = new Float32Array([0, 0, 5, 0, 10, 10]);
    const wall = new Float32Array([8, 0, 0, 0, 10, 10]);
    const hit = fn(player, wall, 0.5);
    expect(hit).toBe(true);
    expect(player[0]).toBeCloseTo(-2, 5);
    expect(player[2]).toBeCloseTo(-2.5, 5);
  });

  test('strips import type, inline type specifiers, export type, as, satisfies, and non-null', () => {
    const ts = `
      import type { Foo } from './foo';
      import { type Bar, baz } from './bar';
      export type MyNum = number;
      interface Box { v: number; }
      export function run<T extends number>(x: T, y?: number): number {
        const b = ({ v: x } as Box) satisfies Box;
        return (b.v! + (y ?? baz())) as number;
      }
      export { type Box, baz };
    `;
    const js = stripTypeScript(ts);
    expect(() => parse(js, { sourceType: 'module' })).not.toThrow();
    expect(js).not.toContain('import type');
    expect(js).not.toContain('interface Box');
    expect(js).not.toContain('satisfies');
    expect(js).toContain("import { baz } from './bar'");
    expect(js).toContain('export { baz }');
  });

  test('throws TsStripUnsupportedError on enum, namespace, and parameter properties', () => {
    expect(() => stripTypeScript('enum Color { Red, Blue }')).toThrow(TsStripUnsupportedError);
    expect(() => stripTypeScript('namespace Foo { export const x = 1; }')).toThrow(
      TsStripUnsupportedError
    );
    expect(() =>
      stripTypeScript('class A { constructor(public x: number) {} }')
    ).toThrow(TsStripUnsupportedError);
  });
});

describe('Phase 0: Debug Manifest (src/core/manifest.ts)', () => {
  test('builds and serializes a structured DebugManifest', () => {
    const builder = new ManifestBuilder('seed-123', '2026-12-14T00:00:00.000Z');
    builder
      .addFile({
        inputPath: 'src/physics.ts',
        outputPath: 'dist/physics.js',
        symbolMap: { resolveBounceCollision: 'reconcileQuarterlyLedger' },
        vmFunctions: ['resolveBounceCollision'],
        entangledFunctions: [],
        level1Functions: [],
      })
      .addFallback({
        file: 'src/auth.ts',
        functionName: 'refreshSession',
        reason: 'AwaitExpression not supported in VM',
        line: 12,
        column: 4,
        fallbackApplied: 'poison+level1',
      });

    const manifest = builder.build();
    expect(manifest.version).toBe('1.0.0');
    expect(manifest.seed).toBe('seed-123');
    expect(manifest.files.length).toBe(1);
    expect(manifest.fallbacks.length).toBe(1);
    expect(JSON.parse(builder.toJSON())).toEqual(manifest);
  });
});
