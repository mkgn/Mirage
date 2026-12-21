export {
  protectCode,
  protectFile,
  type ProtectCodeOptions,
  type ProtectResult,
} from './core/pipeline';

export { mirageVitePlugin, type MirageVitePlugin } from './plugins/vite';
export { miragePlugin, type MirageBunPluginOptions } from './plugins/bun';

export { poisonCode, poisonAst, type PoisonOptions } from './transforms/semantic-poisoner';
export {
  applyLevel1Code,
  applyLevel1Ast,
  type Level1Options,
} from './transforms/level1-human';
export {
  packCarrierPng,
  CarrierCapacityError,
  type PackCarrierOptions,
  type PackCarrierResult,
} from './transforms/carrier-packer';
export {
  entangleStateAst,
  entangleStateCode,
  type EntangleOptions,
  type EntangleResult,
} from './transforms/state-entanglement';

export {
  ALL_IR_OPCODES,
  BuiltinId,
  TypedArrayKind,
  type IrOpcode,
  type IrConstant,
  type IrInstruction,
  type CompiledVmFunction,
} from './vm/ir';
export { compileFunctionToIr, VmUnsupportedNodeError } from './vm/compiler';
export {
  synthesizeSuperinstructions,
  type SynthesizedHandlerKind,
  type SynthesizedHandlerSpec,
  type SynthesisResult,
} from './vm/synthesizer';
export {
  generateIsa,
  computeOpcodeMask,
  modInverse32,
  isaToManifestEntry,
  type IsaOptions,
  type GeneratedIsa,
} from './vm/isa-generator';
export {
  encodeVmProgram,
  fuseSuperinstructions,
  VM_BYTECODE_MAGIC,
} from './vm/encoder';
export {
  emitVmInterpreter,
  type EmitInterpreterOptions,
  type EmittedInterpreter,
} from './vm/interpreter-emitter';

export {
  extractCarrierPayload,
  createMirageRuntime,
  deriveCarrierKeyMaterial,
  packKeyMaterial,
  unpackKeyMaterial,
  PACKED_KEY_MATERIAL_BYTES,
  MirageNotInitializedError,
  CARRIER_MAGIC,
  CARRIER_TOTAL_OVERHEAD_BYTES,
  type CarrierKeyMaterial,
  type CarrierSource,
  type MirageRuntimeHandle,
} from './runtime/carrier-loader';

export {
  decodePng,
  encodePng,
  createSyntheticCarrierPng,
  type RgbaImage,
} from './png/codec';

export {
  sha256,
  crc32,
  deriveCarrierMaterial,
  type DerivedCarrierMaterial,
} from './crypto/sha256';

export {
  chacha20Xor,
  poly1305Mac,
  chacha20Poly1305Encrypt,
  chacha20Poly1305Decrypt,
  CarrierAuthError,
} from './crypto/chacha20-poly1305';

export {
  accountingDictionary,
  authDictionary,
  domLayoutDictionary,
  telemetryDictionary,
  DECOY_DICTIONARIES,
  getDictionary,
  type DecoyDictionary,
} from './dictionaries';

export {
  createPrng,
  hashString32,
  normalizeSeed,
  type DeterministicRng,
  type SeedInput,
} from './core/prng';

export {
  parseProtectComment,
  getProtectDirective,
  getFileProtectDirective,
  directiveHasModule,
  stripProtectComments,
  type Level1Module,
  type Level2Module,
  type ProtectModule,
  type ProtectDirective,
} from './core/directives';

export {
  DEFAULT_MIRAGE_CONFIG,
  DEFAULT_PRESERVE_GLOBALS,
  resolveConfig,
  shouldStripTypes,
  loadMirageConfig,
  type DecoyDomain,
  type MirageConfig,
  type DeepPartial,
} from './config';

export {
  stripTypeScript,
  stripTypeScriptAst,
  TsStripUnsupportedError,
} from './core/ts-strip';

export {
  ManifestBuilder,
  type DebugManifest,
  type FileManifestEntry,
  type IsaManifestEntry,
  type CarrierManifestStats,
  type FallbackRecord,
} from './core/manifest';
