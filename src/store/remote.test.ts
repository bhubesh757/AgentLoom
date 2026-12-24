import { beforeEach, describe, expect, it, vi } from 'vitest';
import { blankAgent, useApp } from './index';
import { connectRemote, disconnectRemote, navWhenSaved, remote } from './remote';
import { ApiError } from '../lib/api/errors';
import type { ApiClient } from '../lib/api/client';
import type { ApiAgent, ApiFlow } from '../lib/api/types';

let n = 0;
const sid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const ts = '2026-12-22T10:00:00Z';
const toApiAgent = (id: string, b: Record<string, unknown>): ApiAgent => ({
  id, name: 'x', role: 'solo', description: '', provider: 'mock', model: 'mock-1', systemPrompt: '', temperature: 0.2, tools: [], subAgents: [],
  guardrails: [], memory: 'none', context: { maxTokens: 8000, strategy: 'sliding-window', knowledge: [] }, tags: [], outputSchema: null,
  version: 1, createdAt: ts, updatedAt: ts, ...b,
} as ApiAgent);
const toApiFlow = (id: string, b: Record<string, unknown>, status: 'draft' | 'published' = 'draft'): ApiFlow => ({ id, name: 'f', description: '', nodes: [], edges: [], status, version: 1, createdAt: ts, updatedAt: ts, ...b } as ApiFlow);

function fakeApi(over: Partial<ApiClient> = {}) {
  const api = {
    listAgents: vi.fn(async () => [toApiAgent(sid(), { name: 'Server agent' })]),
    listFlows: vi.fn(async () => [toApiFlow(sid(), { name: 'Server flow' })]),
    createAgent: vi.fn(async (b) => toApiAgent(sid(), b)),
    patchAgent: vi.fn(async (id, b) => toApiAgent(id, { ...b, version: 2 })),
    deleteAgent: vi.fn(async () => undefined),
    createFlow: vi.fn(async (b) => toApiFlow(sid(), b)),
    patchFlow: vi.fn(async (id, b) => toApiFlow(id, { ...b, version: 2 })),
    deleteFlow: vi.fn(async () => undefined),
    publishFlow: vi.fn(async (id) => toApiFlow(id, {}, 'published')),
    ...over,
  };
  return api as unknown as ApiClient & typeof api;
}

beforeEach(() => {
  disconnectRemote();
  useApp.setState({ agents: [], flows: [], projects: [] });
});

