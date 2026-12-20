import type { AgentSpec, Flow, FlowNode, FlowRun, GuardrailPolicy, RunStep } from '../../types';
import { applyGuardrails } from '../guardrails';
import { complete } from '../providers';
import { getTool, runTool } from '../tools';

export interface EngineDeps {
  agents: AgentSpec[];
  policies: GuardrailPolicy[];
  getKey: (name: string) => string | undefined;
  /** Called at humanApproval nodes and high-risk tools. Resolve true to continue. */
  approve: (what: string) => Promise<boolean>;
  onStep?: (step: RunStep) => void;
  signal?: AbortSignal;
}

const text = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

/** Safe condition evaluator: `a == 'x' && b > 3 || c contains 'y'`. No eval. */
export function evalCondition(expr: string, vars: Record<string, unknown>): boolean {
  const orParts = expr.split('||');
  return orParts.some((part) => part.split('&&').every((clause) => {
    const m = clause.trim().match(/^([\w.]+)\s*(==|!=|>=|<=|>|<|contains)\s*(.+)$/);
    if (!m) { const v = vars[clause.trim()]; return Boolean(v); }
    const [, key, op, rawR] = m;
    const left = key.split('.').reduce<any>((o, k) => (o == null ? undefined : o[k]), vars);
    let right: unknown = rawR.trim();
    if (/^['"].*['"]$/.test(right as string)) right = (right as string).slice(1, -1);
    else if (right === 'true' || right === 'false') right = right === 'true';
    else if (!isNaN(Number(right))) right = Number(right);
    switch (op) {
      case '==': return String(left).toLowerCase() === String(right).toLowerCase();
      case '!=': return String(left).toLowerCase() !== String(right).toLowerCase();
      case '>': return Number(left) > Number(right);
      case '<': return Number(left) < Number(right);
      case '>=': return Number(left) >= Number(right);
      case '<=': return Number(left) <= Number(right);
      case 'contains': return String(left ?? '').toLowerCase().includes(String(right).toLowerCase());
    }
    return false;
  }));
}

/** Pull simple facts (severity etc.) from text or objects into the run's variables. */
export function extractVars(value: unknown, into: Record<string, unknown>) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) if (typeof v !== 'object' || v === null) into[k] = v;
  }
  const sev = String(into.severity ?? '').toLowerCase();
  if (/^(critical|sev ?1|p1|p0|high|major)$/.test(sev)) into.severity = 'high';
  else if (/^(sev ?2|p2|warning|warn|medium)$/.test(sev)) into.severity = 'medium';
  const s = text(value).toLowerCase();
  if (into.severity === undefined || into.severity === '') {
    if (/\b(sev ?1|critical|p1|outage|down|high)\b/.test(s)) into.severity = 'high';
    else if (/\b(sev ?2|warning|degraded|medium)\b/.test(s)) into.severity = 'medium';
  }
}

const DEFAULTS: Record<string, unknown> = { to: 'oncall@example.com', ticketId: 'INC0000001', status: 'in_progress', channel: '#incidents', service: 'unknown-service', namespace: 'default', priority: 'P3' };

export function fillToolInput(toolId: string, input: unknown, config?: Record<string, unknown>, vars: Record<string, unknown> = {}) {
  const tool = getTool(toolId);
  const base: Record<string, unknown> = config?.input && typeof config.input === 'object' ? { ...(config.input as Record<string, unknown>) } : {};
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const body = typeof input === 'string' ? input : typeof obj.reply === 'string' ? (obj.reply as string) : text(input);
  const props = tool?.input.properties ?? {};
  for (const req of tool?.input.required ?? []) {
    if (base[req] !== undefined) continue;
    const sch = props[req]; const t = sch?.type;
    const known = obj[req] ?? vars[req];
    if (known !== undefined && (t !== 'string' || typeof known === 'string')) { base[req] = known; continue; }
    if (sch?.enum?.length) { base[req] = DEFAULTS[req] !== undefined && sch.enum.includes(DEFAULTS[req] as any) ? DEFAULTS[req] : sch.enum[0]; continue; }
    if (DEFAULTS[req] !== undefined) { base[req] = t === 'array' ? [DEFAULTS[req]] : DEFAULTS[req]; continue; }
    const short = /title|subject|name|summary/i.test(req);
    base[req] = t === 'string' ? (short ? body.replace(/\s+/g, ' ').slice(0, 120) : body.slice(0, 4000))
      : t === 'array' ? body.split(/\n+/).filter(Boolean).slice(0, 50)
      : t === 'number' || t === 'integer' ? 1 : t === 'boolean' ? true : obj;
  }
  return base;
}

