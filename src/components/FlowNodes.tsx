import { createContext, memo, useContext } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { Node, NodeProps, NodeTypes } from '@xyflow/react';
import { Bot, Crown, Flag, GitBranch, PlugZap, ShieldCheck, Shuffle, Sparkles, UserCheck, Wrench, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { FlowNodeData, FlowNodeType, RunStep } from '../types';
import { useApp } from '../store';
import { getTool } from '../lib/tools';
import { cx } from './ui';

export type RFData = FlowNodeData & Record<string, unknown>;
export type RFNode = Node<RFData>;

export interface NodeMeta { label: string; icon: LucideIcon; color: string; blurb: string }

export const NODE_META: Record<FlowNodeType, NodeMeta> = {
  trigger: { label: 'Trigger', icon: Zap, color: '#3ee0d0', blurb: 'Starts the flow with the run input' },
  agent: { label: 'Agent', icon: Bot, color: '#7c5cff', blurb: 'Runs one agent from your library' },
  superAgent: { label: 'Super agent', icon: Crown, color: '#c084fc', blurb: 'Supervisor that delegates to sub-agents' },
  tool: { label: 'Tool', icon: Wrench, color: '#38bdf8', blurb: 'Calls a tool from the catalog' },
  llm: { label: 'LLM call', icon: Sparkles, color: '#f472b6', blurb: 'Single prompt to a model' },
  guardrail: { label: 'Guardrail', icon: ShieldCheck, color: '#34d399', blurb: 'Checks or redacts with a policy' },
  condition: { label: 'Condition', icon: GitBranch, color: '#fbbf24', blurb: 'Branches on an expression' },
  mcp: { label: 'MCP tool', icon: PlugZap, color: '#60a5fa', blurb: 'Calls a tool on an MCP server' },
  transform: { label: 'Transform', icon: Shuffle, color: '#a3e635', blurb: 'Reshapes data with a template' },
  humanApproval: { label: 'Human approval', icon: UserCheck, color: '#fb923c', blurb: 'Pauses until a person approves' },
  output: { label: 'Output', icon: Flag, color: '#e6e9f2', blurb: 'Final result of the run' },
};

export const NODE_ORDER: FlowNodeType[] = ['trigger', 'agent', 'superAgent', 'tool', 'llm', 'guardrail', 'condition', 'mcp', 'transform', 'humanApproval', 'output'];

export function defaultNodeData(type: FlowNodeType): FlowNodeData {
  const label = NODE_META[type].label;
  switch (type) {
    case 'condition': return { label, config: { expression: "severity == 'high'" } };
    case 'transform': return { label, config: { template: 'Summary:\n{{input}}' } };
    case 'llm': return { label, config: { provider: 'mock', model: 'mock-1', prompt: 'You are a helpful assistant. Answer concisely.' } };
    case 'humanApproval': return { label, config: { message: 'Approve this step?' } };
    case 'trigger': return { label: 'Manual trigger' };
    default: return { label };
  }
}

export type RunStatus = RunStep['status'] | 'running';
/** Live run status per node id, provided by the editor while a run is shown. */
export const RunStatusContext = createContext<Record<string, RunStatus>>({});

export const STATUS_COLOR: Record<RunStatus, string> = {
  running: '#7c5cff', ok: '#34d399', blocked: '#fbbf24', error: '#f87171', waiting: '#38bdf8', skipped: '#7d869c',
};

function useSubtitle(type: FlowNodeType, data: FlowNodeData): string {
  const agents = useApp((s) => s.agents);
  const policies = useApp((s) => s.policies);
  const servers = useApp((s) => s.mcpServers);
  const c = data.config ?? {};
  switch (type) {
    case 'agent': case 'superAgent': return agents.find((a) => a.id === data.refId)?.name ?? 'Pick an agent';
    case 'tool': return (data.refId && getTool(data.refId)?.name) || 'Pick a tool';
    case 'guardrail': return policies.find((p) => p.id === data.refId)?.name ?? 'Pick a policy';
    case 'condition': return String(c.expression ?? 'No expression');
    case 'llm': return `${String(c.provider ?? 'mock')} · ${String(c.model ?? 'mock-1')}`;
    case 'mcp': { const s = servers.find((x) => x.id === (c.server ?? data.refId)); return `${s?.name ?? String(c.server ?? 'No server')}${c.tool ? ` · ${String(c.tool)}` : ''}`; }
    case 'transform': return String(c.template ?? '{{input}}').replace(/\s+/g, ' ');
    case 'humanApproval': return String(c.message ?? (Array.isArray(c.approvers) ? `Approvers: ${(c.approvers as string[]).join(', ')}` : 'Waits for a person'));
    case 'trigger': return 'Run input';
    case 'output': return 'Final result';
  }
}

const handleCls = '!size-2.5 !border-2 !border-ink-900 !bg-ink-400 hover:!bg-brand-400 transition-colors';

function FlowNodeCard({ id, type, data, selected }: NodeProps<RFNode>) {
  const t = type as FlowNodeType;
  const meta = NODE_META[t] ?? NODE_META.agent;
  const Icon = meta.icon;
  const status = useContext(RunStatusContext)[id];
  const subtitle = useSubtitle(t, data);
  const ring = status ? STATUS_COLOR[status] : undefined;
  return (
    <div data-testid={`node-${id}`}
      className={cx('group relative w-[220px] rounded-xl border bg-ink-900/95 backdrop-blur shadow-[0_10px_30px_-12px_rgba(0,0,0,.7)] transition-[border-color,box-shadow] duration-200',
        selected ? 'border-brand-400/80' : 'border-ink-700 hover:border-ink-600', status === 'running' && 'animate-pulse')}
      style={ring ? { boxShadow: `0 0 0 2px ${ring}, 0 0 24px -4px ${ring}` } : selected ? { boxShadow: '0 0 0 1px var(--color-brand-400), 0 0 28px -8px var(--color-brand-500)' } : undefined}>
      <div className="absolute inset-x-0 top-0 h-[2px] rounded-t-xl" style={{ background: `linear-gradient(90deg, ${meta.color}, transparent)` }} />
      {t !== 'trigger' && <Handle type="target" position={Position.Left} className={handleCls} />}
      <div className="flex items-start gap-2.5 p-3">
        <div className="grid size-8 shrink-0 place-items-center rounded-lg border" style={{ color: meta.color, borderColor: `${meta.color}40`, background: `${meta.color}14` }}>
          <Icon className="size-4" aria-hidden />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[10px] uppercase tracking-[0.14em] text-ink-400">{meta.label}</div>
          <div className="truncate text-[13px] font-medium text-ink-100" title={data.label}>{data.label}</div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-ink-400" title={subtitle}>{subtitle}</div>
        </div>
        {status && <span className="mt-1 size-2 shrink-0 rounded-full" style={{ background: ring }} aria-label={`Status ${status}`} />}
      </div>
      {t === 'condition' ? (<>
        <Handle id="true" type="source" position={Position.Right} style={{ top: '38%' }} className={cx(handleCls, '!bg-emerald-400')} />
        <Handle id="false" type="source" position={Position.Right} style={{ top: '72%' }} className={cx(handleCls, '!bg-red-400')} />
        <span className="pointer-events-none absolute -right-9 top-[38%] -translate-y-1/2 text-[10px] font-medium text-emerald-300">true</span>
        <span className="pointer-events-none absolute -right-9 top-[72%] -translate-y-1/2 text-[10px] font-medium text-red-300">false</span>
      </>) : t !== 'output' && <Handle type="source" position={Position.Right} className={handleCls} />}
    </div>
  );
}

const Memo = memo(FlowNodeCard);
export const nodeTypes: NodeTypes = Object.fromEntries(NODE_ORDER.map((t) => [t, Memo])) as NodeTypes;
