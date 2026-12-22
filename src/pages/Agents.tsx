import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Bot, Crown, FileJson, GitBranch, MessageSquarePlus, Plus, Search, ShieldCheck, Wrench } from 'lucide-react';
import type { AgentRole, AgentSpec } from '../types';
import { useApp } from '../store';
import { navWhenSaved } from '../store/remote';
import { coerceAgentSpec } from '../lib/agentgen';
import { getProvider } from '../lib/providers';
import { Badge, Button, Card, Empty, Input, Label, Modal, PageHeader, Textarea, cx, toast } from '../components/ui';
import { AgentHierarchy, roleLabel, roleTone } from '../components/AgentHierarchy';

type Tab = 'all' | AgentRole;
const TABS: { id: Tab; label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'super', label: 'Super agents' }, { id: 'sub', label: 'Sub agents' }, { id: 'solo', label: 'Solo' },
];


function AgentCard({ a }: { a: AgentSpec }) {
  const provider = getProvider(a.provider)?.name ?? a.provider;
  return (
    <motion.div layout variants={{ hidden: { opacity: 0, y: 12 }, show: { opacity: 1, y: 0 } }} initial="hidden" animate="show" exit={{ opacity: 0, scale: 0.97 }} whileHover={{ y: -3 }} transition={{ duration: 0.25 }}>
      <Link to={`/agents/${a.id}`} data-testid={`agent-card-${a.id}`} className="focus-ring group block h-full rounded-2xl border border-ink-700/70 bg-ink-900/80 p-5 transition-colors hover:border-brand-500/40 hover:bg-ink-850">
        <div className="flex items-start justify-between gap-3">
          <div className={cx('grid size-10 shrink-0 place-items-center rounded-xl border', a.role === 'super' ? 'border-brand-500/40 bg-brand-500/15 text-brand-300' : a.role === 'sub' ? 'border-cyan-500/30 bg-cyan-500/10 text-cyan-300' : 'border-ink-700 bg-ink-800 text-ink-300')}>
            {a.role === 'super' ? <Crown className="size-5" /> : <Bot className="size-5" />}
          </div>
          <Badge tone={roleTone(a.role)}>{roleLabel(a.role)}</Badge>
        </div>
        <div className="mt-4 font-medium tracking-tight group-hover:text-white">{a.name}</div>
        <p className="mt-1 line-clamp-2 min-h-[2.5rem] text-sm text-ink-400">{a.description || 'No description yet.'}</p>
        <div className="mt-4 truncate font-mono text-[11px] text-ink-400">{provider} · {a.model}</div>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Badge><Wrench className="size-3" />{a.tools.length} tools</Badge>
          <Badge><ShieldCheck className="size-3" />{a.guardrails.length} guardrails</Badge>
          {a.role === 'super' && <Badge tone="brand"><GitBranch className="size-3" />{a.subAgents.length} sub</Badge>}
        </div>
      </Link>
    </motion.div>
  );
}

