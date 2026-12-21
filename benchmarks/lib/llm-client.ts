/**
 * Zero-dependency multi-provider LLM client supporting:
 * - `gpt` / `openai`: OpenAI Chat Completions (`OPENAI_API_KEY`, `OPENAI_MODEL`)
 * - `claude` / `anthropic`: Anthropic Messages API (`ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`)
 * - `gemini` / `google`: Google Gemini `generateContent` (`GEMINI_API_KEY`, `GEMINI_MODEL`)
 * - `local`: Any OpenAI-compatible server such as LM Studio (`LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`)
 */

export type LlmProvider = 'gpt' | 'claude' | 'gemini' | 'local';

export interface LlmResponse {
  provider: LlmProvider;
  model: string;
  text: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  latencyMs: number;
}

export function normalizeProviderName(raw: string): LlmProvider {
  const lower = raw.trim().toLowerCase();
  if (lower === 'gpt' || lower === 'openai') return 'gpt';
  if (lower === 'claude' || lower === 'anthropic') return 'claude';
  if (lower === 'gemini' || lower === 'google') return 'gemini';
  if (lower === 'local' || lower === 'lmstudio' || lower === 'ollama') return 'local';
  throw new Error(`Unknown model provider "${raw}". Allowed: gpt, claude, gemini, local`);
}

export function isProviderConfigured(provider: LlmProvider): boolean {
  switch (provider) {
    case 'gpt':
      return Boolean(process.env.OPENAI_API_KEY);
    case 'claude':
      return Boolean(process.env.ANTHROPIC_API_KEY);
    case 'gemini':
      return Boolean(process.env.GEMINI_API_KEY);
    case 'local':
      return Boolean(process.env.LLM_BASE_URL);
  }
}

export async function queryLlm(
  provider: LlmProvider,
  prompt: string,
  options: { temperature?: number; modelOverride?: string } = {}
): Promise<LlmResponse> {
  const temperature = options.temperature ?? 0.2;
  const start = performance.now();

  if (provider === 'gpt' || provider === 'local') {
    const isLocal = provider === 'local';
    const baseUrl = isLocal
      ? (process.env.LLM_BASE_URL ?? 'http://localhost:1234/v1').replace(/\/+$/, '')
      : (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
    const apiKey = isLocal
      ? (process.env.LLM_API_KEY ?? 'local')
      : (process.env.OPENAI_API_KEY ?? '');
    const model =
      options.modelOverride ??
      (isLocal ? (process.env.LLM_MODEL ?? 'local-model') : (process.env.OPENAI_MODEL ?? 'gpt-4o'));

    const maxTokens = Number(process.env.LLM_MAX_TOKENS ?? 1024);
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(600_000),
    });

    if (!res.ok) {
      throw new Error(`${provider} API error (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as any;
    const usage = data.usage ?? {};
    return {
      provider,
      model,
      text: data.choices?.[0]?.message?.content ?? '',
      promptTokens: usage.prompt_tokens ?? 0,
      completionTokens: usage.completion_tokens ?? 0,
      reasoningTokens: usage.completion_tokens_details?.reasoning_tokens ?? 0,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  if (provider === 'claude') {
    const apiKey = process.env.ANTHROPIC_API_KEY ?? '';
    const model = options.modelOverride ?? process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-20250514';
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        temperature,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    if (!res.ok) {
      throw new Error(`Anthropic API error (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as any;
    const text = Array.isArray(data.content)
      ? data.content
          .filter((b: any) => b.type === 'text')
          .map((b: any) => b.text)
          .join('\n')
      : '';
    return {
      provider,
      model,
      text,
      promptTokens: data.usage?.input_tokens ?? 0,
      completionTokens: data.usage?.output_tokens ?? 0,
      reasoningTokens: 0,
      latencyMs: Math.round(performance.now() - start),
    };
  }

  // Google Gemini generateContent
  const apiKey = process.env.GEMINI_API_KEY ?? '';
  const model = options.modelOverride ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature },
    }),
  });

  if (!res.ok) {
    throw new Error(`Gemini API error (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as any;
  const text =
    data.candidates?.[0]?.content?.parts
      ?.map((p: any) => p.text ?? '')
      .join('\n') ?? '';
  const meta = data.usageMetadata ?? {};
  return {
    provider,
    model,
    text,
    promptTokens: meta.promptTokenCount ?? 0,
    completionTokens: meta.candidatesTokenCount ?? 0,
    reasoningTokens: meta.thoughtsTokenCount ?? 0,
    latencyMs: Math.round(performance.now() - start),
  };
}
