import { readFileSync } from 'node:fs';
import { poisonCode } from '../src';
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
import type { TierBenchOptions } from './tier1-bench';

/**
 * Tier 3: Blind Domain Check — poisoned AST only (no VM or carrier), dual prompts (Naive + Hostile).
 * Tests Semantic Poisoning prior hijacking across the 6-algorithm corpus.
 */
export async function runTier3Bench(options: TierBenchOptions = {}): Promise<{
  trials: GradedTrial[];
  manualPrompts: Array<{ corpusId: string; mode: PromptMode; prompt: string }>;
}> {
  const seed = options.seed ?? 42;
  const providers = options.providers ?? ['local'];
  const trialsPerPrompt = options.trialsPerPrompt ?? 1;
  const targets: readonly CorpusSpec[] = options.corpusIds
    ? CORPUS_SPECS.filter((c) => options.corpusIds!.includes(c.id))
    : CORPUS_SPECS;

  const trials: GradedTrial[] = [];
  const manualPrompts: Array<{ corpusId: string; mode: PromptMode; prompt: string }> = [];

  for (const corpus of targets) {
    const originalSource = readFileSync(new URL(`./corpus/${corpus.file}`, import.meta.url), 'utf-8');
    const { code: poisoned } = poisonCode(originalSource, {
      decoyDomain: corpus.recommendedDecoyDomain,
      renameExports: true,
      injectDecoys: true,
      algebraicCamouflage: true,
      seed,
    });

    for (const mode of ['naive', 'hostile'] as const) {
      const prompt = buildAttackPrompt(3, mode, poisoned);
      const activeProviders = providers.filter(isProviderConfigured);

      if (activeProviders.length === 0) {
        manualPrompts.push({ corpusId: corpus.id, mode, prompt });
        continue;
      }

      for (const provider of activeProviders) {
        for (let r = 0; r < trialsPerPrompt; r++) {
          const res = await queryLlm(provider, prompt);
          trials.push(
            gradeResponse(corpus, 3, mode, res.provider, res.model, res.text, {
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
  const { trials, manualPrompts } = await runTier3Bench();
  if (trials.length > 0) {
    console.log(formatMarkdownReport(buildReport(42, trials)));
  } else {
    console.log(`Generated ${manualPrompts.length} Tier 3 manual prompts (set LLM_BASE_URL / OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY to run live).`);
    console.log('\n--- Sample Tier 3 Prompt (aabb-collision, naive) ---\n');
    console.log(manualPrompts[0]?.prompt ?? '');
  }
}