describe('remote sync (backend mode)', () => {
  it('loads agents and flows from the API, replacing local data', async () => {
    const api = fakeApi();
    const notify = vi.fn();
    connectRemote(api, notify);
    await remote()!.loadAll();
    const s = useApp.getState();
    expect(s.agents.map((a) => a.name)).toEqual(['Server agent']);
    expect(s.flows.map((f) => f.name)).toEqual(['Server flow']);
    expect(s.remote.status).toBe('ready');
  });

  it('marks the load as failed with a friendly message', async () => {
    connectRemote(fakeApi({ listAgents: vi.fn(async () => { throw new ApiError({ status: 503, title: 'x' }); }) }), vi.fn());
    await remote()!.loadAll();
    expect(useApp.getState().remote).toMatchObject({ status: 'error' });
    expect(useApp.getState().remote.error).toMatch(/unavailable/i);
  });

  it('creates a new agent on the server and swaps the temp id for the server id everywhere', async () => {
    const api = fakeApi();
    connectRemote(api, vi.fn());
    const a = useApp.getState().newAgent({ name: 'Mine' });
    const sup = blankAgent({ name: 'Boss', role: 'super', subAgents: [a.id] });
    useApp.getState().upsertAgent(sup);
    useApp.getState().upsertFlow({ id: 'flow-tmp', name: 'F', description: '', createdAt: ts, updatedAt: ts,
      nodes: [{ id: 'n', type: 'agent', position: { x: 0, y: 0 }, data: { label: 'A', refId: a.id } }], edges: [] });
    await remote()!.flush();
    const s = useApp.getState();
    const serverA = remote()!.resolve(a.id);
    expect(serverA).not.toBe(a.id);
    expect(s.agents.find((x) => x.id === serverA)?.name).toBe('Mine');
    expect(s.agents.some((x) => x.id === a.id)).toBe(false);
    // super agent was sent with the server id of its sub agent
    expect(vi.mocked(api.createAgent).mock.calls[1][0].subAgents).toEqual([serverA]);
    expect(s.agents.find((x) => x.name === 'Boss')?.subAgents).toEqual([serverA]);
    // flow node refs point to the server agent too
    expect(vi.mocked(api.createFlow).mock.calls[0][0].nodes[0].data.refId).toBe(serverA);
    expect(s.flows[0].nodes[0].data.refId).toBe(serverA);
    expect(remote()!.resolve('flow-tmp')).toBe(s.flows[0].id);
  });

  it('points chat "created agent" cards at the server id', async () => {
    connectRemote(fakeApi(), vi.fn());
    useApp.setState({ chat: [] });
    const a = useApp.getState().newAgent({ name: 'Chatty' });
    useApp.getState().addChat({ role: 'assistant', content: 'made it', attachment: { kind: 'agent', agentId: a.id } });
    await remote()!.flush();
    expect(useApp.getState().chat[0].attachment?.agentId).toBe(remote()!.resolve(a.id));
  });

  it('PATCHes existing server agents and resolves later writes made with the old temp id', async () => {
    const api = fakeApi();
    connectRemote(api, vi.fn());
    const a = useApp.getState().newAgent({ name: 'One' });
    await remote()!.flush();
    useApp.getState().upsertAgent({ ...a, name: 'Two' }); // editor still holds the temp id
    await remote()!.flush();
    const serverId = remote()!.resolve(a.id);
    expect(api.patchAgent).toHaveBeenCalledWith(serverId, expect.objectContaining({ name: 'Two' }));
    expect(useApp.getState().agents.map((x) => x.name)).toEqual(['Two']);
    expect(useApp.getState().agents[0].id).toBe(serverId);
  });

  it('rolls back an optimistic update when the server rejects it', async () => {
    const notify = vi.fn();
    const id = sid();
    const api = fakeApi({ patchAgent: vi.fn(async () => { throw new ApiError({ status: 422, title: 'Validation failed', detail: 'Bad name.' }); }) });
    connectRemote(api, notify);
    useApp.setState({ agents: [{ ...blankAgent({ name: 'Before' }), id }] });
    useApp.getState().upsertAgent({ ...useApp.getState().agents[0], name: 'After' });
    expect(useApp.getState().agents[0].name).toBe('After'); // optimistic
    await remote()!.flush();
    expect(useApp.getState().agents[0].name).toBe('Before');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Bad name.'), 'err');
  });

  it('removes a failed create from the list', async () => {
    connectRemote(fakeApi({ createAgent: vi.fn(async () => { throw new ApiError({ status: 403, title: 'Not allowed' }); }) }), vi.fn());
    useApp.getState().newAgent({ name: 'Nope' });
    await remote()!.flush();
    expect(useApp.getState().agents).toEqual([]);
  });

  it('restores a deleted agent when DELETE fails', async () => {
    const id = sid();
    connectRemote(fakeApi({ deleteAgent: vi.fn(async () => { throw new ApiError({ status: 0, title: 'Network error' }); }) }), vi.fn());
    useApp.setState({ agents: [{ ...blankAgent({ name: 'Keep' }), id }] });
    useApp.getState().deleteAgent(id);
    expect(useApp.getState().agents).toEqual([]);
    await remote()!.flush();
    expect(useApp.getState().agents.map((a) => a.name)).toEqual(['Keep']);
  });

  it('deletes flows on the server', async () => {
    const api = fakeApi();
    const id = sid();
    connectRemote(api, vi.fn());
    useApp.setState({ flows: [{ id, name: 'F', description: '', nodes: [], edges: [], createdAt: ts, updatedAt: ts }] });
    useApp.getState().deleteFlow(id);
    await remote()!.flush();
    expect(api.deleteFlow).toHaveBeenCalledWith(id);
  });

  it('publishes a flow before a run and returns its server id', async () => {
    const api = fakeApi();
    connectRemote(api, vi.fn());
    useApp.getState().upsertFlow({ id: 'flow-x', name: 'F', description: '', nodes: [], edges: [], createdAt: ts, updatedAt: ts });
    const id = await remote()!.publish('flow-x');
    expect(id).toBe(remote()!.resolve('flow-x'));
    expect(api.publishFlow).toHaveBeenCalledWith(id);
    expect(useApp.getState().flows[0].status).toBe('published');
  });

  it('does nothing remote in demo mode (no connection)', () => {
    expect(remote()).toBeNull();
    const a = useApp.getState().newAgent({ name: 'Local' });
    expect(useApp.getState().agents.map((x) => x.id)).toEqual([a.id]);
  });
});

describe('navWhenSaved', () => {
  it('navigates at once in demo mode', () => {
    disconnectRemote();
    const nav = vi.fn();
    navWhenSaved(nav, 'flows', 'flow-1');
    expect(nav).toHaveBeenCalledWith('/flows/flow-1');
  });
  it('waits for the create and navigates to the server id in backend mode', async () => {
    connectRemote(fakeApi(), vi.fn());
    const nav = vi.fn();
    const f = useApp.getState().newFlow();
    navWhenSaved(nav, 'flows', f.id);
    expect(nav).not.toHaveBeenCalled();
    await remote()!.flush(); await Promise.resolve();
    expect(nav).toHaveBeenCalledWith(`/flows/${remote()!.resolve(f.id)}`);
  });
  it('stays put when the create failed', async () => {
    connectRemote(fakeApi({ createAgent: vi.fn(async () => { throw new ApiError({ status: 403, title: 'x' }); }) }), vi.fn());
    const nav = vi.fn();
    const a = useApp.getState().newAgent();
    navWhenSaved(nav, 'agents', a.id);
    await remote()!.flush(); await Promise.resolve();
    expect(nav).not.toHaveBeenCalled();
  });
});
