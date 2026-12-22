import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowLeft, Check, Copy, CopyPlus, Crown, Pencil, Save, SearchX, Trash2 } from 'lucide-react';
import type { AgentRole, AgentSpec, ProviderId } from '../types';
import { uid, useApp } from '../store';
import { navWhenSaved, resolveAlias } from '../store/remote';
import { PROVIDERS, getProvider } from '../lib/providers';
import { buildAgentMessages } from '../lib/engine';
import { coerceAgentSpec } from '../lib/agentgen';
import { Badge, Button, Card, Empty, Input, JsonView, Label, Modal, Select, Textarea, cx, toast } from '../components/ui';
import { AgentToolPicker } from '../components/AgentToolPicker';
import { AgentTestPanel } from '../components/AgentTestPanel';
import { roleLabel, roleTone } from '../components/AgentHierarchy';

type Side = 'json' | 'context' | 'test';

export default function AgentEditor() {
  const { id = '' } = useParams();
  const agent = useApp((s) => s.agents.find((a) => a.id === id));
  // Backend mode: a new agent's temp id is swapped for its server id after the first save.
  const alias = resolveAlias(id);
  if (!agent && alias && alias !== id) return <Navigate to={`/agents/${alias}`} replace />;
  if (!agent) {
    return (
      <div data-testid="page-agenteditor">
        <Empty icon={<SearchX className="size-8" />} title="Agent not found" body="It may have been deleted, or the link is from another browser. Agents live in this browser's storage."
          action={<Link to="/agents" className="focus-ring inline-flex h-10 items-center gap-2 rounded-xl border border-ink-700 bg-ink-850 px-4 text-sm hover:bg-ink-800"><ArrowLeft className="size-4" />Back to agents</Link>} />
      </div>
    );
  }
  return <Editor key={agent.id} initial={agent} />;
}

