import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BunPlugin } from 'bun';
import { resolveConfig, type DeepPartial, type MirageConfig } from '../config';
import { protectCode } from '../core/pipeline';

export interface MirageBunPluginOptions extends DeepPartial<MirageConfig> {
  /** Override runtime import specifier for `createMirageRuntime`. */
  runtimeImportSpecifier?: string;
}

/**
 * Bun / esbuild-compatible plugin (`@mirage/protect/bun`).
 * Intercepts `onLoad` for TS/JS files containing `@protect` directives, transforms them
 * through `@mirage/protect`, and writes carrier PNGs and debug manifests when configured.
 */
export function miragePlugin(userConfig: MirageBunPluginOptions = {}): BunPlugin {
  const { runtimeImportSpecifier, ...rest } = userConfig;
  const cfg = resolveConfig(rest);

  return {
    name: '@mirage/protect',
    setup(build) {
      build.onLoad({ filter: /\.(?:ts|mts|js|mjs)$/ }, async (args) => {
        if (args.path.includes('node_modules')) return undefined;
        const source = await readFile(args.path, 'utf-8');
        if (!source.includes('@protect')) return undefined;

        const outputPath = args.path.replace(/\.(?:ts|mts)$/i, '.js');
        const result = await protectCode(source, {
          inputPath: args.path,
          outputPath,
          config: cfg,
          runtimeImportSpecifier,
        });

        if (!result.modified) return undefined;

        if (result.carrierPng && cfg.level2.carrier.outputPath) {
          await mkdir(dirname(cfg.level2.carrier.outputPath), { recursive: true });
          await writeFile(cfg.level2.carrier.outputPath, result.carrierPng);
        }

        if (cfg.manifestPath) {
          await mkdir(dirname(cfg.manifestPath), { recursive: true });
          await writeFile(cfg.manifestPath, JSON.stringify(result.manifest, null, 2), 'utf-8');
        }

        return {
          contents: result.code,
          loader: 'js',
        };
      });
    },
  };
}

export default miragePlugin;
