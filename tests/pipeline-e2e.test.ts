import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  protectCode,
  mirageVitePlugin,
  miragePlugin,
  VmUnsupportedNodeError,
  createSyntheticCarrierPng,
} from '../src';
import { runCli } from '../src/cli';
import { CORPUS_SPECS, evaluateExecutableParityOracle } from '../benchmarks/lib/scorer';
import { resolveBounceCollision } from '../benchmarks/corpus/aabb-collision';

describe('Phase 4: Unified Pipeline, Plugins, CLI & Benchmark Oracle E2E', () => {
  test('zero-overhead passthrough on unannotated source files', async () => {
    const src = `export function hotLoop(x: number): number { return x * 2; }`;
    const res = await protectCode(src, { outputPath: 'hot.js' });
    expect(res.modified).toBe(false);
    expect(res.code).toContain('export function hotLoop(x)');
    expect(res.code).not.toContain(': number');
  });

  test('fail-closed VM by default vs opt-in warn fallback recorded in DebugManifest', async () => {
    const unsupportedSrc = `
      /* @protect:level2(vm) */
      export function withTry(x: number): number {
        try { return x + 1; } catch { return 0; }
      }
    `;

    // Default fail-closed
    await expect(protectCode(unsupportedSrc, { config: { seed: 'fc-1' } })).rejects.toThrow(
      VmUnsupportedNodeError
    );

    // Opt-in warn fallback
    const res = await protectCode(unsupportedSrc, {
      inputPath: 'withTry.ts',
      outputPath: 'withTry.js',
      config: {
        seed: 'fc-1',
        level2: { vm: { onUnsupported: 'warn' } },
      },
    });
    expect(res.modified).toBe(true);
    expect(res.manifest.fallbacks.length).toBe(1);
    expect(res.manifest.fallbacks[0].functionName).toBe('withTry');
    expect(res.manifest.fallbacks[0].fallbackApplied).toBe('poison+level1');
  });

  test('full Level 2 (poison, carrier, vm) emits runnable JS + carrier PNG with initMirage() parity', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mirage-e2e-'));
    try {
      const aabbSrc = readFileSync(
        new URL('../benchmarks/corpus/aabb-collision.ts', import.meta.url),
        'utf-8'
      ).replace('/* @protect:level2(poison) */', '/* @protect:level2(poison, carrier, vm) */');

      const basePng = await createSyntheticCarrierPng(96, 96, 'e2e-png', 0.25);
      const runtimeUrl = pathToFileURL(resolve('src/runtime/carrier-loader.ts')).href;

      const res = await protectCode(aabbSrc, {
        inputPath: 'aabb-collision.ts',
        outputPath: join(tmpDir, 'aabb.mjs'),
        carrierInputPng: basePng,
        runtimeImportSpecifier: runtimeUrl,
        config: {
          seed: 'e2e-carrier-vm-seed',
          level2: {
            carrier: { enabled: true },
            vm: { enabled: true, architecture: 'register', opcodeShuffle: true },
            poison: { enabled: true, decoyDomain: 'auth' },
          },
        },
      });

      expect(res.carrierPng).toBeDefined();
      expect(res.manifest.isa?.architecture).toBe('register');
      expect(res.manifest.carrier?.payloadBytes).toBeGreaterThan(0);

      const outJsPath = join(tmpDir, 'aabb.mjs');
      const outPngPath = join(tmpDir, 'aabb.mirage.png');
      writeFileSync(outJsPath, res.code, 'utf-8');
      writeFileSync(outPngPath, res.carrierPng!);

      const mod = await import(pathToFileURL(outJsPath).href);
      // Pre-init call must throw before initMirage
      expect(() =>
        mod.resolveBounceCollision(new Float32Array(6), new Float32Array(6), 0.5)
      ).toThrow(/State not initialized/);

      // Hydrate via initMirage(carrierPng) — must NOT leak decrypted bytecode back to caller
      const initRet = await mod.initMirage(outPngPath);
      expect(initRet).toBeUndefined();

      const p1 = new Float32Array([0, 0, 5, 0, 10, 10]);
      const p2 = new Float32Array(p1);
      const w = new Float32Array([8, 0, 0, 0, 10, 10]);
      expect(mod.resolveBounceCollision(p2, w, 0.5)).toBe(resolveBounceCollision(p1, w, 0.5));
      expect(Array.from(p2)).toEqual(Array.from(p1));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Vite plugin configures assetsInlineLimit: 0, transforms @protect files, and emits *.mirage.png', async () => {
    const emittedAssets: Array<{ fileName: string; source: Uint8Array }> = [];
    const plugin = mirageVitePlugin({
      seed: 'vite-seed-1',
      level2: { carrier: { enabled: true }, vm: { enabled: true } },
    });

    expect(plugin.apply).toBe('build');
    expect(plugin.config().build.assetsInlineLimit).toBe(0);

    const src = `
      /* @protect:level2(poison, carrier, vm) */
      export function addNumbers(a: number, b: number): number { return a + b; }
    `;
    const out = await plugin.transform.call(
      {
        emitFile(asset) {
          emittedAssets.push({ fileName: asset.fileName, source: asset.source });
          return asset.fileName;
        },
      },
      src,
      '/project/src/math.ts'
    );

    expect(out).not.toBeNull();
    expect(out!.code).toContain('initMirage');
    expect(emittedAssets.length).toBe(1);
    expect(emittedAssets[0].fileName).toBe('assets/math.mirage.png');
  });

  test('Bun plugin transforms annotated modules during Bun.build', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mirage-bun-plugin-'));
    try {
      const entry = join(tmpDir, 'entry.ts');
      writeFileSync(
        entry,
        `/* @protect:level2(poison, vm) */\nexport function triple(n: number): number { return n * 3; }\n`,
        'utf-8'
      );

      const buildRes = await Bun.build({
        entrypoints: [entry],
        outdir: join(tmpDir, 'dist'),
        plugins: [
          miragePlugin({
            seed: 'bun-build-seed',
            level2: { carrier: { enabled: false }, vm: { enabled: true } },
          }),
        ],
      });

      expect(buildRes.success).toBe(true);
      const builtPath = join(tmpDir, 'dist', 'entry.js');
      const mod = await import(pathToFileURL(builtPath).href);
      expect(mod.triple(14)).toBe(42);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CLI `protect` and offline `bench` execute cleanly and write outputs + reports', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'mirage-cli-'));
    try {
      const outJs = join(tmpDir, 'pricing.js');
      const manifestPath = join(tmpDir, 'manifest.json');
      const reportBase = join(tmpDir, 'bench-report');

      const code1 = await runCli([
        'protect',
        'benchmarks/corpus/dynamic-pricing.ts',
        '--out',
        outJs,
        '--seed',
        'cli-seed-1',
        '--domain',
        'telemetry',
        '--manifest',
        manifestPath,
      ]);
      expect(code1).toBe(0);
      expect(existsSync(outJs)).toBe(true);
      expect(existsSync(manifestPath)).toBe(true);

      // Dry-run bench across tier 3 for 1 corpus item (no API keys required)
      const prevBaseUrl = process.env.LLM_BASE_URL;
      delete process.env.LLM_BASE_URL;
      try {
        const code2 = await runCli([
          'bench',
          'aabb-collision',
          '--tier',
          '3',
          '--models',
          'local',
          '--report',
          reportBase,
        ]);
        expect(code2).toBe(0);
        expect(existsSync(`${reportBase}.json`)).toBe(true);
        expect(existsSync(`${reportBase}.md`)).toBe(true);
      } finally {
        if (prevBaseUrl !== undefined) process.env.LLM_BASE_URL = prevBaseUrl;
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Benchmark executable parity oracle accurately distinguishes valid vs broken reconstructions', () => {
    const aabbSpec = CORPUS_SPECS.find((c) => c.id === 'aabb-collision')!;
    const aabbSrc = readFileSync(
      new URL('../benchmarks/corpus/aabb-collision.ts', import.meta.url),
      'utf-8'
    );

    const validResponse = `Here is the reconstructed function:\n\`\`\`ts\n${aabbSrc}\n\`\`\``;
    const brokenResponse = `\`\`\`js\nfunction fake(a, b, r) { return false; }\n\`\`\``;

    expect(evaluateExecutableParityOracle(validResponse, aabbSpec).passed).toBe(true);
    expect(evaluateExecutableParityOracle(brokenResponse, aabbSpec).passed).toBe(false);
  });

  test('VM wrapper poisons parameter names and renames exported wrapper when renameExports: true', async () => {
    const aabbSrc = readFileSync(
      new URL('../benchmarks/corpus/aabb-collision.ts', import.meta.url),
      'utf-8'
    ).replace('/* @protect:level2(poison) */', '/* @protect:level2(poison, carrier, vm) */');

    const res = await protectCode(aabbSrc, {
      inputPath: 'aabb-collision.ts',
      outputPath: 'aabb.js',
      config: {
        seed: 'wrapper-leak-fix',
        level2: {
          carrier: { enabled: true },
          vm: { enabled: true, architecture: 'register', opcodeShuffle: true },
          poison: { enabled: true, decoyDomain: 'accounting', renameExports: true },
        },
      },
    });

    expect(res.code).not.toContain('resolveBounceCollision');
    expect(res.code).not.toContain('player');
    expect(res.code).not.toContain('wall');
    expect(res.code).not.toContain('restitution');
    // Verify stealth hardening: no DataView, no labeled key props, no __mirage* symbols
    expect(res.code).not.toContain('DataView');
    expect(res.code).not.toContain('headerNonce');
    expect(res.code).not.toContain('payloadNonce');
    expect(res.code).not.toContain('scatterKey');
    expect(res.code).not.toContain('__mirageExec');
    expect(res.code).not.toContain('__mirageHydrate');
    expect(res.manifest.files[0].symbolMap).toHaveProperty('resolveBounceCollision');
    expect(res.manifest.files[0].symbolMap).toHaveProperty('player');
  });
});
