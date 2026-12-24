import { describe, expect, it } from 'vitest';
import { agentFromApi, agentToApi, flowFromApi, flowToApi, runStatusToFlowRun, stepFromApi, stepFromEvent, toolFromApi } from './mappers';
import type { ApiAgent, ApiFlow, ApiRunStep, ApiTool } from './types';
import type { AgentSpec, Flow } from '../../types';

const apiAgent: ApiAgent = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Triage', role: 'super', description: 'd', provider: 'mock', model: 'mock-1',
  systemPrompt: 'sp', temperature: 0.2, tools: ['text-word-count'], subAgents: ['22222222-2222-4222-8222-222222222222'],
  guardrails: ['gr-pii'], memory: 'conversation', context: { maxTokens: 8000, strategy: 'rag', knowledge: ['kb'] },
  outputSchema: null, tags: ['ops'], version: 3, createdAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T11:00:00Z',
};

describe('agent mappers', () => {
  it('maps an API agent to AgentSpec', () => {
    const a = agentFromApi(apiAgent);
    expect(a.id).toBe(apiAgent.id);
    expect(a.subAgents).toEqual(apiAgent.subAgents);
    expect(a.context.strategy).toBe('rag');
    expect(a.outputSchema).toBeUndefined();
    expect(a.updatedAt).toBe('2026-12-22T11:00:00Z');
  });

  it('maps AgentSpec to the API body with only allowed fields (extra=forbid on the server)', () => {
    const spec = agentFromApi(apiAgent) as AgentSpec & { junk?: string };
    spec.junk = 'x';
    const body = agentToApi(spec);
    expect(Object.keys(body).sort()).toEqual(['context', 'description', 'guardrails', 'memory', 'model', 'name', 'provider', 'role', 'subAgents', 'systemPrompt', 'tags', 'temperature', 'tools'].sort());
    expect(body).not.toHaveProperty('id');
    expect(body).not.toHaveProperty('createdAt');
  });

  it('translates local ids to server ids and drops unknown sub agents', () => {
    const spec = { ...agentFromApi(apiAgent), subAgents: ['agent-local1', 'agent-gone'] };
    const body = agentToApi(spec, (id) => (id === 'agent-local1' ? '33333333-3333-4333-8333-333333333333' : id));
    expect(body.subAgents).toEqual(['33333333-3333-4333-8333-333333333333']);
  });

  it('sends outputSchema only when set and clamps temperature to 0-2', () => {
    const spec = { ...agentFromApi(apiAgent), outputSchema: { type: 'object' as const }, temperature: 5 };
    const body = agentToApi(spec);
    expect(body.outputSchema).toEqual({ type: 'object' });
    expect(body.temperature).toBe(2);
  });
});

const apiFlow: ApiFlow = {
  id: '44444444-4444-4444-8444-444444444444', name: 'F', description: '', status: 'draft', version: 2,
  nodes: [{ id: 't', type: 'trigger', position: { x: 1, y: 2 }, data: { label: 'Start' } },
    { id: 'a', type: 'agent', position: { x: 3, y: 4 }, data: { label: 'A', refId: 'agent-local1' } },
    { id: 'o', type: 'output', position: { x: 5, y: 6 }, data: { label: 'Done' } }],
  edges: [{ id: 'e1', source: 't', target: 'a' }, { id: 'e2', source: 'a', target: 'o', sourceHandle: null }],
  createdAt: '2026-12-22T10:00:00Z', updatedAt: '2026-12-22T10:00:00Z',
};

describe('flow mappers', () => {
  it('maps an API flow to Flow and keeps status/version', () => {
    const f = flowFromApi(apiFlow);
    expect(f.nodes).toHaveLength(3);
    expect(f.status).toBe('draft');
    expect(f.version).toBe(2);
    expect(f.edges[1].sourceHandle).toBeUndefined();
  });

  it('drops the null refId/config the API echoes back', () => {
    const f = flowFromApi({ ...apiFlow, nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { label: 'S', refId: null, config: null } as never }] });
    expect(f.nodes[0].data).toEqual({ label: 'S' });
  });

  it('maps a Flow to the API body and translates agent refIds', () => {
    const f: Flow = flowFromApi(apiFlow);
    const body = flowToApi(f, (id) => (id === 'agent-local1' ? 'srv-1' : id));
    expect(Object.keys(body).sort()).toEqual(['description', 'edges', 'name', 'nodes']);
    expect(body.nodes[1].data.refId).toBe('srv-1');
    expect(body.nodes[0].data.refId).toBeUndefined();
    expect(body.edges[1]).not.toHaveProperty('sourceHandle');
  });
});

describe('run mappers', () => {
  it('maps a run step from the API', () => {
    const s: ApiRunStep = { id: 'x', seq: 1, nodeId: 'a', nodeType: 'tool', label: 'Restart', status: 'blocked', input: {}, output: null, note: 'Rejected', latencyMs: 12, startedAt: 'z', finishedAt: null };
    expect(stepFromApi(s)).toEqual({ nodeId: 'a', type: 'tool', label: 'Restart', status: 'blocked', input: {}, output: null, ms: 12, note: 'Rejected', seq: 1 });
  });

  it('maps a step SSE event in camelCase or snake_case', () => {
    const snake = stepFromEvent({ type: 'step', seq: 2, node_id: 'o', node_type: 'output', label: 'Done', status: 'ok', output: { a: 1 }, latency_ms: 5 });
    expect(snake).toMatchObject({ nodeId: 'o', type: 'output', status: 'ok', ms: 5, seq: 2 });
    const camel = stepFromEvent({ type: 'step', step: { seq: 3, nodeId: 't', nodeType: 'trigger', label: 'Go', status: 'ok', latencyMs: 1 } });
    expect(camel).toMatchObject({ nodeId: 't', type: 'trigger', seq: 3 });
    expect(stepFromEvent({ type: 'step' })).toBeNull();
  });

  it('maps server run status to the UI status', () => {
    expect(runStatusToFlowRun('succeeded')).toBe('ok');
    expect(runStatusToFlowRun('blocked')).toBe('blocked');
    for (const s of ['failed', 'cancelled', 'timed_out', 'budget_exceeded']) expect(runStatusToFlowRun(s)).toBe('error');
    expect(runStatusToFlowRun('running')).toBeNull();
    expect(runStatusToFlowRun('waiting_approval')).toBeNull();
  });
});

describe('tool mapper', () => {
  it('maps a toolgate tool to a server-only ToolDef', async () => {
    const t: ApiTool = { id: 'devops-restart-service', name: 'Restart service', description: 'Restarts', category: 'devops', risk: 'high', mode: 'simulated', inputSchema: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'] } };
    const d = toolFromApi(t);
    expect(d.id).toBe('devops-restart-service');
    expect(d.risk).toBe('high');
    expect(d.mode).toBe('simulated');
    expect(d.input.required).toEqual(['service']);
    expect(() => d.run({})).toThrow(/server/);
  });
  it('falls back for unknown categories, risks and native mode', () => {
    const d = toolFromApi({ id: 'x', name: 'X', description: '', category: 'weird', risk: 'odd', mode: 'native', inputSchema: {} });
    expect(d.category).toBe('utility');
    expect(d.risk).toBe('medium');
    expect(d.mode).toBe('local');
    expect(d.input.type).toBe('object');
  });
});
