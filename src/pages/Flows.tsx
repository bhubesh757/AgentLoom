import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowRight, LayoutTemplate, Plus, Trash2, Workflow } from 'lucide-react';
import type { Flow, FlowNodeType } from '../types';
import { uid, useApp } from '../store';
import { navWhenSaved } from '../store/remote';
import { TEMPLATES } from '../content/templates';
import { Badge, Button, Card, Empty, Modal, PageHeader, Stagger, itemVariants, toast } from '../components/ui';
import { NODE_META, NODE_ORDER } from '../components/FlowNodes';

const ago = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

function TypeIcons({ flow }: { flow: Flow }) {
  const types = NODE_ORDER.filter((t) => flow.nodes.some((n) => n.type === t));
  return (
    <div className="flex flex-wrap gap-1" aria-label={`Node types: ${types.map((t) => NODE_META[t].label).join(', ')}`}>
      {types.map((t: FlowNodeType) => {
        const m = NODE_META[t]; const Icon = m.icon;
        return <span key={t} title={m.label} className="grid size-6 place-items-center rounded-md border" style={{ color: m.color, borderColor: `${m.color}33`, background: `${m.color}10` }}><Icon className="size-3" aria-hidden /></span>;
      })}
    </div>
  );
}

export default function Flows() {
  const flows = useApp((s) => s.flows);
  const agents = useApp((s) => s.agents);
  const newFlow = useApp((s) => s.newFlow);
  const deleteFlow = useApp((s) => s.deleteFlow);
  const upsertFlow = useApp((s) => s.upsertFlow);
  const upsertAgent = useApp((s) => s.upsertAgent);
  const nav = useNavigate();
  const [toDelete, setToDelete] = useState<Flow | null>(null);
  const sorted = [...flows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const create = () => { const f = newFlow(); navWhenSaved(nav, 'flows', f.id); };
  const applyTemplate = (tid: string) => {
    const t = TEMPLATES.find((x) => x.id === tid); if (!t) return;
    let added = 0;
    for (const a of t.agents) if (!agents.some((x) => x.id === a.id)) { upsertAgent(a); added++; }
    const ts = new Date().toISOString();
    const f = { ...structuredClone(t.flow), id: uid('flow'), name: `${t.flow.name} (copy)`, createdAt: ts, updatedAt: ts, templateId: t.id } as Flow;
    upsertFlow(f);
    toast(added ? `Created from template, added ${added} agent${added > 1 ? 's' : ''}` : 'Created from template');
    navWhenSaved(nav, 'flows', f.id);
  };

  return (
    <div data-testid="page-flows">
      <PageHeader eyebrow="Workflow manager" title="Flows" subtitle="Wire triggers, agents, tools, guardrails and approvals into a graph, then run it step by step in your browser."
        actions={<Button variant="primary" data-testid="new-flow" onClick={create} icon={<Plus className="size-4" />}>New flow</Button>} />

      {sorted.length === 0 ? (
        <Empty icon={<Workflow className="size-7" />} title="No flows yet" body="Start from a blank canvas or one of the templates below." action={<Button variant="primary" onClick={create} icon={<Plus className="size-4" />}>New flow</Button>} />
      ) : (
        <Stagger className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {sorted.map((f) => (
            <motion.div key={f.id} variants={itemVariants} layout whileHover={{ y: -3 }} transition={{ type: 'spring', stiffness: 400, damping: 30 }} className="group relative">
              <Link to={`/flows/${f.id}`} data-testid={`flow-card-${f.id}`} className="focus-ring block h-full rounded-2xl">
                <Card className="flex h-full flex-col p-5 transition-colors group-hover:border-brand-500/40 group-hover:bg-ink-850/80">
                  <div className="flex items-start gap-3 pr-8">
                    <div className="grid size-9 shrink-0 place-items-center rounded-xl border border-brand-500/30 bg-brand-500/10 text-brand-300"><Workflow className="size-4" aria-hidden /></div>
                    <div className="min-w-0"><h2 className="truncate font-medium">{f.name}</h2><div className="text-xs text-ink-400">Updated {ago(f.updatedAt)}</div></div>
                  </div>
                  <p className="mt-3 line-clamp-2 min-h-[2.5rem] text-sm text-ink-400">{f.description || 'No description yet.'}</p>
                  <div className="mt-4 flex items-center justify-between gap-3">
                    <TypeIcons flow={f} />
                    <Badge>{f.nodes.length} node{f.nodes.length === 1 ? '' : 's'}</Badge>
                  </div>
                </Card>
              </Link>
              <button type="button" aria-label={`Delete ${f.name}`} data-testid={`delete-flow-${f.id}`} onClick={() => setToDelete(f)}
                className="focus-ring absolute right-3 top-3 rounded-lg p-2 text-ink-400 opacity-70 transition hover:bg-red-500/10 hover:text-red-300 group-hover:opacity-100">
                <Trash2 className="size-4" />
              </button>
            </motion.div>
          ))}
        </Stagger>
      )}

      <section className="mt-12" aria-labelledby="tpl-heading">
        <div className="mb-4 flex items-center gap-2"><LayoutTemplate className="size-4 text-brand-300" aria-hidden /><h2 id="tpl-heading" className="font-semibold">Start from a template</h2></div>
        <Stagger className="grid gap-3 md:grid-cols-2">
          {TEMPLATES.map((t) => (
            <motion.button key={t.id} type="button" variants={itemVariants} whileHover={{ y: -2 }} onClick={() => applyTemplate(t.id)} data-testid={`use-template-${t.id}`}
              className="focus-ring group flex items-start gap-4 rounded-2xl border border-ink-700/70 bg-ink-900/60 p-4 text-left transition-colors hover:border-brand-500/40 hover:bg-ink-850">
              <div className="min-w-0 flex-1">
                <div className="font-medium">{t.name}</div>
                <p className="mt-1 line-clamp-2 text-sm text-ink-400">{t.problem}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2"><TypeIcons flow={t.flow} /><span className="text-xs text-ink-400">{t.flow.nodes.length} nodes · {t.agents.length} agents</span></div>
              </div>
              <ArrowRight className="mt-1 size-4 shrink-0 text-ink-400 transition-transform group-hover:translate-x-1 group-hover:text-brand-300" aria-hidden />
            </motion.button>
          ))}
        </Stagger>
      </section>

      <Modal open={!!toDelete} onClose={() => setToDelete(null)} title="Delete flow?">
        <p className="text-sm text-ink-300">"{toDelete?.name}" and its layout will be removed from this browser. Agents used by it stay in your library.</p>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setToDelete(null)}>Cancel</Button>
          <Button variant="danger" data-testid="confirm-delete" icon={<Trash2 className="size-4" />} onClick={() => { if (toDelete) { deleteFlow(toDelete.id); toast(`Deleted "${toDelete.name}"`); } setToDelete(null); }}>Delete</Button>
        </div>
      </Modal>
    </div>
  );
}
