import type { LLMRequest, LLMResponse, ProviderId } from '../../types';

export interface ProviderInfo { id: ProviderId; name: string; models: string[]; keyName?: string; baseUrl: string; note: string; }

export const PROVIDERS: ProviderInfo[] = [
  { id: 'mock', name: 'Mock (offline)', models: ['mock-1'], baseUrl: '', note: 'Runs in your browser with no key. Good for demos and tests.' },
  { id: 'openai', name: 'OpenAI', models: ['gpt-5.2', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o-mini'], keyName: 'OPENAI_API_KEY', baseUrl: 'https://api.openai.com/v1', note: 'Chat Completions API.' },
  { id: 'anthropic', name: 'Anthropic Claude', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], keyName: 'ANTHROPIC_API_KEY', baseUrl: 'https://api.anthropic.com/v1', note: 'Messages API with browser access header.' },
  { id: 'gemini', name: 'Google Gemini', models: ['gemini-3-pro', 'gemini-2.5-flash'], keyName: 'GEMINI_API_KEY', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', note: 'generateContent API.' },
  { id: 'groq', name: 'Groq', models: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b'], keyName: 'GROQ_API_KEY', baseUrl: 'https://api.groq.com/openai/v1', note: 'OpenAI-compatible.' },
  { id: 'mistral', name: 'Mistral', models: ['mistral-large-latest', 'mistral-small-latest'], keyName: 'MISTRAL_API_KEY', baseUrl: 'https://api.mistral.ai/v1', note: 'OpenAI-compatible.' },
  { id: 'openrouter', name: 'OpenRouter', models: ['openrouter/auto'], keyName: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', note: 'One key, hundreds of models.' },
  { id: 'ollama', name: 'Ollama (local)', models: ['llama3.2', 'qwen2.5'], baseUrl: 'http://localhost:11434/v1', note: 'Runs on your machine. Start Ollama with OLLAMA_ORIGINS=*.' },
];

export const getProvider = (id: ProviderId) => PROVIDERS.find((p) => p.id === id)!;

/** Deterministic offline model: echoes structure, so flows and tests run without keys. */
export function mockComplete(req: LLMRequest): string {
  const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const sys = req.messages.find((m) => m.role === 'system')?.content ?? '';
  const role = sys.split(/[.\n]/)[0]?.slice(0, 80) || 'Assistant';
  if (req.json) return JSON.stringify({ summary: last.slice(0, 160), confidence: 0.82, agent: role });
  const words = last.split(/\s+/).filter(Boolean);
  return `[${role}] I reviewed ${words.length} words of input. Key points: ${words.slice(0, 18).join(' ')}${words.length > 18 ? '…' : ''}`;
}

export async function complete(req: LLMRequest, getKey: (name: string) => string | undefined, signal?: AbortSignal): Promise<LLMResponse> {
  const t0 = performance.now();
  const done = (text: string, usage?: LLMResponse['usage']): LLMResponse => ({ text, usage, latencyMs: Math.round(performance.now() - t0) });
  const p = getProvider(req.provider);
  if (!p || p.id === 'mock') return done(mockComplete(req), { input: JSON.stringify(req.messages).length / 4 | 0, output: 60 });
  const key = p.keyName ? getKey(p.keyName) : undefined;
  if (p.keyName && !key) throw new Error(`Add your ${p.name} API key in Settings to use this model.`);
  const sys = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  const conv = req.messages.filter((m) => m.role !== 'system');
  let res: Response;
  if (p.id === 'anthropic') {
    res = await fetch(`${p.baseUrl}/messages`, { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-api-key': key!, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
      body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens ?? 1024, system: sys || undefined, temperature: req.temperature, messages: conv.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })) }) });
    const j = await res.json(); if (!res.ok) throw new Error(j?.error?.message ?? res.statusText);
    return done(j.content?.map((c: any) => c.text ?? '').join('') ?? '', { input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0 });
  }
  if (p.id === 'gemini') {
    res = await fetch(`${p.baseUrl}/models/${req.model}:generateContent?key=${encodeURIComponent(key!)}`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ systemInstruction: sys ? { parts: [{ text: sys }] } : undefined, contents: conv.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })), generationConfig: { temperature: req.temperature, maxOutputTokens: req.maxTokens, responseMimeType: req.json ? 'application/json' : undefined } }) });
    const j = await res.json(); if (!res.ok) throw new Error(j?.error?.message ?? res.statusText);
    return done(j.candidates?.[0]?.content?.parts?.map((x: any) => x.text).join('') ?? '', { input: j.usageMetadata?.promptTokenCount ?? 0, output: j.usageMetadata?.candidatesTokenCount ?? 0 });
  }
  // OpenAI-compatible
  res = await fetch(`${p.baseUrl}/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: req.model, temperature: req.temperature, max_tokens: req.maxTokens, messages: req.messages.map((m) => ({ role: m.role === 'tool' ? 'user' : m.role, content: m.content })), ...(req.json ? { response_format: { type: 'json_object' } } : {}) }) });
  const j = await res.json(); if (!res.ok) throw new Error(j?.error?.message ?? res.statusText);
  return done(j.choices?.[0]?.message?.content ?? '', { input: j.usage?.prompt_tokens ?? 0, output: j.usage?.completion_tokens ?? 0 });
}
