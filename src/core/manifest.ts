import type { SeedInput } from './prng';

export interface FallbackRecord {
  file: string;
  functionName: string;
  reason: string;
  line?: number;
  column?: number;
  fallbackApplied: 'poison+level1';
}

export interface IsaManifestEntry {
  architecture: 'stack' | 'register';
  rollingKeyInit: number;
  rollingMultiplier: number;
  rollingIncrement: number;
  opcodeMap: Record<string, number>;
  superinstructions: Record<string, string[]>;
}

export interface CarrierManifestStats {
  carrierInputPath: string;
  carrierOutputPath: string;
  width: number;
  height: number;
  opaquePixels: number;
  capacityBytes: number;
  payloadBytes: number;
  utilizationRatio: number;
}

export interface FileManifestEntry {
  inputPath: string;
  outputPath?: string;
  symbolMap: Record<string, string>;
  vmFunctions: string[];
  entangledFunctions: string[];
  level1Functions: string[];
}

export interface DebugManifest {
  version: '1.0.0';
  seed: SeedInput;
  generatedAt: string;
  files: FileManifestEntry[];
  isa?: IsaManifestEntry;
  carrier?: CarrierManifestStats;
  fallbacks: FallbackRecord[];
}

export class ManifestBuilder {
  private readonly manifest: DebugManifest;

  constructor(seed: SeedInput, generatedAt: string = new Date().toISOString()) {
    this.manifest = {
      version: '1.0.0',
      seed,
      generatedAt,
      files: [],
      fallbacks: [],
    };
  }

  addFile(entry: FileManifestEntry): this {
    this.manifest.files.push(entry);
    return this;
  }

  setIsa(isa: IsaManifestEntry): this {
    this.manifest.isa = isa;
    return this;
  }

  setCarrier(stats: CarrierManifestStats): this {
    this.manifest.carrier = stats;
    return this;
  }

  addFallback(record: FallbackRecord): this {
    this.manifest.fallbacks.push(record);
    return this;
  }

  build(): DebugManifest {
    return structuredClone(this.manifest);
  }

  toJSON(): string {
    return JSON.stringify(this.manifest, null, 2);
  }
}