function Editor({ initial }: { initial: AgentSpec }) {
  const nav = useNavigate();
  const agents = useApp((s) => s.agents);
  const policies = useApp((s) => s.policies);
  const secrets = useApp((s) => s.secrets);
  const upsertAgent = useApp((s) => s.upsertAgent);
  const deleteAgent = useApp((s) => s.deleteAgent);
  const [draft, setDraft] = useState<AgentSpec>(initial);
  const [side, setSide] = useState<Side>('json');
  const [confirmDel, setConfirmDel] = useState(false);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initial), [draft, initial]);
  const set = <K extends keyof AgentSpec>(k: K, v: AgentSpec[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const provider = getProvider(draft.provider);

  const save = () => { upsertAgent(draft); toast(`Saved ${draft.name}`); };
  const duplicate = () => {
    const copy: AgentSpec = { ...draft, id: uid('agent'), name: `${draft.name} (copy)`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    upsertAgent(copy); toast('Duplicated'); navWhenSaved(nav, 'agents', copy.id);
  };
  const remove = () => { deleteAgent(initial.id); toast(`Deleted ${initial.name}`); nav('/agents'); };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); upsertAgent(draft); toast(`Saved ${draft.name}`); } };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  }, [draft, upsertAgent]);

  const subCandidates = agents.filter((a) => a.id !== draft.id);

  return (
    <div data-testid="page-agenteditor">
      <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0">
          <Link to="/agents" className="focus-ring mb-2 inline-flex items-center gap-1.5 rounded text-xs text-ink-400 hover:text-ink-100"><ArrowLeft className="size-3.5" />Agents</Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="truncate text-2xl font-semibold tracking-tight md:text-3xl">{draft.name || 'Untitled agent'}</h1>
            <Badge tone={roleTone(draft.role)}>{roleLabel(draft.role)}</Badge>
            {dirty && <Badge tone="amber">Unsaved</Badge>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button data-testid="duplicate-agent" icon={<CopyPlus className="size-4" />} onClick={duplicate}>Duplicate</Button>
          <Button data-testid="delete-agent" variant="danger" icon={<Trash2 className="size-4" />} onClick={() => setConfirmDel(true)}>Delete</Button>
          <Button data-testid="save-agent" variant="primary" icon={<Save className="size-4" />} onClick={save}>Save</Button>
        </div>
      </motion.div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-5">
          <Card className="space-y-4 p-5">
            <h2 className="text-sm font-medium text-ink-200">Identity</h2>
            <div className="grid gap-4 sm:grid-cols-[1fr_180px]">
              <div><Label htmlFor="agent-name">Name</Label><Input id="agent-name" data-testid="agent-name" value={draft.name} onChange={(e) => set('name', e.target.value)} /></div>
              <div><Label htmlFor="agent-role">Role</Label>
                <Select id="agent-role" data-testid="agent-role" value={draft.role} onChange={(e) => { const r = e.target.value as AgentRole; setDraft((d) => ({ ...d, role: r, subAgents: r === 'super' ? d.subAgents : [] })); }}>
                  <option value="solo">Solo</option><option value="super">Super agent</option><option value="sub">Sub agent</option>
                </Select>
              </div>
            </div>
            <div><Label htmlFor="agent-desc">Description</Label><Textarea id="agent-desc" data-testid="agent-description" rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} placeholder="What this agent is for, in one or two sentences." /></div>
          </Card>

          <Card className="space-y-4 p-5">
            <h2 className="text-sm font-medium text-ink-200">Model</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div><Label htmlFor="agent-provider">Provider</Label>
                <Select id="agent-provider" data-testid="agent-provider" value={draft.provider} onChange={(e) => { const p = getProvider(e.target.value as ProviderId); setDraft((d) => ({ ...d, provider: p.id, model: p.models[0] })); }}>
                  {PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </Select>
              </div>
              <div><Label htmlFor="agent-model">Model</Label>
                <Select id="agent-model" data-testid="agent-model" value={draft.model} onChange={(e) => set('model', e.target.value)}>
                  {[...new Set([...(provider?.models ?? []), draft.model])].map((m) => <option key={m} value={m}>{m}</option>)}
                </Select>
              </div>
            </div>
            {provider?.keyName && !secrets[provider.keyName] && (
              <p className="text-xs text-amber-300">No {provider.name} key saved. Add {provider.keyName} under <Link to="/models" className="underline">Models & keys</Link> to run this agent.</p>
            )}
            <div>
              <Label htmlFor="agent-temp" hint={draft.temperature.toFixed(2)}>Temperature</Label>
              <input id="agent-temp" data-testid="agent-temperature" type="range" min={0} max={2} step={0.05} value={draft.temperature} onChange={(e) => set('temperature', Number(e.target.value))} className="focus-ring w-full accent-brand-500" />
              <div className="mt-1 flex justify-between text-[11px] text-ink-400"><span>Precise</span><span>Creative</span></div>
            </div>
            <div><Label htmlFor="agent-prompt">System prompt</Label><Textarea id="agent-prompt" data-testid="agent-prompt" rows={7} className="font-mono text-xs" value={draft.systemPrompt} onChange={(e) => set('systemPrompt', e.target.value)} /></div>
          </Card>

          <Card className="space-y-4 p-5">
            <h2 className="text-sm font-medium text-ink-200">Memory and context</h2>
            <div className="grid gap-4 sm:grid-cols-3">
              <div><Label htmlFor="agent-memory">Memory</Label>
                <Select id="agent-memory" data-testid="agent-memory" value={draft.memory} onChange={(e) => set('memory', e.target.value as AgentSpec['memory'])}>
                  <option value="none">None</option><option value="conversation">Conversation</option><option value="long-term">Long-term</option>
                </Select>
              </div>
              <div><Label htmlFor="agent-strategy">Context strategy</Label>
                <Select id="agent-strategy" data-testid="agent-strategy" value={draft.context.strategy} onChange={(e) => set('context', { ...draft.context, strategy: e.target.value as AgentSpec['context']['strategy'] })}>
                  <option value="full">Full</option><option value="sliding-window">Sliding window</option><option value="summarize">Summarize</option><option value="rag">Retrieval (RAG)</option>
                </Select>
              </div>
              <div><Label htmlFor="agent-maxtokens">Max tokens</Label>
                <Input id="agent-maxtokens" data-testid="agent-max-tokens" type="number" min={256} step={256} value={draft.context.maxTokens} onChange={(e) => set('context', { ...draft.context, maxTokens: Math.max(0, Number(e.target.value) || 0) })} />
              </div>
            </div>
          </Card>

          <Card className="space-y-3 p-5">
            <div className="flex items-center justify-between"><h2 className="text-sm font-medium text-ink-200">Tools</h2><Badge>{draft.tools.length} selected</Badge></div>
            <AgentToolPicker value={draft.tools} onChange={(ids) => set('tools', ids)} />
          </Card>

          {draft.role === 'super' && (
            <Card className="space-y-3 p-5" data-testid="subagent-picker">
              <div className="flex items-center justify-between"><h2 className="flex items-center gap-2 text-sm font-medium text-ink-200"><Crown className="size-4 text-brand-300" />Sub agents</h2><Badge tone="brand">{draft.subAgents.length} linked</Badge></div>
              <p className="text-xs text-ink-400">This agent hands each part of a task to the agents you tick, then combines their answers.</p>
              {subCandidates.length === 0 ? <p className="text-sm text-ink-400">Create another agent first.</p> : (
                <div className="grid max-h-64 gap-1.5 overflow-y-auto sm:grid-cols-2">
                  {subCandidates.map((a) => {
                    const on = draft.subAgents.includes(a.id);
                    return (
                      <button type="button" key={a.id} role="checkbox" aria-checked={on} data-testid={`subagent-option-${a.id}`}
                        onClick={() => set('subAgents', on ? draft.subAgents.filter((x) => x !== a.id) : [...draft.subAgents, a.id])}
                        className={cx('focus-ring flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-sm transition-colors', on ? 'border-brand-500/40 bg-brand-500/10' : 'border-ink-700 hover:bg-ink-850')}>
                        <span className={cx('grid size-4 shrink-0 place-items-center rounded border', on ? 'border-brand-400 bg-brand-500 text-white' : 'border-ink-600')}>{on && <Check className="size-3" />}</span>
                        <span className="min-w-0 flex-1 truncate">{a.name}</span><Badge tone={roleTone(a.role)}>{a.role}</Badge>
                      </button>
                    );
                  })}
                </div>
              )}
            </Card>
          )}

          <Card className="space-y-3 p-5">
            <h2 className="text-sm font-medium text-ink-200">Guardrails</h2>
            <div className="divide-y divide-ink-800">
              {policies.map((p) => {
                const on = draft.guardrails.includes(p.id);
                return (
                  <label key={p.id} className="flex cursor-pointer items-center justify-between gap-3 py-2.5">
                    <span className="min-w-0"><span className="block text-sm">{p.name}</span><span className="block text-xs text-ink-400">{p.stage} · {p.action}{!p.enabled && ' · disabled globally'}</span></span>
                    <span className="relative inline-flex shrink-0">
                      <input type="checkbox" role="switch" data-testid={`guardrail-toggle-${p.id}`} className="peer sr-only" checked={on}
                        onChange={() => set('guardrails', on ? draft.guardrails.filter((x) => x !== p.id) : [...draft.guardrails, p.id])} />
                      <span className="h-5 w-9 rounded-full bg-ink-700 transition-colors peer-checked:bg-brand-500 peer-focus-visible:ring-2 peer-focus-visible:ring-brand-400" />
                      <span className="absolute left-0.5 top-0.5 size-4 rounded-full bg-white transition-transform peer-checked:translate-x-4" />
                    </span>
                  </label>
                );
              })}
            </div>
          </Card>
        </div>

        <div className="lg:sticky lg:top-0 lg:self-start">
          <Card className="p-5">
            <div role="tablist" aria-label="Agent details" className="mb-4 flex gap-1 rounded-xl border border-ink-700/70 bg-ink-950/50 p-1">
              {([['json', 'JSON'], ['context', 'Context preview'], ['test', 'Test']] as [Side, string][]).map(([k, l]) => (
                <button key={k} role="tab" aria-selected={side === k} data-testid={`side-tab-${k}`} onClick={() => setSide(k)}
                  className={cx('focus-ring relative flex-1 rounded-lg px-3 py-1.5 text-sm', side === k ? 'text-white' : 'text-ink-400 hover:text-ink-100')}>
                  {side === k && <motion.span layoutId="editor-side-tab" className="absolute inset-0 rounded-lg border border-ink-700 bg-ink-800" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />}
                  <span className="relative">{l}</span>
                </button>
              ))}
            </div>
            <motion.div key={side} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }}>
              {side === 'json' && <JsonPane draft={draft} onApply={setDraft} />}
              {side === 'context' && <ContextPane draft={draft} />}
              {side === 'test' && <AgentTestPanel agent={draft} />}
            </motion.div>
          </Card>
        </div>
      </div>

      <Modal open={confirmDel} onClose={() => setConfirmDel(false)} title={`Delete ${initial.name}?`}>
        <p className="text-sm text-ink-300">This removes the agent from this browser and unlinks it from any super agent. Flows that use it will show "Agent not found" until you pick another.</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmDel(false)}>Cancel</Button>
          <Button variant="danger" data-testid="confirm-delete-agent" icon={<Trash2 className="size-4" />} onClick={remove}>Delete agent</Button>
        </div>
      </Modal>
    </div>
  );
}

