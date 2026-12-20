import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Search, Trash2, X } from 'lucide-react';
import type { FlowNodeType, ProviderId } from '../types';
import { useApp } from '../store';
import { TOOLS } from '../lib/tools';
import { PROVIDERS } from '../lib/providers';
import { Badge, Button, Input, Label, Select, Textarea, cx, riskTone } from './ui';
import { NODE_META } from './FlowNodes';
import type { RFData, RFNode } from './FlowNodes';

function ToolPicker({ value, onPick }: { value?: string; onPick: (id: string) => void }) {
  const [q, setQ] = useState('');
  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    const f = s ? TOOLS.filter((t) => `${t.id} ${t.name} ${t.category} ${t.description}`.toLowerCase().includes(s)) : TOOLS;
    return f.slice(0, 80);
  }, [q]);
  const current = TOOLS.find((t) => t.id === value);
  return (
    <div>
      <Label htmlFor="insp-tool-search">Tool</Label>
      {current && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-brand-500/30 bg-brand-500/10 px-3 py-2 text-sm">
          <span className="truncate">{current.name}</span><Badge tone={riskTone(current.risk)}>{current.risk}</Badge>
        </div>
      )}
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" aria-hidden />
        <Input id="insp-tool-search" data-testid="tool-search" placeholder={`Search ${TOOLS.length} tools`} value={q} onChange={(e) => setQ(e.target.value)} className="pl-9" />
      </div>
      <ul role="listbox" aria-label="Tools" className="mt-2 max-h-64 overflow-y-auto rounded-xl border border-ink-700 bg-ink-950/50 p-1">
        {list.map((t) => (
          <li key={t.id}>
            <button type="button" role="option" aria-selected={t.id === value} data-testid={`pick-tool-${t.id}`} onClick={() => onPick(t.id)}
              className={cx('focus-ring flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors', t.id === value ? 'bg-brand-500/15 text-white' : 'text-ink-300 hover:bg-ink-800')}>
              <span className="min-w-0"><span className="block truncate font-medium text-ink-100">{t.name}</span><span className="block truncate text-[11px] text-ink-400">{t.category} · {t.id}</span></span>
              <Badge tone={riskTone(t.risk)}>{t.risk}</Badge>
            </button>
          </li>
        ))}
        {!list.length && <li className="px-3 py-4 text-center text-xs text-ink-400">No tools match "{q}".</li>}
      </ul>
    </div>
  );
}

