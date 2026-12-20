import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AgentSpec, Flow, FlowRun, GuardrailPolicy, MCPServerConn, Project, ProviderId } from '../types';
import { TEMPLATES } from '../content/templates';
import { DEFAULT_POLICIES } from '../lib/guardrails';
import { TOOLS } from '../lib/tools';

export const uid = (p: string) => `${p}-${Math.random().toString(36).slice(2, 8)}${Date.now().toString(36).slice(-3)}`;
const now = () => new Date().toISOString();

export interface ChatMsg { id: string; role: 'user' | 'assistant'; content: string; agentId?: string; createdAt: string; attachment?: { kind: 'agent'; agentId: string } }

export const OWN_MCP_SERVER: MCPServerConn = {
  id: 'mcp-agentloom', name: 'AgentLoom MCP (this app)', url: 'https://api.agentloom.dev/mcp', transport: 'streamable-http', status: 'unknown',
  tools: TOOLS.map((t) => ({ name: t.id, description: t.description })),
};
const SEED_MCP: MCPServerConn[] = [
  { id: 'mcp-github', name: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', transport: 'streamable-http', status: 'disconnected', tools: [{ name: 'search_issues', description: 'Search issues and pull requests' }, { name: 'create_issue', description: 'Open an issue' }] },
  { id: 'mcp-filesystem', name: 'Filesystem (local)', url: 'stdio://npx @modelcontextprotocol/server-filesystem', transport: 'stdio', status: 'disconnected', tools: [{ name: 'read_file', description: 'Read a file' }, { name: 'list_directory', description: 'List a folder' }] },
];

function seed() {
  const agents = TEMPLATES.flatMap((t) => t.agents);
  const flows = TEMPLATES.map((t) => ({ ...t.flow }));
  const projects: Project[] = TEMPLATES.map((t) => ({ id: `proj-${t.id}`, name: t.name, description: t.description, problem: t.problem, flowIds: [t.flow.id], agentIds: t.agents.map((a) => a.id), createdAt: t.flow.createdAt }));
  return { agents, flows, projects };
}

export interface AppState {
  agents: AgentSpec[]; flows: Flow[]; projects: Project[]; policies: GuardrailPolicy[]; mcpServers: MCPServerConn[];
  runs: FlowRun[]; chat: ChatMsg[]; secrets: Record<string, string>;
  settings: { defaultProvider: ProviderId; defaultModel: string; theme: 'dark' | 'light'; onboarded: boolean };
  // agents
  upsertAgent: (a: AgentSpec) => void; deleteAgent: (id: string) => void; newAgent: (partial?: Partial<AgentSpec>) => AgentSpec;
  // flows
  upsertFlow: (f: Flow) => void; deleteFlow: (id: string) => void; newFlow: (name?: string) => Flow; addRun: (r: FlowRun) => void;
  // projects
  upsertProject: (p: Project) => void; deleteProject: (id: string) => void;
  // policies / mcp
  upsertPolicy: (p: GuardrailPolicy) => void; upsertMcp: (m: MCPServerConn) => void; deleteMcp: (id: string) => void;
  // chat / settings
  addChat: (m: Omit<ChatMsg, 'id' | 'createdAt'>) => ChatMsg; clearChat: () => void;
  setSecret: (k: string, v: string) => void; setSettings: (s: Partial<AppState['settings']>) => void;
  exportAll: () => string; importAll: (json: string) => void; resetAll: () => void;
}

export const blankAgent = (partial: Partial<AgentSpec> = {}): AgentSpec => ({
  id: uid('agent'), name: 'New agent', role: 'solo', description: '', provider: 'mock', model: 'mock-1',
  systemPrompt: 'You are a helpful, precise assistant. Think step by step and use tools when they help.', temperature: 0.3,
  tools: [], subAgents: [], guardrails: ['gr-injection', 'gr-pii'], memory: 'conversation',
  context: { maxTokens: 8000, strategy: 'sliding-window', knowledge: [] }, tags: [], createdAt: now(), updatedAt: now(), ...partial,
});

export const useApp = create<AppState>()(persist((set, get) => ({
  ...seed(), policies: DEFAULT_POLICIES, mcpServers: SEED_MCP, runs: [], chat: [], secrets: {},
  settings: { defaultProvider: 'mock', defaultModel: 'mock-1', theme: 'dark', onboarded: false },
  upsertAgent: (a) => set((s) => ({ agents: s.agents.some((x) => x.id === a.id) ? s.agents.map((x) => (x.id === a.id ? { ...a, updatedAt: now() } : x)) : [...s.agents, a] })),
  deleteAgent: (id) => set((s) => ({ agents: s.agents.filter((a) => a.id !== id).map((a) => ({ ...a, subAgents: a.subAgents.filter((x) => x !== id) })) })),
  newAgent: (partial) => { const a = blankAgent({ provider: get().settings.defaultProvider, model: get().settings.defaultModel, ...partial }); get().upsertAgent(a); return a; },
  upsertFlow: (f) => set((s) => ({ flows: s.flows.some((x) => x.id === f.id) ? s.flows.map((x) => (x.id === f.id ? { ...f, updatedAt: now() } : x)) : [...s.flows, f] })),
  deleteFlow: (id) => set((s) => ({ flows: s.flows.filter((f) => f.id !== id), projects: s.projects.map((p) => ({ ...p, flowIds: p.flowIds.filter((x) => x !== id) })) })),
  newFlow: (name = 'Untitled flow') => {
    const f: Flow = { id: uid('flow'), name, description: '', createdAt: now(), updatedAt: now(),
      nodes: [{ id: 'trigger', type: 'trigger', position: { x: 60, y: 200 }, data: { label: 'Manual trigger' } }, { id: 'output', type: 'output', position: { x: 520, y: 200 }, data: { label: 'Output' } }],
      edges: [{ id: 'e-trigger-output', source: 'trigger', target: 'output' }] };
    get().upsertFlow(f); return f;
  },
  addRun: (r) => set((s) => ({ runs: [r, ...s.runs].slice(0, 50) })),
  upsertProject: (p) => set((s) => ({ projects: s.projects.some((x) => x.id === p.id) ? s.projects.map((x) => (x.id === p.id ? p : x)) : [...s.projects, p] })),
  deleteProject: (id) => set((s) => ({ projects: s.projects.filter((p) => p.id !== id) })),
  upsertPolicy: (p) => set((s) => ({ policies: s.policies.some((x) => x.id === p.id) ? s.policies.map((x) => (x.id === p.id ? p : x)) : [...s.policies, p] })),
  upsertMcp: (m) => set((s) => ({ mcpServers: s.mcpServers.some((x) => x.id === m.id) ? s.mcpServers.map((x) => (x.id === m.id ? m : x)) : [...s.mcpServers, m] })),
  deleteMcp: (id) => set((s) => ({ mcpServers: s.mcpServers.filter((m) => m.id !== id) })),
  addChat: (m) => { const msg = { ...m, id: uid('msg'), createdAt: now() }; set((s) => ({ chat: [...s.chat, msg].slice(-200) })); return msg; },
  clearChat: () => set({ chat: [] }),
  setSecret: (k, v) => set((s) => { const secrets = { ...s.secrets }; if (v) secrets[k] = v; else delete secrets[k]; return { secrets }; }),
  setSettings: (x) => set((s) => ({ settings: { ...s.settings, ...x } })),
  exportAll: () => { const { agents, flows, projects, policies, mcpServers } = get(); return JSON.stringify({ version: 1, agents, flows, projects, policies, mcpServers }, null, 2); },
  importAll: (json) => {
    const d = JSON.parse(json);
    if (!d || d.version !== 1 || !Array.isArray(d.agents) || !Array.isArray(d.flows)) throw new Error('Not an AgentLoom export (version 1).');
    set({ agents: d.agents, flows: d.flows, projects: d.projects ?? [], policies: d.policies ?? DEFAULT_POLICIES, mcpServers: d.mcpServers ?? SEED_MCP });
  },
  resetAll: () => set({ ...seed(), policies: DEFAULT_POLICIES, mcpServers: SEED_MCP, runs: [], chat: [] }),
}), { name: 'agentloom-v1', version: 1 }));

export const getSecret = (k: string) => useApp.getState().secrets[k];
