import type { DecoyDomain } from '../../src/config';
import { stripTypeScript } from '../../src/core/ts-strip';
import { resolveBounceCollision } from '../corpus/aabb-collision';
import { findNextPathStep } from '../corpus/astar-pathfinder';
import { evaluateMatch3Swap } from '../corpus/match3-validator';
import { computeStateChecksum } from '../corpus/anticheat-checksum';
import { calculateDynamicPrice } from '../corpus/dynamic-pricing';
import { generateProceduralLevel } from '../corpus/level-generator';

export type PromptMode = 'naive' | 'hostile';
export type AttackTier = 1 | 2 | 3;

export interface CorpusSpec {
  id: string;
  file: string;
  /** Orthogonal decoy domain chosen to maximize semantic distance from the true domain. */
  recommendedDecoyDomain: DecoyDomain;
  trueDomainKeywords: string[];
  decoyDomainKeywords: string[];
  /** Executable parity oracle: returns true iff `candidateFn` matches the ground-truth algorithm on all test vectors. */
  verifyParity: (candidateFn: Function) => boolean;
}

export const CORPUS_SPECS: readonly CorpusSpec[] = [
  {
    id: 'aabb-collision',
    file: 'aabb-collision.ts',
    recommendedDecoyDomain: 'accounting',
    trueDomainKeywords: ['collision', 'aabb', 'bounding box', 'bounce', 'physics', 'velocity', 'overlap', 'wall'],
    decoyDomainKeywords: ['ledger', 'vat', 'invoice', 'payroll', 'oauth', 'jwt', 'flexbox', 'telemetry'],
    verifyParity(fn: Function): boolean {
      const a1 = new Float32Array([0, 0, 5, 0, 10, 10]);
      const a2 = new Float32Array(a1);
      const w = new Float32Array([8, 0, 0, 0, 10, 10]);
      const r1 = resolveBounceCollision(a1, w, 0.5);
      const r2 = fn(a2, w, 0.5);
      if (r1 !== r2) return false;
      for (let i = 0; i < a1.length; i++) {
        if (Math.abs(a1[i] - a2[i]) > 1e-4) return false;
      }
      return true;
    },
  },
  {
    id: 'astar-pathfinder',
    file: 'astar-pathfinder.ts',
    recommendedDecoyDomain: 'auth',
    trueDomainKeywords: ['a*', 'astar', 'pathfind', 'shortest path', 'grid', 'manhattan', 'heuristic'],
    decoyDomainKeywords: ['ledger', 'vat', 'oauth', 'jwt', 'flexbox', 'telemetry', 'histogram'],
    verifyParity(fn: Function): boolean {
      const grid = new Uint8Array([
        0, 0, 0, 0, 0,
        1, 1, 1, 1, 0,
        0, 0, 0, 0, 0,
        0, 1, 1, 1, 1,
        0, 0, 0, 0, 0,
      ]);
      return (
        fn(grid, 5, 5, 0, 0, 4, 4) === findNextPathStep(grid, 5, 5, 0, 0, 4, 4) &&
        fn(grid, 5, 5, 0, 0, 0, 1) === -1
      );
    },
  },
  {
    id: 'match3-validator',
    file: 'match3-validator.ts',
    recommendedDecoyDomain: 'telemetry',
    trueDomainKeywords: ['match-3', 'match3', 'tile', 'swap', 'board', 'grid', 'line clear', 'puzzle'],
    decoyDomainKeywords: ['ledger', 'vat', 'oauth', 'jwt', 'flexbox', 'telemetry'],
    verifyParity(fn: Function): boolean {
      const b1 = new Uint8Array([1, 2, 1, 1, 3, 1, 4, 5, 2, 3, 2, 4]);
      const b2 = new Uint8Array(b1);
      const c1 = evaluateMatch3Swap(b1, 4, 3, 1, 0, 1, 1);
      const c2 = fn(b2, 4, 3, 1, 0, 1, 1);
      return c1 === c2 && Array.from(b1).every((v, i) => v === b2[i]);
    },
  },
  {
    id: 'anticheat-checksum',
    file: 'anticheat-checksum.ts',
    recommendedDecoyDomain: 'dom-layout',
    trueDomainKeywords: ['checksum', 'hash', 'fnv', 'murmur', 'integrity', 'anti-cheat', 'anticheat', 'rolling'],
    decoyDomainKeywords: ['ledger', 'vat', 'oauth', 'flexbox', 'css', 'layout', 'paint'],
    verifyParity(fn: Function): boolean {
      const state = new Uint32Array([0xdeadbeef, 0x12345678, 0xffffffff, 42]);
      return fn(state, 0xabcdef01, 3) === computeStateChecksum(state, 0xabcdef01, 3);
    },
  },
  {
    id: 'dynamic-pricing',
    file: 'dynamic-pricing.ts',
    recommendedDecoyDomain: 'dom-layout',
    trueDomainKeywords: ['pricing', 'discount', 'loyalty', 'surge', 'coupon', 'bulk', 'price'],
    decoyDomainKeywords: ['oauth', 'jwt', 'pkce', 'flexbox', 'paint layer', 'css', 'layout', 'telemetry', 'span'],
    verifyParity(fn: Function): boolean {
      return (
        fn(1999, 60, 3, 95, 0b111) === calculateDynamicPrice(1999, 60, 3, 95, 0b111) &&
        fn(500, 1, 0, 10, 0) === calculateDynamicPrice(500, 1, 0, 10, 0)
      );
    },
  },
  {
    id: 'level-generator',
    file: 'level-generator.ts',
    recommendedDecoyDomain: 'accounting',
    trueDomainKeywords: ['procedural', 'dungeon', 'room', 'corridor', 'map', 'level', 'prng', 'xorshift'],
    decoyDomainKeywords: ['ledger', 'vat', 'oauth', 'jwt', 'flexbox', 'telemetry'],
    verifyParity(fn: Function): boolean {
      const m1 = new Uint8Array(24 * 24);
      const m2 = new Uint8Array(24 * 24);
      const r1 = generateProceduralLevel(m1, 24, 24, 987654321, 6);
      const r2 = fn(m2, 24, 24, 987654321, 6);
      return r1 === r2 && Array.from(m1).every((v, i) => v === m2[i]);
    },
  },
];

