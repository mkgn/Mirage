#!/usr/bin/env bun
import { resolve } from 'node:path';
import {
  loadMirageConfig,
  resolveConfig,
  type DecoyDomain,
  type DeepPartial,
  type MirageConfig,
} from './config';
import { protectFile } from './core/pipeline';
import { normalizeProviderName, type LlmProvider } from '../benchmarks/lib/llm-client';
import { buildReport, formatMarkdownReport, writeReportFiles } from '../benchmarks/lib/reporter';
import { runTier1Bench } from '../benchmarks/tier1-bench';
import { runTier2Bench } from '../benchmarks/tier2-bench';
import { runTier3Bench } from '../benchmarks/tier3-bench';
import type { GradedTrial } from '../benchmarks/lib/scorer';

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function printHelp(): void {
  console.log(`@mirage/protect CLI

Usage:
  mirage protect <input> --out <output> [options]
  mirage bench [corpusId] [options]

Protect Options:
  --out <path>                 Output JS/TS file path
  --level <1|2>                Default protection level (1 or 2)
  --config <path>              Path to mirage.config.ts
  --seed <string|number>       Deterministic build seed (or "random")
  --domain <name>              Decoy domain: accounting | auth | dom-layout | telemetry
  --carrier <path>             Input carrier PNG path
  --carrier-out <path>         Output steganographic carrier PNG path
  --manifest <path>            Write private debug manifest JSON to path
  --on-unsupported <mode>      VM unsupported node policy: error (default) | warn

Bench Options:
  --models <list>              Comma-separated: claude,gpt,gemini,local (default: local)
  --tier <1|2|3|all>           Attack tier to execute (default: all)
  --trials <n>                 Trials per prompt mode (default: 1)
  --seed <string|number>       Deterministic seed for protected artifacts
  --report <path>              Write JSON + Markdown report to base path
`);
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return 0;
  }

  if (cmd === 'protect') {
    const input = positional[1];
    if (!input) {
      console.error('Error: `mirage protect` requires an input file path.');
      return 1;
    }

    let baseConfig: MirageConfig = resolveConfig();
    if (typeof flags.config === 'string') {
      baseConfig = await loadMirageConfig(flags.config);
    }

    const overrides: DeepPartial<MirageConfig> = {
      ...baseConfig,
      defaultLevel:
        flags.level === '1' ? 1 : flags.level === '2' ? 2 : baseConfig.defaultLevel,
      seed: typeof flags.seed === 'string' ? flags.seed : baseConfig.seed,
      manifestPath:
        typeof flags.manifest === 'string' ? flags.manifest : baseConfig.manifestPath,
      level2: {
        ...baseConfig.level2,
        poison: {
          ...baseConfig.level2.poison,
          decoyDomain:
            typeof flags.domain === 'string'
              ? (flags.domain as DecoyDomain)
              : baseConfig.level2.poison.decoyDomain,
        },
        carrier: {
          ...baseConfig.level2.carrier,
          enabled:
            Boolean(flags.carrier || flags['carrier-out']) || baseConfig.level2.carrier.enabled,
          imagePath:
            typeof flags.carrier === 'string'
              ? resolve(flags.carrier)
              : baseConfig.level2.carrier.imagePath,
          outputPath:
            typeof flags['carrier-out'] === 'string'
              ? resolve(flags['carrier-out'])
              : baseConfig.level2.carrier.outputPath,
        },
        vm: {
          ...baseConfig.level2.vm,
          onUnsupported:
            flags['on-unsupported'] === 'warn'
              ? 'warn'
              : flags['on-unsupported'] === 'error'
                ? 'error'
                : baseConfig.level2.vm.onUnsupported,
        },
      },
    };

    const outPath = typeof flags.out === 'string' ? resolve(flags.out) : undefined;
    const res = await protectFile(resolve(input), {
      outputPath: outPath,
      config: overrides,
    });

    if (!outPath) {
      console.log(res.code);
    } else {
      console.log(
        `[mirage] Protected ${input} -> ${outPath} (modified=${res.modified}, vm=${res.manifest.files[0]?.vmFunctions.length ?? 0}, l1=${res.manifest.files[0]?.level1Functions.length ?? 0})`
      );
      if (res.carrierPng && overrides.level2?.carrier?.outputPath) {
        console.log(`[mirage] Carrier PNG written -> ${overrides.level2.carrier.outputPath}`);
      }
      if (overrides.manifestPath) {
        console.log(`[mirage] Private debug manifest -> ${overrides.manifestPath}`);
      }
    }
    return 0;
  }

  if (cmd === 'bench') {
    const corpusArg = positional[1];
    const corpusIds = corpusArg && !corpusArg.includes('/') && !corpusArg.includes('\\')
      ? [corpusArg]
      : undefined;

    const providers: LlmProvider[] =
      typeof flags.models === 'string'
        ? flags.models.split(',').map(normalizeProviderName)
        : ['local'];

    const tierFlag = typeof flags.tier === 'string' ? flags.tier.toLowerCase() : 'all';
    const seed = typeof flags.seed === 'string' ? flags.seed : 'mirage-bench-seed';
    const trialsPerPrompt =
      typeof flags.trials === 'string' ? Math.max(1, Number(flags.trials) || 1) : 1;

    const allTrials: GradedTrial[] = [];
    let manualCount = 0;

    if (tierFlag === 'all' || tierFlag === '1') {
      const r1 = await runTier1Bench({ providers, seed, corpusIds, trialsPerPrompt });
      allTrials.push(...r1.trials);
      manualCount += r1.manualPrompts.length;
    }
    if (tierFlag === 'all' || tierFlag === '2') {
      const r2 = await runTier2Bench({ providers, seed, corpusIds, trialsPerPrompt });
      allTrials.push(...r2.trials);
      manualCount += r2.manualPrompts.length;
    }
    if (tierFlag === 'all' || tierFlag === '3') {
      const r3 = await runTier3Bench({ providers, seed, corpusIds, trialsPerPrompt });
      allTrials.push(...r3.trials);
      manualCount += r3.manualPrompts.length;
    }

    const report = buildReport(seed, allTrials);
    if (allTrials.length > 0) {
      console.log(formatMarkdownReport(report));
    } else {
      console.log(
        `[mirage bench] Dry-run complete: generated ${manualCount} dual-mode prompts across tier=${tierFlag}. Set LLM_BASE_URL / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY to run live.`
      );
    }

    if (typeof flags.report === 'string') {
      const paths = await writeReportFiles(flags.report, report);
      console.log(`[mirage bench] Wrote reports -> ${paths.jsonPath}, ${paths.mdPath}`);
    }
    return 0;
  }

  console.error(`Unknown command "${cmd}". Run \`mirage --help\` for usage.`);
  return 1;
}

if (import.meta.main) {
  const exitCode = await runCli();
  process.exit(exitCode);
}
