import { writeFile, mkdir } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import { resolveConfig, type DeepPartial, type MirageConfig } from '../config';
import { protectCode } from '../core/pipeline';
import type { DebugManifest } from '../core/manifest';

export interface VitePluginContext {
  emitFile?: (asset: { type: 'asset'; fileName: string; source: Uint8Array }) => string;
}

export interface MirageVitePlugin {
  name: string;
  apply: 'build';
  enforce: 'pre';
  config(): { build: { assetsInlineLimit: number } };
  transform(
    this: VitePluginContext,
    code: string,
    id: string
  ): Promise<{ code: string; map: null } | null>;
  closeBundle(): Promise<void>;
}

/**
 * Vite build plugin (`@mirage/protect/vite`).
 * Operates strictly during production builds (`apply: 'build'`), forces `assetsInlineLimit: 0`
 * to protect `*.mirage.png` LSB carriers, and writes the private debug manifest on `closeBundle`.
 */
export function mirageVitePlugin(userConfig: DeepPartial<MirageConfig> = {}): MirageVitePlugin {
  const cfg = resolveConfig(userConfig);
  const collectedManifests: DebugManifest[] = [];

  return {
    name: '@mirage/protect',
    apply: 'build',
    enforce: 'pre',

    config() {
      return {
        build: {
          assetsInlineLimit: 0,
        },
      };
    },

    async transform(this: VitePluginContext, code: string, id: string) {
      if (id.includes('node_modules')) return null;
      if (!/\.(?:ts|mts|js|mjs)$/i.test(id)) return null;
      if (!code.includes('@protect')) return null;

      const outputPath = id.replace(/\.(?:ts|mts)$/i, '.js');
      const stem = basename(id, extname(id));
      const assetFileName = cfg.level2.carrier.outputPath
        ? basename(cfg.level2.carrier.outputPath)
        : `assets/${stem}.mirage.png`;

      const result = await protectCode(code, {
        inputPath: id,
        outputPath,
        config: cfg,
        defaultCarrierUrl: `./${assetFileName}`,
      });

      if (!result.modified) return null;

      collectedManifests.push(result.manifest);

      if (result.carrierPng && this.emitFile) {
        this.emitFile({
          type: 'asset',
          fileName: assetFileName,
          source: result.carrierPng,
        });
      }

      return {
        code: result.code,
        map: null,
      };
    },

    async closeBundle() {
      if (!cfg.manifestPath || collectedManifests.length === 0) return;
      const merged: DebugManifest = {
        version: '1.0.0',
        seed: cfg.seed,
        generatedAt: new Date().toISOString(),
        files: collectedManifests.flatMap((m) => m.files),
        isa: collectedManifests.find((m) => m.isa)?.isa,
        carrier: collectedManifests.find((m) => m.carrier)?.carrier,
        fallbacks: collectedManifests.flatMap((m) => m.fallbacks),
      };
      await mkdir(dirname(cfg.manifestPath), { recursive: true });
      await writeFile(cfg.manifestPath, JSON.stringify(merged, null, 2), 'utf-8');
    },
  };
}

export default mirageVitePlugin;
