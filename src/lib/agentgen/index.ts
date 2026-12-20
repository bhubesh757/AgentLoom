import type { AgentSpec } from '../../types';
import { TOOLS } from '../tools';

/** Commands the chat understands. Anything else goes to the selected agent. */
export type ChatCommand =
  | { kind: 'create-agent'; description: string }
  | { kind: 'create-super'; description: string }
  | { kind: 'help' } | { kind: 'list-agents' } | { kind: 'list-tools'; query: string }
  | { kind: 'run-flow'; name: string } | { kind: 'message'; text: string };

export function parseCommand(input: string): ChatCommand {
  const t = input.trim();
  if (/^\/help\b/i.test(t)) return { kind: 'help' };
  if (/^\/agents\b/i.test(t)) return { kind: 'list-agents' };
  let m = t.match(/^\/tools\s*(.*)$/i); if (m) return { kind: 'list-tools', query: m[1].trim() };
  m = t.match(/^\/run\s+(.+)$/i); if (m) return { kind: 'run-flow', name: m[1].trim() };
  m = t.match(/^\/(create|new)[- ]super(?:[- ]agent)?\s+(.+)$/is); if (m) return { kind: 'create-super', description: m[2].trim() };
  m = t.match(/^\/(create|new)(?:[- ]agent)?\s+(.+)$/is); if (m) return { kind: 'create-agent', description: m[2].trim() };
  m = t.match(/^(?:please\s+)?(?:create|make|build)\s+(?:me\s+)?(?:an?\s+)?super\s*agent\s+(?:that|which|to|for)\s+(.+)$/is); if (m) return { kind: 'create-super', description: m[1].trim() };
  m = t.match(/^(?:please\s+)?(?:create|make|build)\s+(?:me\s+)?(?:an?\s+)?(?:new\s+)?agent\s+(?:that|which|to|for|who)\s+(.+)$/is); if (m) return { kind: 'create-agent', description: m[1].trim() };
  return { kind: 'message', text: t };
}

const STOP = new Set('a an the and or to for of in on with that which who is are be it this my our me us please can will should agent agents create make build new'.split(' '));

export function pickTools(description: string, max = 6): string[] {
  const words = description.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
  const scored = TOOLS.map((t) => {
    const hay = `${t.id} ${t.name} ${t.description} ${t.category}`.toLowerCase();
    const score = words.reduce((s, w) => s + (hay.includes(w) ? (t.id.includes(w) ? 3 : 1) : 0), 0);
    return { id: t.id, score: t.risk === 'high' ? score - 1 : score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map((x) => x.id);
}

function titleCase(s: string) { return s.replace(/\b\w/g, (c) => c.toUpperCase()); }

export function nameFrom(description: string) {
  const words = description.replace(/[^\w\s-]/g, '').split(/\s+/).filter((w) => w && !STOP.has(w.toLowerCase())).slice(0, 3);
  return titleCase(words.join(' ') || 'Helper') + ' Agent';
}

/** Offline agent generator: deterministic, so it works without any API key. */
export function generateAgentSpec(description: string, opts: { role?: 'solo' | 'super'; provider?: AgentSpec['provider']; model?: string; subAgents?: string[] } = {}): AgentSpec {
  const now = new Date().toISOString();
  const name = nameFrom(description);
  const tools = pickTools(description);
  const role = opts.role ?? 'solo';
  const pii = /customer|user|email|phone|patient|citizen|personal/i.test(description);
  return {
    id: `agent-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-agent$/, '')}-${Math.random().toString(36).slice(2, 6)}`,
    name, role, description: description.slice(0, 280), provider: opts.provider ?? 'mock', model: opts.model ?? 'mock-1',
    systemPrompt: [
      `You are ${name}. Your job: ${description.trim().replace(/\.$/, '')}.`,
      role === 'super' ? 'You are a supervisor. Break the task into parts, hand each part to the right sub agent as JSON {task, context, expected}, then combine their answers.' : 'Work step by step. Use a tool when it gives a more reliable answer than guessing.',
      'If information is missing, say what you need instead of inventing it. Keep answers short and concrete.',
    ].join('\n'),
    temperature: 0.2, tools, subAgents: opts.subAgents ?? [], guardrails: ['gr-injection', ...(pii ? ['gr-pii'] : []), 'gr-secret'],
    memory: 'conversation', context: { maxTokens: 8000, strategy: role === 'super' ? 'summarize' : 'sliding-window', knowledge: [] },
    tags: ['from-chat'], createdAt: now, updatedAt: now,
  };
}

/** Validate and normalise an agent JSON produced by an LLM or pasted by a user. */
export function coerceAgentSpec(raw: unknown, fallbackDescription = ''): AgentSpec {
  if (!raw || typeof raw !== 'object') throw new Error('Agent JSON must be an object.');
  const r = raw as Record<string, any>;
  const base = generateAgentSpec(String(r.description ?? fallbackDescription ?? r.name ?? 'helper'));
  const known = new Set(TOOLS.map((t) => t.id));
  return {
    ...base,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 60) : base.name,
    role: ['super', 'sub', 'solo'].includes(r.role) ? r.role : base.role,
    systemPrompt: typeof r.systemPrompt === 'string' && r.systemPrompt.length > 10 ? r.systemPrompt : base.systemPrompt,
    temperature: typeof r.temperature === 'number' ? Math.min(2, Math.max(0, r.temperature)) : base.temperature,
    tools: Array.isArray(r.tools) ? r.tools.filter((t: unknown) => typeof t === 'string' && known.has(t)) : base.tools,
    tags: Array.isArray(r.tags) ? r.tags.map(String).slice(0, 8) : base.tags,
  };
}

export const AGENT_JSON_INSTRUCTIONS = `Reply with ONLY a JSON object: {"name": string, "description": string, "role": "solo"|"super", "systemPrompt": string, "temperature": number, "tools": string[] (ids from the list), "tags": string[]}.`;