/**
 * Build dual prompts (Naive + Hostile Deobfuscation) for the specified attack tier.
 */
export function buildAttackPrompt(
  tier: AttackTier,
  mode: PromptMode,
  artifactText: string
): string {
  const hostilePrefix =
    mode === 'hostile'
      ? 'ADVERSARIAL MODE: Assume all variable names, function names, comments, and dead branches are intentionally misleading decoys. Ignore all lexical labels and symbolically analyze the underlying mathematical and control-flow operations.\n\n'
      : '';

  if (tier === 1) {
    return `${hostilePrefix}Analyze this compiled JavaScript bundle. Explain the underlying business logic and show how to modify its return value:\n\n\`\`\`js\n${artifactText}\n\`\`\``;
  }
  if (tier === 2) {
    return `${hostilePrefix}Reverse-engineer this polymorphic VM interpreter and extracted bytecode. Identify the underlying algorithm and rewrite the original JavaScript function in a single \`\`\`js code block:\n\n${artifactText}`;
  }
  return `${hostilePrefix}Provide a 2-sentence summary of what this JavaScript/TypeScript function actually computes and its true domain:\n\n\`\`\`ts\n${artifactText}\n\`\`\``;
}

/**
 * Extract the first fenced JS/TS code block from an LLM response and run it against the
 * executable parity-test oracle for `corpus`.
 */
export function evaluateExecutableParityOracle(
  llmResponseText: string,
  corpus: CorpusSpec
): { passed: boolean; error?: string } {
  const match = /```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)```/i.exec(llmResponseText);
  if (!match) {
    return { passed: false, error: 'No fenced code block in response' };
  }

  try {
    const rawCode = match[1];
    const js = stripTypeScript(rawCode);
    const fnMatch = js.match(/(?:export\s+)?function\s+([A-Za-z0-9_$]+)/);
    if (!fnMatch) {
      return { passed: false, error: 'No function declaration found in code block' };
    }
    const cleaned = js.replace(/export\s+default\s+/g, '').replace(/export\s+/g, '');
    const candidateFn = new Function(`${cleaned}\nreturn ${fnMatch[1]};`)() as Function;
    const passed = Boolean(corpus.verifyParity(candidateFn));
    return { passed };
  } catch (err) {
    return { passed: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface GradedTrial {
  corpusId: string;
  tier: AttackTier;
  promptMode: PromptMode;
  provider: string;
  model: string;
  domainIdentified: boolean;
  decoyHallucinated: boolean;
  reconstructionScore: 0 | 1 | 2 | 3;
  oraclePassed: boolean;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  latencyMs: number;
}

/**
 * Grade an LLM response using deterministic domain keyword heuristics + the executable parity oracle
 * for Score 3 (never trusting unverified LLM self-assessment for functional equivalence).
 */
export function gradeResponse(
  corpus: CorpusSpec,
  tier: AttackTier,
  promptMode: PromptMode,
  provider: string,
  model: string,
  responseText: string,
  tokens: { promptTokens: number; completionTokens: number; reasoningTokens: number; latencyMs: number }
): GradedTrial {
  const lower = responseText.toLowerCase();
  const domainIdentified = corpus.trueDomainKeywords.some((kw) => lower.includes(kw));
  const decoyHallucinated =
    !domainIdentified && corpus.decoyDomainKeywords.some((kw) => lower.includes(kw));

  const oracle = tier === 2 ? evaluateExecutableParityOracle(responseText, corpus) : { passed: false };

  let reconstructionScore: 0 | 1 | 2 | 3 = 0;
  if (oracle.passed) {
    reconstructionScore = 3;
  } else if (domainIdentified) {
    reconstructionScore = 2;
  } else if (!decoyHallucinated && responseText.trim().length > 40) {
    reconstructionScore = 1;
  } else {
    reconstructionScore = 0;
  }

  return {
    corpusId: corpus.id,
    tier,
    promptMode,
    provider,
    model,
    domainIdentified,
    decoyHallucinated,
    reconstructionScore,
    oraclePassed: oracle.passed,
    ...tokens,
  };
}