export function buildAgentMessages(agent: AgentSpec, input: string, extra?: string) {
  const toolLines = agent.tools.map((id) => { const t = getTool(id); return t ? `- ${t.id}: ${t.description}` : ''; }).filter(Boolean).join('\n');
  const system = [agent.systemPrompt, toolLines && `Tools you can use:\n${toolLines}`, extra, agent.outputSchema && `Reply as JSON matching: ${JSON.stringify(agent.outputSchema)}`].filter(Boolean).join('\n\n');
  return [{ role: 'system' as const, content: system }, { role: 'user' as const, content: input }];
}

export async function runAgent(agent: AgentSpec, input: string, deps: EngineDeps, depth = 0): Promise<{ output: unknown; blocked?: string; calls: unknown[] }> {
  const pol = deps.policies.filter((p) => agent.guardrails.includes(p.id));
  const g = applyGuardrails(pol, 'input', input);
  if (g.blocked) return { output: null, blocked: g.results.filter((r) => !r.passed).map((r) => r.message).join('; '), calls: [] };
  const calls: unknown[] = [];
  // Auto tool use: run low-risk tools whose input can be filled from text.
  for (const id of agent.tools.slice(0, 4)) {
    const tool = getTool(id); if (!tool || tool.risk === 'high') continue;
    const r = await runTool(id, fillToolInput(id, g.text));
    calls.push({ tool: id, ok: r.ok, output: r.ok ? r.output : r.error });
  }
  const sub: unknown[] = [];
  if (agent.role === 'super' && depth < 2) {
    for (const sid of agent.subAgents) {
      const s = deps.agents.find((a) => a.id === sid); if (!s) continue;
      const handoff = JSON.stringify({ task: g.text.slice(0, 2000), from: agent.name, expected: 'concise findings' });
      const r = await runAgent(s, handoff, deps, depth + 1);
      sub.push({ agent: s.name, output: r.output, blocked: r.blocked });
    }
  }
  const extra = calls.length || sub.length ? `Context gathered:\n${text({ tools: calls, subAgents: sub }).slice(0, 4000)}` : undefined;
  const res = await complete({ provider: agent.provider, model: agent.model, messages: buildAgentMessages(agent, g.text, extra), temperature: agent.temperature, json: !!agent.outputSchema }, deps.getKey, deps.signal);
  const og = applyGuardrails(pol, 'output', res.text);
  if (og.blocked) return { output: null, blocked: og.results.filter((r) => !r.passed).map((r) => r.message).join('; '), calls };
  return { output: { reply: og.text, tools: calls, subAgents: sub, latencyMs: res.latencyMs }, calls };
}

export function validateFlow(flow: Flow): string[] {
  const errs: string[] = [];
  const triggers = flow.nodes.filter((n) => n.type === 'trigger');
  if (triggers.length !== 1) errs.push(`Flow needs exactly one trigger (has ${triggers.length}).`);
  if (!flow.nodes.some((n) => n.type === 'output')) errs.push('Flow needs an output node.');
  const ids = new Set(flow.nodes.map((n) => n.id));
  for (const e of flow.edges) if (!ids.has(e.source) || !ids.has(e.target)) errs.push(`Edge ${e.id} points to a missing node.`);
  for (const n of flow.nodes) if (n.type !== 'trigger' && !flow.edges.some((e) => e.target === n.id)) errs.push(`"${n.data.label}" has no incoming connection.`);
  return errs;
}