function JsonPane({ draft, onApply }: { draft: AgentSpec; onApply: (a: AgentSpec) => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const [copied, setCopied] = useState(false);
  const json = JSON.stringify(draft, null, 2);

  const copy = async () => {
    try { await navigator.clipboard.writeText(json); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { toast('Copy failed. Select the text instead.', 'err'); }
  };
  const apply = () => {
    try {
      const raw = JSON.parse(text) as Partial<AgentSpec>;
      const c = coerceAgentSpec(raw, draft.description);
      // Keep identity and fields coerceAgentSpec does not cover.
      const next: AgentSpec = {
        ...draft, ...c, id: draft.id, createdAt: draft.createdAt,
        description: typeof raw.description === 'string' ? raw.description : draft.description,
        provider: PROVIDERS.some((p) => p.id === raw.provider) ? raw.provider! : draft.provider,
        model: typeof raw.model === 'string' && raw.model ? raw.model : draft.model,
        subAgents: Array.isArray(raw.subAgents) ? raw.subAgents.filter((x): x is string => typeof x === 'string' && x !== draft.id) : draft.subAgents,
        guardrails: Array.isArray(raw.guardrails) ? raw.guardrails.filter((x): x is string => typeof x === 'string') : draft.guardrails,
        memory: raw.memory && ['none', 'conversation', 'long-term'].includes(raw.memory) ? raw.memory : draft.memory,
        context: raw.context && typeof raw.context === 'object' ? { ...draft.context, ...raw.context } : draft.context,
        outputSchema: raw.outputSchema ?? draft.outputSchema,
      };
      onApply(next); setEditing(false); setErr(''); toast('JSON applied. Save to keep it.');
    } catch (e) { setErr(e instanceof SyntaxError ? `Invalid JSON: ${e.message}` : (e as Error).message); }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-ink-400">AgentSpec · live</span>
        <div className="flex gap-1.5">
          {!editing && <Button size="sm" variant="ghost" data-testid="json-copy" icon={copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />} onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>}
          {!editing ? <Button size="sm" data-testid="json-edit" icon={<Pencil className="size-3.5" />} onClick={() => { setText(json); setEditing(true); setErr(''); }}>Edit</Button>
            : <><Button size="sm" variant="ghost" onClick={() => { setEditing(false); setErr(''); }}>Cancel</Button><Button size="sm" variant="primary" data-testid="json-apply" onClick={apply}>Apply</Button></>}
        </div>
      </div>
      {editing ? <Textarea aria-label="Agent JSON" data-testid="json-editor" rows={22} spellCheck={false} className="font-mono text-[12px]" value={text} onChange={(e) => { setText(e.target.value); setErr(''); }} />
        : <JsonView value={json} className="max-h-[70vh]" />}
      {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
    </div>
  );
}

function ContextPane({ draft }: { draft: AgentSpec }) {
  const msgs = useMemo(() => buildAgentMessages(draft, '{user input}'), [draft]);
  const system = msgs[0].content;
  const tokens = Math.ceil(system.length / 4);
  const budget = Math.max(1, draft.context.maxTokens);
  const pct = Math.min(100, (tokens / budget) * 100);
  const tone = pct > 85 ? 'bg-red-400' : pct > 60 ? 'bg-amber-400' : 'bg-brand-400';
  return (
    <div className="space-y-4" data-testid="context-preview">
      <div>
        <div className="mb-1.5 flex items-center justify-between text-xs"><span className="text-ink-300">System prompt budget</span><span className="font-mono text-ink-400" data-testid="context-tokens">~{tokens.toLocaleString()} / {budget.toLocaleString()} tokens</span></div>
        <div className="h-2 overflow-hidden rounded-full bg-ink-800" role="progressbar" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={tokens} aria-label="System prompt tokens used">
          <motion.div className={cx('h-full rounded-full', tone)} initial={{ width: 0 }} animate={{ width: `${pct}%` }} transition={{ duration: 0.5 }} />
        </div>
        <p className="mt-1.5 text-[11px] text-ink-400">Estimate: characters divided by 4. Leaves ~{Math.max(0, budget - tokens).toLocaleString()} tokens for input, history and tool results ({draft.context.strategy}).</p>
      </div>
      <div>
        <div className="mb-1.5 text-xs text-ink-400">Assembled system message</div>
        <JsonView value={system} className="max-h-[55vh] whitespace-pre-wrap" />
      </div>
    </div>
  );
}
