import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SeedInput } from './core/prng';

export type DecoyDomain = 'accounting' | 'auth' | 'dom-layout' | 'telemetry';

export interface MirageConfig {
  defaultLevel: 1 | 2;
  /** 'random' generates a fresh build seed; fixed string/number yields deterministic builds. */
  seed: SeedInput;
  /** Preserve TypeScript annotations when true; auto-strip for .js/.mjs when undefined. */
  emitTypes?: boolean;
  /** Optional path to write the private debug manifest (never bundled into production). */
  manifestPath?: string;
  level1: {
    mangle: boolean;
    strings: boolean;
    deadcode: boolean;
    flattenControlFlow: boolean;
  };
  level2: {
    poison: {
      enabled: boolean;
      decoyDomain: DecoyDomain;
      injectDecoyComments: boolean;
      preserveGlobals: string[];
      renameExports: boolean;
    };
    carrier: {
      enabled: boolean;
      imagePath: string;
      outputPath: string;
      channelMask: 'rgb';
    };
    vm: {
      enabled: boolean;
      architecture: 'random' | 'stack' | 'register';
      opcodeShuffle: boolean;
      /** Fail-closed by default ('error'); opt-in 'warn' falls back to Semantic Poisoning + Level 1. */
      onUnsupported: 'error' | 'warn';
    };
    entangle: {
      enabled: boolean;
    };
  };
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U>
    ? Array<U>
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};

export const DEFAULT_PRESERVE_GLOBALS: readonly string[] = [
  'Math',
  'Number',
  'Boolean',
  'String',
  'Object',
  'Array',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'DataView',
  'ArrayBuffer',
  'Promise',
  'Error',
  'TypeError',
  'RangeError',
  'console',
  'window',
  'document',
  'globalThis',
  'self',
  'fetch',
  'URL',
  'DecompressionStream',
  'CompressionStream',
];

export const DEFAULT_MIRAGE_CONFIG: MirageConfig = {
  defaultLevel: 2,
  seed: 'mirage-default-seed',
  level1: {
    mangle: true,
    strings: true,
    deadcode: true,
    flattenControlFlow: true,
  },
  level2: {
    poison: {
      enabled: true,
      decoyDomain: 'accounting',
      injectDecoyComments: true,
      preserveGlobals: [...DEFAULT_PRESERVE_GLOBALS],
      renameExports: false,
    },
    carrier: {
      enabled: false,
      imagePath: '',
      outputPath: '',
      channelMask: 'rgb',
    },
    vm: {
      enabled: true,
      architecture: 'random',
      opcodeShuffle: true,
      onUnsupported: 'error',
    },
    entangle: {
      enabled: true,
    },
  },
};

/**
 * Merge a partial user configuration with `DEFAULT_MIRAGE_CONFIG`.
 * Resolves `seed: 'random'` into a fresh concrete seed string for deterministic downstream passes.
 */
export function resolveConfig(partial: DeepPartial<MirageConfig> = {}): MirageConfig {
  const rawSeed = partial.seed ?? DEFAULT_MIRAGE_CONFIG.seed;
  const resolvedSeed: SeedInput =
    rawSeed === 'random'
      ? `rand-${Date.now()}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`
      : rawSeed;

  const userGlobals = partial.level2?.poison?.preserveGlobals;
  const preserveGlobals = userGlobals
    ? Array.from(new Set([...DEFAULT_PRESERVE_GLOBALS, ...userGlobals]))
    : [...DEFAULT_PRESERVE_GLOBALS];

  return {
    defaultLevel: partial.defaultLevel ?? DEFAULT_MIRAGE_CONFIG.defaultLevel,
    seed: resolvedSeed,
    emitTypes: partial.emitTypes,
    manifestPath: partial.manifestPath,
    level1: {
      mangle: partial.level1?.mangle ?? DEFAULT_MIRAGE_CONFIG.level1.mangle,
      strings: partial.level1?.strings ?? DEFAULT_MIRAGE_CONFIG.level1.strings,
      deadcode: partial.level1?.deadcode ?? DEFAULT_MIRAGE_CONFIG.level1.deadcode,
      flattenControlFlow:
        partial.level1?.flattenControlFlow ?? DEFAULT_MIRAGE_CONFIG.level1.flattenControlFlow,
    },
    level2: {
      poison: {
        enabled: partial.level2?.poison?.enabled ?? DEFAULT_MIRAGE_CONFIG.level2.poison.enabled,
        decoyDomain:
          partial.level2?.poison?.decoyDomain ?? DEFAULT_MIRAGE_CONFIG.level2.poison.decoyDomain,
        injectDecoyComments:
          partial.level2?.poison?.injectDecoyComments ??
          DEFAULT_MIRAGE_CONFIG.level2.poison.injectDecoyComments,
        preserveGlobals,
        renameExports:
          partial.level2?.poison?.renameExports ??
          DEFAULT_MIRAGE_CONFIG.level2.poison.renameExports,
      },
      carrier: {
        enabled: partial.level2?.carrier?.enabled ?? DEFAULT_MIRAGE_CONFIG.level2.carrier.enabled,
        imagePath:
          partial.level2?.carrier?.imagePath ?? DEFAULT_MIRAGE_CONFIG.level2.carrier.imagePath,
        outputPath:
          partial.level2?.carrier?.outputPath ?? DEFAULT_MIRAGE_CONFIG.level2.carrier.outputPath,
        channelMask: 'rgb',
      },
      vm: {
        enabled: partial.level2?.vm?.enabled ?? DEFAULT_MIRAGE_CONFIG.level2.vm.enabled,
        architecture:
          partial.level2?.vm?.architecture ?? DEFAULT_MIRAGE_CONFIG.level2.vm.architecture,
        opcodeShuffle:
          partial.level2?.vm?.opcodeShuffle ?? DEFAULT_MIRAGE_CONFIG.level2.vm.opcodeShuffle,
        onUnsupported:
          partial.level2?.vm?.onUnsupported ?? DEFAULT_MIRAGE_CONFIG.level2.vm.onUnsupported,
      },
      entangle: {
        enabled: partial.level2?.entangle?.enabled ?? DEFAULT_MIRAGE_CONFIG.level2.entangle.enabled,
      },
    },
  };
}

/**
 * Determine whether TypeScript annotations should be stripped for a given output path and config.
 */
export function shouldStripTypes(outputPath: string | undefined, config: MirageConfig): boolean {
  if (typeof config.emitTypes === 'boolean') {
    return !config.emitTypes;
  }
  if (!outputPath) return false;
  return /\.(?:m?js|cjs)$/i.test(outputPath);
}

/**
 * Dynamically load a `mirage.config.ts` / `.js` file and resolve it against defaults.
 */
export async function loadMirageConfig(configPath: string): Promise<MirageConfig> {
  const absPath = resolve(configPath);
  const mod = await import(pathToFileURL(absPath).href);
  const exported: DeepPartial<MirageConfig> = mod.default ?? mod.config ?? mod;
  return resolveConfig(exported);
}
