import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { Boxes, Play, Search, Cpu, FlaskConical } from 'lucide-react';
import type { ToolDef, ToolCategory, ToolRisk } from '../types';
import { TOOLS, TOOL_CATEGORIES, runTool } from '../lib/tools';
import { getSecret } from '../store';
import { Badge, Button, Empty, Input, JsonView, Label, Modal, PageHeader, Textarea, riskTone, cx } from '../components/ui';
import { CatChip } from '../components/CatBits';
import { ServerTools } from '../components/ServerPanels';
import { config } from '../lib/api/config';

const catLabel = (id: string) => TOOL_CATEGORIES.find((c) => c.id === id)?.label ?? id;

function ToolPlayground({ tool }: { tool: ToolDef }) {
  const [text, setText] = useState(() => JSON.stringify(tool.examples[0]?.input ?? {}, null, 2));
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ ok: boolean; value: unknown; ms: number } | null>(null);
  const run = async () => {
    let input: Record<string, unknown>;
    try { input = JSON.parse(text || '{}'); } catch (e) { setRes({ ok: false, value: `Input is not valid JSON: ${(e as Error).message}`, ms: 0 }); return; }
    setBusy(true);
    const r = await runTool(tool.id, input, { getSecret });
    setBusy(false);
    setRes(r.ok ? { ok: true, value: r.output, ms: r.ms } : { ok: false, value: r.error, ms: r.ms });
  };
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold flex items-center gap-2"><FlaskConical className="size-4 text-brand-300" />Try it</h3>
        {tool.examples.length > 1 && (
          <div className="flex gap-1">{tool.examples.map((ex, i) => (
            <Button key={i} size="sm" variant="ghost" onClick={() => setText(JSON.stringify(ex.input, null, 2))}>Example {i + 1}</Button>
          ))}</div>
        )}
      </div>
      <Label htmlFor="tool-input">Input JSON</Label>
      <Textarea id="tool-input" data-testid="tool-input" rows={7} spellCheck={false} className="font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') run(); }} />
      <div className="flex items-center gap-3">
        <Button variant="primary" data-testid="tool-run" onClick={run} disabled={busy} icon={<Play className="size-4" />}>{busy ? 'Running…' : 'Run'}</Button>
        <span className="text-xs text-ink-400">Ctrl/Cmd + Enter</span>
        {res && <span className="ml-auto text-xs text-ink-400 font-mono">{res.ms} ms</span>}
      </div>
      {res && (
        <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} data-testid="tool-output" data-ok={res.ok}>
          {res.ok ? <JsonView value={res.value} className="max-h-72" /> : (
            <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-300 font-mono whitespace-pre-wrap">{String(res.value)}</div>
          )}
        </motion.div>
      )}
    </div>
  );
}

function ToolModal({ tool, onClose }: { tool: ToolDef | null; onClose: () => void }) {
  if (!tool) return null;
  return (
    <Modal open onClose={onClose} title={tool.name} wide>
      <div data-testid="tool-modal" className="space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <code className="text-xs text-ink-400 font-mono">{tool.id}</code>
          <Badge>{catLabel(tool.category)}</Badge>
          <Badge tone={riskTone(tool.risk)}>{tool.risk} risk</Badge>
          <Badge tone={tool.mode === 'local' ? 'cyan' : 'brand'}>{tool.mode}</Badge>
        </div>
        <p className="text-sm text-ink-300 leading-relaxed">{tool.description}</p>
        {tool.mode === 'simulated' && <p className="text-xs text-ink-400">Simulated: returns realistic mock data until the phase 2 backend connects the real service.</p>}
        <div className="grid gap-4 md:grid-cols-2">
          <div><div className="text-xs font-medium text-ink-300 mb-1.5">Input schema</div><JsonView value={tool.input} className="max-h-56" /></div>
          <div><div className="text-xs font-medium text-ink-300 mb-1.5">Output schema</div><JsonView value={tool.output} className="max-h-56" /></div>
        </div>
        {tool.examples.length > 0 && (
          <div><div className="text-xs font-medium text-ink-300 mb-1.5">Examples</div>
            <div className="space-y-2">{tool.examples.map((ex, i) => <JsonView key={i} value={ex} className="max-h-40" />)}</div>
          </div>
        )}
        <div className="border-t border-ink-700 pt-5"><ToolPlayground tool={tool} /></div>
      </div>
    </Modal>
  );
}