export default function Agents() {
  const agents = useApp((s) => s.agents);
  const newAgent = useApp((s) => s.newAgent);
  const upsertAgent = useApp((s) => s.upsertAgent);
  const nav = useNavigate();
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importErr, setImportErr] = useState('');

  const counts = useMemo(() => ({ all: agents.length, super: agents.filter((a) => a.role === 'super').length, sub: agents.filter((a) => a.role === 'sub').length, solo: agents.filter((a) => a.role === 'solo').length }), [agents]);
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return agents.filter((a) => (tab === 'all' || a.role === tab) && (!needle || `${a.name} ${a.description} ${a.model} ${a.tags.join(' ')}`.toLowerCase().includes(needle)));
  }, [agents, tab, q]);

  const create = (role: AgentRole) => {
    const a = newAgent(role === 'super' ? { role: 'super', name: 'New super agent', context: { maxTokens: 16000, strategy: 'summarize', knowledge: [] } } : {});
    navWhenSaved(nav, 'agents', a.id);
  };

  const doImport = () => {
    try {
      const raw = JSON.parse(importText);
      const spec = coerceAgentSpec(raw);
      upsertAgent(spec);
      toast(`Imported ${spec.name}`);
      setImportOpen(false); setImportText(''); setImportErr('');
      navWhenSaved(nav, 'agents', spec.id);
    } catch (e) { setImportErr(e instanceof SyntaxError ? 'That is not valid JSON.' : (e as Error).message); }
  };

  return (
    <div data-testid="page-agents">
      <PageHeader eyebrow="Build" title="Agents" subtitle="Solo agents do one job. Super agents split the work, hand it to sub agents, and combine what comes back."
        actions={<>
          <Link to="/chat" className="focus-ring inline-flex h-10 items-center gap-2 rounded-xl px-4 text-sm font-medium text-ink-300 hover:bg-ink-800 hover:text-ink-100"><MessageSquarePlus className="size-4" />Create from chat</Link>
          <Button data-testid="import-agent" icon={<FileJson className="size-4" />} onClick={() => setImportOpen(true)}>Import JSON</Button>
          <Button data-testid="new-super-agent" icon={<Crown className="size-4" />} onClick={() => create('super')}>New super agent</Button>
          <Button data-testid="new-agent" variant="primary" icon={<Plus className="size-4" />} onClick={() => create('solo')}>New agent</Button>
        </>} />

      <div className="mb-6 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div role="tablist" aria-label="Filter agents by role" className="flex gap-1 overflow-x-auto rounded-xl border border-ink-700/70 bg-ink-900/70 p-1">
          {TABS.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} data-testid={`tab-${t.id}`} onClick={() => setTab(t.id)}
              className={cx('focus-ring relative whitespace-nowrap rounded-lg px-3 py-1.5 text-sm transition-colors', tab === t.id ? 'text-white' : 'text-ink-400 hover:text-ink-100')}>
              {tab === t.id && <motion.span layoutId="agents-tab" className="absolute inset-0 rounded-lg bg-ink-800 border border-ink-700" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />}
              <span className="relative">{t.label} <span className="text-ink-400">{counts[t.id]}</span></span>
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <div className="relative flex-1 md:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
            <Input aria-label="Search agents" data-testid="agent-search" placeholder="Search by name, model or tag" value={q} onChange={(e) => setQ(e.target.value)} className="pl-9" />
          </div>
        </div>
      </div>

      {list.length === 0 ? (
        <Empty icon={<Bot className="size-8" />} title={q ? 'No agents match that search' : 'No agents here yet'} body={q ? 'Try a shorter word, or clear the search.' : 'Create one from scratch, import JSON, or describe it in chat.'}
          action={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => create(tab === 'super' ? 'super' : 'solo')}>New agent</Button>} />
      ) : (
        <motion.div layout className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" initial="hidden" animate="show" variants={{ hidden: {}, show: { transition: { staggerChildren: 0.04 } } }}>
          <AnimatePresence mode="popLayout">{list.map((a) => <AgentCard key={a.id} a={a} />)}</AnimatePresence>
        </motion.div>
      )}

      <Card className="mt-10 p-5 md:p-6">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 font-medium"><GitBranch className="size-4 text-brand-300" />Hierarchy</h2>
            <p className="mt-1 text-sm text-ink-400">Each super agent and the sub agents it delegates to.</p>
          </div>
          <Badge tone="brand">{counts.super} super</Badge>
        </div>
        <AgentHierarchy agents={agents} filter={q} />
      </Card>

      <Modal open={importOpen} onClose={() => setImportOpen(false)} title="Import agent JSON" wide>
        <Label htmlFor="import-json" hint="unknown tool ids are dropped">Paste an AgentSpec</Label>
        <Textarea id="import-json" data-testid="import-agent-text" rows={12} className="font-mono text-xs" value={importText} onChange={(e) => { setImportText(e.target.value); setImportErr(''); }}
          placeholder={'{\n  "name": "Invoice Checker",\n  "description": "Checks invoices for errors",\n  "role": "solo",\n  "tools": ["text-word-count"]\n}'} />
        {importErr && <p role="alert" className="mt-2 text-sm text-red-300">{importErr}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setImportOpen(false)}>Cancel</Button>
          <Button variant="primary" data-testid="import-agent-submit" disabled={!importText.trim()} onClick={doImport}>Import</Button>
        </div>
      </Modal>
    </div>
  );
}
