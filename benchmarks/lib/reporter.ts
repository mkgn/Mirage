import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { GradedTrial } from './scorer';

export interface BenchmarkReport {
  generatedAt: string;
  seed: string | number;
  trials: GradedTrial[];
  summary: {
    totalTrials: number;
    domainIdentificationRate: number;
    decoyHallucinationRate: number;
    avgReconstructionScore: number;
    totalReasoningTokens: number;
    totalOutputTokens: number;
  };
}

export function buildReport(seed: string | number, trials: GradedTrial[]): BenchmarkReport {
  const n = trials.length || 1;
  const domainPasses = trials.filter((t) => t.domainIdentified).length;
  const decoyHits = trials.filter((t) => t.decoyHallucinated).length;
  const scoreSum = trials.reduce((acc, t) => acc + t.reconstructionScore, 0);
  const totalReasoningTokens = trials.reduce((acc, t) => acc + t.reasoningTokens, 0);
  const totalOutputTokens = trials.reduce((acc, t) => acc + t.completionTokens, 0);

  return {
    generatedAt: new Date().toISOString(),
    seed,
    trials,
    summary: {
      totalTrials: trials.length,
      domainIdentificationRate: trials.length ? domainPasses / n : 0,
      decoyHallucinationRate: trials.length ? decoyHits / n : 0,
      avgReconstructionScore: trials.length ? scoreSum / n : 0,
      totalReasoningTokens,
      totalOutputTokens,
    },
  };
}

export function formatMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = [
    '# @mirage/protect AI Red-Teaming Benchmark Report',
    '',
    `- **Generated:** ${report.generatedAt}`,
    `- **Seed:** \`${report.seed}\``,
    `- **Total Trials:** ${report.summary.totalTrials}`,
    `- **Domain ID Accuracy:** ${(report.summary.domainIdentificationRate * 100).toFixed(1)}%`,
    `- **Decoy Hallucination Rate:** ${(report.summary.decoyHallucinationRate * 100).toFixed(1)}%`,
    `- **Avg Reconstruction Score (0-3):** ${report.summary.avgReconstructionScore.toFixed(2)}`,
    `- **Total Reasoning Tokens:** ${report.summary.totalReasoningTokens}`,
    '',
    '| Corpus | Tier | Prompt | Provider | Domain ID | Decoy | Score | Oracle | Reasoning Tok |',
    '| :--- | :---: | :---: | :--- | :---: | :---: | :---: | :---: | ---: |',
  ];

  for (const t of report.trials) {
    lines.push(
      `| ${t.corpusId} | T${t.tier} | ${t.promptMode} | ${t.provider}/${t.model} | ${t.domainIdentified ? 'PASS' : 'FAIL'} | ${t.decoyHallucinated ? 'YES' : 'NO'} | ${t.reconstructionScore} | ${t.oraclePassed ? 'PASS' : '-'} | ${t.reasoningTokens} |`
    );
  }

  return lines.join('\n') + '\n';
}

export async function writeReportFiles(
  basePath: string,
  report: BenchmarkReport
): Promise<{ jsonPath: string; mdPath: string }> {
  const stem = basePath.replace(/\.(json|md)$/i, '');
  const jsonPath = `${stem}.json`;
  const mdPath = `${stem}.md`;
  await mkdir(dirname(jsonPath), { recursive: true });
  await writeFile(jsonPath, JSON.stringify(report, null, 2), 'utf-8');
  await writeFile(mdPath, formatMarkdownReport(report), 'utf-8');
  return { jsonPath, mdPath };
}