export default function Tools() {
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<ToolCategory | 'all'>('all');
  const [risk, setRisk] = useState<ToolRisk | 'all'>('all');
  const [mode, setMode] = useState<'all' | 'local' | 'simulated'>('all');
  const [open, setOpen] = useState<ToolDef | null>(null);

  const list = useMemo(() => {
    const s = q.trim().toLowerCase();
    return TOOLS.filter((t) => (cat === 'all' || t.category === cat) && (risk === 'all' || t.risk === risk) && (mode === 'all' || t.mode === mode)
      && (!s || t.name.toLowerCase().includes(s) || t.id.includes(s) || t.description.toLowerCase().includes(s)));
  }, [q, cat, risk, mode]);
  const visible = list.slice(0, 200);

  return (
    <div data-testid="page-tools">
      <PageHeader eyebrow="Catalog" title={`${TOOLS.length} tools`}
        subtitle="Every tool an agent can call. Local tools run in your browser; simulated tools return realistic data until the backend ships. Open one to read its schema and run it." />

      {config().mode === 'connected' && <ServerTools />}
      <div className="space-y-4 mb-6">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-ink-400" aria-hidden />
          <Input data-testid="tool-search" aria-label="Search tools" placeholder="Search by name, id or what it does" className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Category">
          <CatChip group="cat" active={cat === 'all'} onClick={() => setCat('all')} testId="cat-all">All <span className="text-ink-400">{TOOLS.length}</span></CatChip>
          {TOOL_CATEGORIES.filter((c) => c.count > 0).map((c) => (
            <CatChip group="cat" key={c.id} active={cat === c.id} onClick={() => setCat(c.id)} testId={`cat-${c.id}`}>{c.label} <span className="text-ink-400">{c.count}</span></CatChip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Risk">
            <span className="text-xs text-ink-400 mr-1">Risk</span>
            {(['all', 'low', 'medium', 'high'] as const).map((r) => <CatChip group="risk" key={r} active={risk === r} onClick={() => setRisk(r)} testId={`risk-${r}`}>{r === 'all' ? 'Any' : r}</CatChip>)}
          </div>
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Mode">
            <span className="text-xs text-ink-400 mr-1">Mode</span>
            {(['all', 'local', 'simulated'] as const).map((m) => <CatChip group="mode" key={m} active={mode === m} onClick={() => setMode(m)} testId={`mode-${m}`}>{m === 'all' ? 'Any' : m}</CatChip>)}
          </div>
          <span className="ml-auto text-xs text-ink-400" aria-live="polite" data-testid="tool-count">{list.length} shown</span>
        </div>
      </div>

      {list.length === 0 ? (
        <Empty icon={<Boxes className="size-6" />} title="No tools match" body="Try a shorter search or clear the filters."
          action={<Button size="sm" onClick={() => { setQ(''); setCat('all'); setRisk('all'); setMode('all'); }}>Clear filters</Button>} />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" style={{ contentVisibility: 'auto' }}>
          {visible.map((t, i) => (
            <motion.button key={t.id} type="button" data-testid={`tool-card-${t.id}`} onClick={() => setOpen(t)}
              initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: Math.min(i, 18) * 0.02 }}
              whileHover={{ y: -2 }}
              className="focus-ring text-left rounded-2xl border border-ink-700/70 bg-ink-900/80 p-4 hover:border-brand-500/40 hover:bg-ink-850 transition-colors">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium truncate">{t.name}</div>
                  <code className="block text-[11px] text-ink-400 font-mono truncate">{t.id}</code>
                </div>
                <span className={cx('mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border', t.mode === 'local' ? 'border-cyan-500/25 bg-cyan-500/10 text-cyan-300' : 'border-brand-500/30 bg-brand-500/10 text-brand-300')}><Cpu className="size-4" /></span>
              </div>
              <p className="mt-2 text-xs text-ink-400 line-clamp-2 leading-relaxed">{t.description}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <Badge>{catLabel(t.category)}</Badge>
                <Badge tone={riskTone(t.risk)}>{t.risk}</Badge>
                <Badge tone={t.mode === 'local' ? 'cyan' : 'brand'}>{t.mode}</Badge>
              </div>
            </motion.button>
          ))}
        </div>
      )}
      <ToolModal tool={open} onClose={() => setOpen(null)} />
    </div>
  );
}