export function FlowInspector({ node, onChange, onDelete, onClose }: { node: RFNode; onChange: (d: RFData) => void; onDelete: () => void; onClose: () => void }) {
  const agents = useApp((s) => s.agents);
  const policies = useApp((s) => s.policies);
  const servers = useApp((s) => s.mcpServers);
  const type = node.type as FlowNodeType;
  const meta = NODE_META[type];
  const Icon = meta.icon;
  const d = node.data;
  const c = (d.config ?? {}) as Record<string, unknown>;
  const set = (patch: Partial<RFData>) => onChange({ ...d, ...patch });
  const setCfg = (patch: Record<string, unknown>) => onChange({ ...d, config: { ...c, ...patch } });
  const provider = PROVIDERS.find((p) => p.id === (c.provider ?? 'mock')) ?? PROVIDERS[0];
  const server = servers.find((s) => s.id === (c.server ?? d.refId));

  return (
    <motion.aside data-testid="inspector" aria-label="Node settings" initial={{ x: 24, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 24, opacity: 0 }} transition={{ type: 'spring', stiffness: 380, damping: 34 }}
      className="absolute right-3 top-3 bottom-3 z-20 flex w-[min(340px,calc(100%-1.5rem))] flex-col rounded-2xl glass shadow-2xl">
      <div className="flex items-center gap-3 border-b border-ink-700/70 p-4">
        <div className="grid size-9 place-items-center rounded-lg border" style={{ color: meta.color, borderColor: `${meta.color}40`, background: `${meta.color}14` }}><Icon className="size-4" aria-hidden /></div>
        <div className="min-w-0 flex-1"><div className="text-sm font-semibold">{meta.label}</div><div className="truncate text-xs text-ink-400">{meta.blurb}</div></div>
        <button aria-label="Close settings" onClick={onClose} className="focus-ring rounded-lg p-1.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100"><X className="size-4" /></button>
      </div>
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        <div><Label htmlFor="insp-label">Label</Label><Input id="insp-label" data-testid="node-label" value={d.label} onChange={(e) => set({ label: e.target.value })} /></div>

        {(type === 'agent' || type === 'superAgent') && (() => {
          const opts = type === 'superAgent' ? agents.filter((a) => a.role === 'super') : agents;
          return (
            <div>
              <Label htmlFor="insp-agent" hint={type === 'superAgent' ? 'super agents only' : undefined}>Agent</Label>
              <Select id="insp-agent" data-testid="node-agent" value={d.refId ?? ''} onChange={(e) => set({ refId: e.target.value || undefined })}>
                <option value="">Choose an agent…</option>
                {opts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.role === 'super' ? ` (${a.subAgents.length} sub-agents)` : ''}</option>)}
              </Select>
              {!opts.length && <p className="mt-2 text-xs text-ink-400">No {type === 'superAgent' ? 'super ' : ''}agents yet. Create one on the Agents page.</p>}
              {d.refId && <p className="mt-2 text-xs leading-relaxed text-ink-400">{agents.find((a) => a.id === d.refId)?.description}</p>}
            </div>
          );
        })()}

        {type === 'tool' && <ToolPicker value={d.refId} onPick={(id) => set({ refId: id, label: d.label === meta.label ? (TOOLS.find((t) => t.id === id)?.name ?? d.label) : d.label })} />}

        {type === 'guardrail' && (
          <div>
            <Label htmlFor="insp-policy">Policy</Label>
            <Select id="insp-policy" data-testid="node-policy" value={d.refId ?? ''} onChange={(e) => set({ refId: e.target.value || undefined })}>
              <option value="">Choose a policy…</option>
              {policies.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.stage} · {p.action}</option>)}
            </Select>
          </div>
        )}

        {type === 'condition' && (
          <div>
            <Label htmlFor="insp-expr">Expression</Label>
            <Input id="insp-expr" data-testid="node-expression" className="font-mono" value={String(c.expression ?? '')} onChange={(e) => setCfg({ expression: e.target.value })} placeholder="severity == 'high'" />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {["severity == 'high'", 'amount > 100', "text contains 'refund'"].map((ex) => (
                <button key={ex} type="button" onClick={() => setCfg({ expression: ex })} className="focus-ring rounded-md border border-ink-700 bg-ink-850 px-2 py-1 font-mono text-[11px] text-ink-300 hover:border-brand-500/50 hover:text-ink-100">{ex}</button>
              ))}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-ink-400">Operators: == != &gt; &lt; &gt;= &lt;= contains, joined with &amp;&amp; or ||. Connect the green handle for true and the red one for false.</p>
          </div>
        )}

        {type === 'llm' && (<>
          <div className="grid grid-cols-2 gap-2">
            <div><Label htmlFor="insp-prov">Provider</Label>
              <Select id="insp-prov" value={provider.id} onChange={(e) => { const p = PROVIDERS.find((x) => x.id === e.target.value as ProviderId)!; setCfg({ provider: p.id, model: p.models[0] }); }}>
                {PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select></div>
            <div><Label htmlFor="insp-model">Model</Label>
              <Select id="insp-model" value={String(c.model ?? provider.models[0])} onChange={(e) => setCfg({ model: e.target.value })}>
                {provider.models.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select></div>
          </div>
          <div><Label htmlFor="insp-prompt">System prompt</Label><Textarea id="insp-prompt" rows={6} value={String(c.prompt ?? '')} onChange={(e) => setCfg({ prompt: e.target.value })} /></div>
        </>)}

        {type === 'transform' && (
          <div><Label htmlFor="insp-tpl" hint="{{input}} and run variables">Template</Label>
            <Textarea id="insp-tpl" rows={6} className="font-mono text-xs" value={String(c.template ?? '{{input}}')} onChange={(e) => setCfg({ template: e.target.value })} /></div>
        )}

        {type === 'mcp' && (<>
          <div><Label htmlFor="insp-server">Server</Label>
            <Select id="insp-server" value={server?.id ?? ''} onChange={(e) => { onChange({ ...d, refId: e.target.value || undefined, config: { ...c, server: e.target.value || undefined, tool: undefined } }); }}>
              <option value="">Choose a server…</option>
              {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select></div>
          <div><Label htmlFor="insp-mcptool">Tool name</Label>
            <Input id="insp-mcptool" list="insp-mcptools" className="font-mono" value={String(c.tool ?? '')} onChange={(e) => setCfg({ tool: e.target.value })} placeholder="search_issues" />
            <datalist id="insp-mcptools">{server?.tools.map((t) => <option key={t.name} value={t.name}>{t.description}</option>)}</datalist></div>
          <p className="text-xs text-ink-400">MCP calls are simulated in the browser preview.</p>
        </>)}

        {type === 'humanApproval' && (
          <div><Label htmlFor="insp-msg">Message shown to the approver</Label>
            <Textarea id="insp-msg" rows={3} value={String(c.message ?? '')} onChange={(e) => setCfg({ message: e.target.value })} placeholder="Approve restarting the service?" /></div>
        )}

        {(type === 'trigger' || type === 'output') && (
          <p className="text-xs leading-relaxed text-ink-400">{type === 'trigger' ? 'The run input enters here. Plain text or JSON both work; JSON fields such as severity become variables for conditions.' : 'Whatever reaches this node becomes the final output of the run.'}</p>
        )}
      </div>
      <div className="border-t border-ink-700/70 p-4">
        <Button variant="danger" size="sm" className="w-full" data-testid="delete-node" icon={<Trash2 className="size-3.5" />} onClick={onDelete}>Delete node</Button>
      </div>
    </motion.aside>
  );
}
