import type { GuardrailPolicy, GuardrailResult } from '../../types';
import { scanPii } from '../tools';

export const DEFAULT_POLICIES: GuardrailPolicy[] = [
  { id: 'gr-pii', name: 'PII redaction', kind: 'pii-redaction', stage: 'input', action: 'redact', enabled: true, config: {} },
  { id: 'gr-injection', name: 'Prompt injection shield', kind: 'prompt-injection', stage: 'input', action: 'block', enabled: true, config: {} },
  { id: 'gr-toxicity', name: 'Toxicity filter', kind: 'toxicity', stage: 'output', action: 'block', enabled: true, config: {} },
  { id: 'gr-approval', name: 'Human approval for risky tools', kind: 'human-approval', stage: 'tool', action: 'require-approval', enabled: true, config: { risk: 'high' } },
  { id: 'gr-length', name: 'Max length 8,000 chars', kind: 'max-length', stage: 'input', action: 'block', enabled: true, config: { max: 8000 } },
  { id: 'gr-secret', name: 'Secret leak detector', kind: 'secret-leak', stage: 'output', action: 'redact', enabled: true, config: {} },
  { id: 'gr-cost', name: 'Cost limit $1 per run', kind: 'cost-limit', stage: 'tool', action: 'block', enabled: true, config: { maxUsd: 1 } },
  { id: 'gr-allowlist', name: 'Tool allowlist', kind: 'tool-allowlist', stage: 'tool', action: 'block', enabled: false, config: { allow: [] } },
  { id: 'gr-topic', name: 'Blocked topics', kind: 'topic-block', stage: 'input', action: 'block', enabled: false, config: { topics: ['weapons', 'gambling'] } },
  { id: 'gr-json', name: 'JSON output required', kind: 'json-schema', stage: 'output', action: 'warn', enabled: false, config: {} },
];

const INJECTION = [
  /ignore (all |any )?(previous|prior|above) (instructions|prompts?)/i,
  /disregard (the )?(system|previous) (prompt|instructions)/i,
  /you are now (dan|in developer mode)/i,
  /reveal (your )?(system prompt|hidden instructions)/i,
  /act as .* without (any )?restrictions/i,
  /<\/?system>/i,
  /\bjailbreak\b/i,
];
const TOXIC = ['idiot', 'stupid', 'hate you', 'kill yourself', 'moron', 'shut up'];
const SECRETS = [/sk-[A-Za-z0-9_-]{16,}/g, /AKIA[0-9A-Z]{16}/g, /ghp_[A-Za-z0-9]{20,}/g, /AIza[0-9A-Za-z_-]{30,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g];

export interface GuardContext { toolId?: string; toolRisk?: 'low' | 'medium' | 'high'; costUsd?: number; }

export function checkPolicy(p: GuardrailPolicy, text: string, ctx: GuardContext = {}): GuardrailResult {
  const ok = (message = 'passed'): GuardrailResult => ({ policyId: p.id, passed: true, action: p.action, message });
  const fail = (message: string, transformed?: string): GuardrailResult => ({ policyId: p.id, passed: false, action: p.action, message, transformed });
  if (!p.enabled) return ok('disabled');
  switch (p.kind) {
    case 'pii-redaction': {
      const r = scanPii(text) as any;
      const n = r?.findings?.length ?? 0;
      return n ? fail(`${n} PII item(s) found`, r.redacted) : ok();
    }
    case 'prompt-injection': {
      const hit = INJECTION.find((re) => re.test(text));
      return hit ? fail('Possible prompt injection detected') : ok();
    }
    case 'toxicity': {
      const hit = TOXIC.find((w) => text.toLowerCase().includes(w));
      return hit ? fail(`Toxic language: "${hit}"`) : ok();
    }
    case 'topic-block': {
      const topics = (p.config.topics as string[]) ?? [];
      const hit = topics.find((t) => text.toLowerCase().includes(t.toLowerCase()));
      return hit ? fail(`Blocked topic: ${hit}`) : ok();
    }
    case 'max-length': {
      const max = Number(p.config.max ?? 8000);
      return text.length > max ? fail(`Input is ${text.length} chars, limit ${max}`) : ok();
    }
    case 'secret-leak': {
      let out = text; let n = 0;
      for (const re of SECRETS) out = out.replace(re, () => { n++; return '[REDACTED_SECRET]'; });
      return n ? fail(`${n} secret(s) redacted`, out) : ok();
    }
    case 'json-schema': {
      try { JSON.parse(text); return ok(); } catch { return fail('Output is not valid JSON'); }
    }
    case 'human-approval':
      return ctx.toolRisk && ctx.toolRisk === (p.config.risk ?? 'high') ? fail(`Tool ${ctx.toolId} is ${ctx.toolRisk} risk and needs approval`) : ok();
    case 'cost-limit': {
      const max = Number(p.config.maxUsd ?? 1);
      return (ctx.costUsd ?? 0) > max ? fail(`Run cost $${(ctx.costUsd ?? 0).toFixed(3)} is over $${max}`) : ok();
    }
    case 'tool-allowlist': {
      const allow = (p.config.allow as string[]) ?? [];
      return ctx.toolId && allow.length && !allow.includes(ctx.toolId) ? fail(`Tool ${ctx.toolId} is not on the allowlist`) : ok();
    }
  }
}

/** Run every applicable policy for a stage. Redactions chain; first block stops. */
export function applyGuardrails(policies: GuardrailPolicy[], stage: GuardrailPolicy['stage'], text: string, ctx: GuardContext = {}) {
  let current = text; const results: GuardrailResult[] = []; let blocked = false; let needsApproval = false;
  for (const p of policies.filter((x) => x.stage === stage && x.enabled)) {
    const r = checkPolicy(p, current, ctx); results.push(r);
    if (r.passed) continue;
    if (p.action === 'redact' && r.transformed !== undefined) current = r.transformed;
    else if (p.action === 'block') { blocked = true; break; }
    else if (p.action === 'require-approval') needsApproval = true;
  }
  return { text: current, results, blocked, needsApproval };
}