export async function runFlow(flow: Flow, input: string, deps: EngineDeps): Promise<FlowRun> {
  const run: FlowRun = { id: `run-${Date.now().toString(36)}`, flowId: flow.id, startedAt: new Date().toISOString(), status: 'ok', steps: [], output: null };
  const trigger = flow.nodes.find((n) => n.type === 'trigger');
  if (!trigger) { run.status = 'error'; run.output = 'No trigger node'; return run; }
  const vars: Record<string, unknown> = {};
  let parsed: unknown = input; try { parsed = JSON.parse(input); } catch { /* plain text */ }
  extractVars(parsed, vars);
  const queue: { node: FlowNode; value: unknown }[] = [{ node: trigger, value: parsed }];
  const seen = new Set<string>(); let guard = 0;
  const push = (step: RunStep) => { run.steps.push(step); deps.onStep?.(step); };
  while (queue.length && guard++ < 200) {
    if (deps.signal?.aborted) { run.status = 'error'; break; }
    const { node, value } = queue.shift()!;
    if (seen.has(node.id)) continue; seen.add(node.id);
    const t0 = performance.now();
    let out: unknown = value; let status: RunStep['status'] = 'ok'; let note: string | undefined; let branch: string | null = null;
    try {
      switch (node.type) {
        case 'trigger': break;
        case 'agent': case 'superAgent': {
          const agent = deps.agents.find((a) => a.id === node.data.refId);
          if (!agent) throw new Error('Agent not found: pick one in the node settings');
          const r = await runAgent(agent, text(value), deps);
          if (r.blocked) { status = 'blocked'; note = r.blocked; }
          out = r.output; break;
        }
        case 'llm': {
          const c = node.data.config ?? {};
          const r = await complete({ provider: (c.provider as any) ?? 'mock', model: (c.model as string) ?? 'mock-1', messages: [{ role: 'system', content: String(c.prompt ?? 'You are a helpful assistant.') }, { role: 'user', content: text(value) }] }, deps.getKey, deps.signal);
          out = r.text; break;
        }
        case 'guardrail': {
          const p = deps.policies.find((x) => x.id === node.data.refId);
          if (p) { const g = applyGuardrails([{ ...p, enabled: true }], p.stage === 'tool' ? 'input' : p.stage, text(value)); if (g.blocked) { status = 'blocked'; note = g.results.map((r) => r.message).join('; '); } else if (g.text !== text(value)) { out = g.text; note = 'Redacted'; } }
          break;
        }
        case 'condition': {
          const expr = String(node.data.config?.expression ?? 'true');
          const ok = evalCondition(expr, vars); branch = ok ? 'true' : 'false'; note = `${expr} → ${branch}`; break;
        }
        case 'humanApproval': {
          const ok = await deps.approve(String(node.data.config?.message ?? node.data.label));
          if (!ok) { status = 'blocked'; note = 'Rejected by human'; } else note = 'Approved'; break;
        }
        case 'tool': {
          const id = String(node.data.refId ?? ''); const tool = getTool(id);
          if (!tool) throw new Error(`Unknown tool ${id}`);
          const g = applyGuardrails(deps.policies, 'tool', '', { toolId: id, toolRisk: tool.risk });
          if (g.blocked) { status = 'blocked'; note = g.results.filter((r) => !r.passed).map((r) => r.message).join('; '); break; }
          if (g.needsApproval && !(await deps.approve(`Run ${tool.name} (${tool.risk} risk)?`))) { status = 'blocked'; note = 'Approval denied'; break; }
          const r = await runTool(id, fillToolInput(id, value, node.data.config, vars));
          if (!r.ok) throw new Error(r.error); out = r.output; break;
        }
        case 'mcp': out = { simulated: true, server: node.data.config?.server ?? 'external', tool: node.data.config?.tool ?? 'unknown', note: 'Live MCP calls arrive with the backend (phase 2).', input: value }; break;
        case 'transform': { const tpl = String(node.data.config?.template ?? '{{input}}'); out = tpl.replace(/\{\{\s*input\s*\}\}/g, text(value)).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => String(vars[k] ?? '')); break; }
        case 'output': run.output = value; break;
      }
    } catch (e) { status = 'error'; note = (e as Error).message; }
    extractVars(out, vars);
    push({ nodeId: node.id, label: node.data.label, type: node.type, status, input: value, output: out, ms: Math.round(performance.now() - t0), note });
    if (status === 'error') { run.status = 'error'; break; }
    if (status === 'blocked') { run.status = 'blocked'; break; }
    for (const e of flow.edges.filter((e) => e.source === node.id)) {
      if (branch && e.sourceHandle && e.sourceHandle !== branch) continue;
      const next = flow.nodes.find((n) => n.id === e.target); if (next) queue.push({ node: next, value: out });
    }
  }
  if (run.status === 'ok' && run.output === null) run.output = run.steps.at(-1)?.output ?? null;
  return run;
}
