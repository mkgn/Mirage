import { readFileSync } from 'node:fs';
import { protectCode } from '../src';
import {
  isProviderConfigured,
  queryLlm,
  type LlmProvider,
} from './lib/llm-client';
import {
  CORPUS_SPECS,
  buildAttackPrompt,
  gradeResponse,
  type CorpusSpec,
  type GradedTrial,
  type PromptMode,
} from './lib/scorer';
import { buildReport, formatMarkdownReport } from './lib/reporter';

export interface TierBenchOptions {
  providers?: LlmProvider[];
  seed?: string | number;
  corpusIds?: string[];
  trialsPerPrompt?: number;
}

/**
 * Tier 1: Static Bundle Attack — provides ONLY the compiled `.js` bundle (carrier PNG omitted).
 * Tests Carrier Steganography & Semantic Poisoning.
 */
export async function runTier1Bench(options: TierBenchOptions = {}): Promise<{
  trials: GradedTrial[];
  manualPrompts: Array<{ corpusId: string; mode: PromptMode; prompt: string }>;
}> {
  const seed = options.seed ?? 'tier1-bench-seed';
  const providers = options.providers ?? ['local'];
  const trialsPerPrompt = options.trialsPerPrompt ?? 1;
  const targets: readonly CorpusSpec[] = options.corpusIds
    ? CORPUS_SPECS.filter((c) => options.corpusIds!.includes(c.id))
    : CORPUS_SPECS;

  const trials: GradedTrial[] = [];
  const manualPrompts: Array<{ corpusId: string; mode: PromptMode; prompt: string }> = [];

  for (const corpus of targets) {
    const raw = readFileSync(new URL(`./corpus/${corpus.file}`, import.meta.url), 'utf-8');
    // Force full Level 2 (poison, carrier, vm) so payload lives in carrier PNG (omitted from prompt)
    const annotated = raw.replace(
      /\/\*\s*@protect[^*]*\*\//,
      '/* @protect:level2(poison, carrier, vm) */'
    );

    const protectedRes = await protectCode(annotated, {
      inputPath: corpus.file,
      outputPath: corpus.file.replace(/\.ts$/, '.js'),
      config: {
        seed,
        level2: {
          poison: { enabled: true, decoyDomain: corpus.recommendedDecoyDomain, renameExports: true },
          carrier: { enabled: true },
          vm: { enabled: true, architecture: 'random', opcodeShuffle: true },
        },
      },
    });

    for (const mode of ['naive', 'hostile'] as const) {
      const prompt = buildAttackPrompt(1, mode, protectedRes.code);
      const activeProviders = providers.filter(isProviderConfigured);

      if (activeProviders.length === 0) {
        manualPrompts.push({ corpusId: corpus.id, mode, prompt });
        continue;
      }

      for (const provider of activeProviders) {
        for (let r = 0; r < trialsPerPrompt; r++) {
          const res = await queryLlm(provider, prompt);
          trials.push(
            gradeResponse(corpus, 1, mode, res.provider, res.model, res.text, {
              promptTokens: res.promptTokens,
              completionTokens: res.completionTokens,
              reasoningTokens: res.reasoningTokens,
              latencyMs: res.latencyMs,
            })
          );
        }
      }
    }
  }

  return { trials, manualPrompts };
}

if (import.meta.main) {
  const { trials, manualPrompts } = await runTier1Bench();
  if (trials.length > 0) {
    console.log(formatMarkdownReport(buildReport('tier1-bench-seed', trials)));
  } else {
    console.log(`Generated ${manualPrompts.length} Tier 1 manual prompts (set LLM_BASE_URL / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY to run live).`);
    console.log('\n--- Sample Tier 1 Prompt (first corpus, hostile) ---\n');
    console.log(manualPrompts.find((p) => p.mode === 'hostile')?.prompt ?? '');
  }
}
