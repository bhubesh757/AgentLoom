/** Convert between API resources and the front end's own types (src/types.ts). */
import type { AgentSpec, Flow, FlowEdge, FlowNode, FlowNodeType, FlowRun, JSONSchema, ProviderId, RunStep, ToolCategory, ToolDef, ToolRisk } from '../../types';
import type { ApiAgent, ApiAgentBody, ApiFlow, ApiFlowBody, ApiRunStep, ApiTool } from './types';

type IdMap = (id: string) => string;
const same: IdMap = (id) => id;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isServerId = (id: string | undefined | null): id is string => !!id && UUID.test(id);

export function agentFromApi(a: ApiAgent): AgentSpec {
  return {
    id: a.id, name: a.name, role: a.role, description: a.description ?? '', provider: a.provider as ProviderId, model: a.model,
    systemPrompt: a.systemPrompt ?? '', temperature: a.temperature, tools: [...(a.tools ?? [])], subAgents: [...(a.subAgents ?? [])],
    guardrails: [...(a.guardrails ?? [])], memory: a.memory,
    context: { maxTokens: a.context?.maxTokens ?? 8000, strategy: a.context?.strategy ?? 'sliding-window', knowledge: [...(a.context?.knowledge ?? [])] },
    ...(a.outputSchema ? { outputSchema: a.outputSchema as unknown as JSONSchema } : {}),
    tags: [...(a.tags ?? [])], createdAt: a.createdAt, updatedAt: a.updatedAt,
  };
}

/** Only the fields AgentIn accepts (the server forbids extra keys). `mapId` turns local ids into server ids. */
export function agentToApi(a: AgentSpec, mapId: IdMap = same): ApiAgentBody {
  return {
    name: a.name.trim().slice(0, 200) || 'Untitled agent', role: a.role, description: a.description ?? '',
    provider: a.provider, model: a.model, systemPrompt: a.systemPrompt ?? '',
    temperature: Math.min(2, Math.max(0, Number.isFinite(a.temperature) ? a.temperature : 0.2)),
    tools: [...a.tools], subAgents: a.subAgents.map(mapId).filter(isServerId), guardrails: [...a.guardrails], memory: a.memory,
    context: { maxTokens: a.context.maxTokens, strategy: a.context.strategy, knowledge: [...a.context.knowledge] },
    ...(a.outputSchema ? { outputSchema: a.outputSchema as unknown as Record<string, unknown> } : {}),
    tags: [...a.tags],
  };
}

const cleanEdge = (e: FlowEdge): FlowEdge => ({ id: e.id, source: e.source, target: e.target, ...(e.label ? { label: e.label } : {}), ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}) });

export function flowFromApi(f: ApiFlow): Flow {
  return {
    id: f.id, name: f.name, description: f.description ?? '', status: f.status, version: f.version,
    nodes: f.nodes.map((n) => {
      const { refId, config, ...rest } = n.data ?? { label: '' };
      return { id: n.id, type: n.type, position: { x: n.position?.x ?? 0, y: n.position?.y ?? 0 },
        data: { ...rest, label: rest.label ?? '', ...(refId ? { refId } : {}), ...(config ? { config } : {}) } };
    }),
    edges: f.edges.map(cleanEdge), createdAt: f.createdAt, updatedAt: f.updatedAt,
  };
}

export function flowToApi(f: Flow, mapId: IdMap = same): ApiFlowBody {
  const nodes: FlowNode[] = f.nodes.map((n) => {
    const refId = n.data.refId && (n.type === 'agent' || n.type === 'superAgent') ? mapId(n.data.refId) : n.data.refId;
    return { id: n.id, type: n.type, position: { x: n.position.x, y: n.position.y }, data: { label: n.data.label ?? '', ...(refId ? { refId } : {}), ...(n.data.config ? { config: n.data.config } : {}) } };
  });
  return { name: f.name.trim().slice(0, 200) || 'Untitled flow', description: f.description ?? '', nodes, edges: f.edges.map(cleanEdge) };
}

const STEP_STATUS = new Set(['ok', 'error', 'blocked', 'skipped', 'waiting']);
const stepStatus = (s: unknown): RunStep['status'] => (STEP_STATUS.has(String(s)) ? (s as RunStep['status']) : String(s) === 'failed' ? 'error' : 'ok');

export function stepFromApi(s: ApiRunStep): RunStep {
  return { nodeId: s.nodeId, type: s.nodeType as FlowNodeType, label: s.label, status: stepStatus(s.status), input: s.input, output: s.output, ms: s.latencyMs ?? 0, note: s.note ?? undefined, seq: s.seq };
}

/** A `step` SSE event. Accepts the step at top level or under `step`, in camelCase or snake_case. */
export function stepFromEvent(ev: Record<string, unknown>): RunStep | null {
  const s = (ev.step && typeof ev.step === 'object' ? ev.step : ev) as Record<string, unknown>;
  const nodeId = (s.nodeId ?? s.node_id) as string | undefined;
  if (!nodeId) return null;
  const note = s.note ?? s.error;
  return {
    nodeId, type: (s.nodeType ?? s.node_type ?? 'transform') as FlowNodeType, label: String(s.label ?? nodeId),
    status: stepStatus(s.status), input: s.input, output: s.output, ms: Number(s.latencyMs ?? s.latency_ms ?? s.ms ?? 0),
    note: note == null ? undefined : String(note), seq: typeof s.seq === 'number' ? s.seq : undefined,
  };
}

/** Terminal server status → the UI's three outcomes; null while the run is still going. */
export function runStatusToFlowRun(s: string): FlowRun['status'] | null {
  if (s === 'succeeded') return 'ok';
  if (s === 'blocked') return 'blocked';
  if (['failed', 'cancelled', 'timed_out', 'budget_exceeded'].includes(s)) return 'error';
  return null;
}

const CATS = new Set<ToolCategory>(['text', 'data', 'math', 'datetime', 'web', 'code', 'security', 'devops', 'ai', 'productivity', 'finance', 'geo', 'media', 'utility']);
const RISKS = new Set<ToolRisk>(['low', 'medium', 'high']);

/** Server tools run in toolgate, never in the browser. */
export function toolFromApi(t: ApiTool): ToolDef {
  const schema = (t.inputSchema && (t.inputSchema as JSONSchema).type ? t.inputSchema : { type: 'object', properties: {} }) as JSONSchema;
  return {
    id: t.id, name: t.name, description: t.description,
    category: CATS.has(t.category as ToolCategory) ? (t.category as ToolCategory) : 'utility',
    risk: RISKS.has(t.risk as ToolRisk) ? (t.risk as ToolRisk) : 'medium',
    mode: t.mode === 'simulated' ? 'simulated' : 'local',
    input: schema, output: { type: 'object' }, examples: [],
    run: () => { throw new Error(`${t.id} runs on the server (toolgate), not in the browser.`); },
  };
}
