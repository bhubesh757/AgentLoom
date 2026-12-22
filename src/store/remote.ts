/**
 * Backend mode sync: the zustand store stays the UI's model; this layer mirrors every agent/flow
 * write to the API. Updates are optimistic and rolled back on error. Writes run one at a time so a
 * create finishes (and its temp id → server id alias exists) before later writes that refer to it.
 */
import { setRemoteHooks, useApp } from './index';
import type { AgentSpec, Flow } from '../types';
import type { ApiClient } from '../lib/api/client';
import { friendlyMessage } from '../lib/api/errors';
import { agentFromApi, agentToApi, flowFromApi, flowToApi, isServerId } from '../lib/api/mappers';

type Notify = (text: string, tone: 'ok' | 'err') => void;

export function createRemote(api: ApiClient, notify: Notify) {
  const aliases = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  const resolve = (id: string) => aliases.get(id) ?? id;
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const p = queue.then(job, job);
    queue = p.catch(() => undefined);
    return p;
  };
  const fail = (what: string, e: unknown) => notify(`${what}: ${friendlyMessage(e)}`, 'err');

  /** Swap a temp id for the server id across the whole store. */
  function swapAgentId(from: string, to: string) {
    aliases.set(from, to);
    useApp.setState((s) => ({
      agents: s.agents.map((a) => ({ ...a, id: a.id === from ? to : a.id, subAgents: a.subAgents.map((x) => (x === from ? to : x)) })),
      flows: s.flows.map((f) => ({ ...f, nodes: f.nodes.map((n) => (n.data.refId === from ? { ...n, data: { ...n.data, refId: to } } : n)) })),
      projects: s.projects.map((p) => ({ ...p, agentIds: p.agentIds.map((x) => (x === from ? to : x)) })),
      chat: s.chat.map((m) => (m.attachment?.agentId === from ? { ...m, attachment: { ...m.attachment, agentId: to } } : m)),
    }));
  }
  function swapFlowId(from: string, to: string) {
    aliases.set(from, to);
    useApp.setState((s) => ({
      flows: s.flows.map((f) => (f.id === from ? { ...f, id: to } : f)),
      projects: s.projects.map((p) => ({ ...p, flowIds: p.flowIds.map((x) => (x === from ? to : x)) })),
      runs: s.runs.map((r) => (r.flowId === from ? { ...r, flowId: to } : r)),
    }));
  }
  const mergeAgent = (id: string, patch: Partial<AgentSpec>) => useApp.setState((s) => ({ agents: s.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)) }));
  const mergeFlow = (id: string, patch: Partial<Flow>) => useApp.setState((s) => ({ flows: s.flows.map((f) => (f.id === id ? { ...f, ...patch } : f)) }));

  const pushAgent = (a: AgentSpec, prev?: AgentSpec) => enqueue(async () => {
    const id = resolve(a.id);
    const latest = useApp.getState().agents.find((x) => x.id === id) ?? a;
    try {
      if (isServerId(id)) {
        const r = await api.patchAgent(id, agentToApi(latest, resolve));
        mergeAgent(id, { updatedAt: r.updatedAt });
      } else {
        const r = await api.createAgent(agentToApi(latest, resolve));
        swapAgentId(id, r.id);
        mergeAgent(r.id, { createdAt: r.createdAt, updatedAt: r.updatedAt });
      }
    } catch (e) {
      if (prev) mergeAgent(id, prev);
      else useApp.setState((s) => ({ agents: s.agents.filter((x) => x.id !== id) }));
      fail(`Could not save "${a.name}"`, e);
    }
  });

  const pushFlow = (f: Flow, prev?: Flow) => enqueue(async () => {
    const id = resolve(f.id);
    const latest = useApp.getState().flows.find((x) => x.id === id) ?? f;
    try {
      if (isServerId(id)) {
        const r = await api.patchFlow(id, flowToApi(latest, resolve));
        mergeFlow(id, { status: r.status, version: r.version, updatedAt: r.updatedAt });
      } else {
        const r = await api.createFlow(flowToApi(latest, resolve));
        swapFlowId(id, r.id);
        mergeFlow(r.id, { status: r.status, version: r.version, createdAt: r.createdAt, updatedAt: r.updatedAt });
      }
    } catch (e) {
      if (prev) mergeFlow(id, prev);
      else useApp.setState((s) => ({ flows: s.flows.filter((x) => x.id !== id) }));
      fail(`Could not save flow "${f.name}"`, e);
    }
  });

  const hooks = {
    resolve,
    agentSaved: (a: AgentSpec, prev?: AgentSpec) => { void pushAgent(a, prev); },
    agentDeleted: (id: string, snapshot: AgentSpec[]) => {
      if (!isServerId(id)) return;
      void enqueue(async () => {
        try { await api.deleteAgent(id); } catch (e) { useApp.setState({ agents: snapshot }); fail('Could not delete the agent', e); }
      });
    },
    flowSaved: (f: Flow, prev?: Flow) => { void pushFlow(f, prev); },
    flowDeleted: (id: string, snapshot: { flows: Flow[]; projects: import('../types').Project[] }) => {
      if (!isServerId(id)) return;
      void enqueue(async () => {
        try { await api.deleteFlow(id); } catch (e) { useApp.setState(snapshot); fail('Could not delete the flow', e); }
      });
    },
  };

  return {
    api, resolve,
    hooks,
    /** Wait for all pending writes. */
    flush: () => enqueue(async () => undefined),
    async loadAll() {
      useApp.setState({ remote: { status: 'loading' } });
      try {
        const [agents, flows] = await Promise.all([api.listAgents(), api.listFlows()]);
        useApp.setState({ agents: agents.map(agentFromApi), flows: flows.map(flowFromApi), remote: { status: 'ready' } });
      } catch (e) {
        useApp.setState({ remote: { status: 'error', error: friendlyMessage(e) } });
      }
    },
    /** Save pending edits, then validate + publish on the server. Returns the server flow id. Throws ApiError (422 lists errors). */
    async publish(flowId: string): Promise<string> {
      await enqueue(async () => undefined);
      const id = resolve(flowId);
      if (!isServerId(id)) throw new Error('The flow is not saved on the server yet.');
      const r = await api.publishFlow(id);
      mergeFlow(id, { status: r.status, version: r.version });
      return id;
    },
  };
}
export type Remote = ReturnType<typeof createRemote>;

let current: Remote | null = null;
/** The active connection, or null in demo mode / before sign-in. */
export const remote = () => current;
export function connectRemote(api: ApiClient, notify: Notify): Remote {
  current = createRemote(api, notify);
  setRemoteHooks(current.hooks);
  return current;
}
export function disconnectRemote() { current = null; setRemoteHooks(null); }
/** For pages opened with a temp id that has since been saved under a server id. */
export const resolveAlias = (id: string | undefined) => (id && current ? current.resolve(id) : id);

/**
 * Open an item right after creating it. Demo mode: at once. Backend mode: after the POST, at its server id,
 * so the list page never swaps keys while its exit animation runs (that left the router stuck).
 */
export function navWhenSaved(nav: (path: string) => void, kind: 'agents' | 'flows', id: string) {
  const r = current;
  if (!r) { nav(`/${kind}/${id}`); return; }
  void r.flush().then(() => {
    const serverId = r.resolve(id);
    if (isServerId(serverId)) nav(`/${kind}/${serverId}`);
  });
}
