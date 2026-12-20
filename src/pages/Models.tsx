import { useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { KeyRound, Download, Upload, RotateCcw, Lock, Zap, Trash2 } from 'lucide-react';
import type { ProviderId } from '../types';
import { PROVIDERS, complete, type ProviderInfo } from '../lib/providers';
import { useApp } from '../store';
import { Badge, Button, Card, Input, Label, Modal, PageHeader, Select, Stagger, itemVariants, toast } from '../components/ui';
import { CatSectionTitle } from '../components/CatBits';

const mask = (k: string) => (k.length <= 8 ? '••••••••' : `${k.slice(0, 4)}••••••••${k.slice(-4)}`);

function ProviderCard({ p }: { p: ProviderInfo }) {
  const secrets = useApp((s) => s.secrets); const setSecret = useApp((s) => s.setSecret);
  const saved = p.keyName ? secrets[p.keyName] : undefined;
  const [draft, setDraft] = useState('');
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null); const [busy, setBusy] = useState(false);
  const ready = !p.keyName || !!saved;
  const run = async () => {
    setBusy(true); setTest(null);
    try {
      const r = await complete({ provider: p.id, model: p.models[0], messages: [{ role: 'user', content: 'Reply with the single word: pong' }], maxTokens: 8, temperature: 0 }, (n) => useApp.getState().secrets[n]);
      setTest({ ok: true, text: `OK in ${r.latencyMs} ms · ${r.text.slice(0, 60)}` });
    } catch (e) { setTest({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    setBusy(false);
  };
  return (
    <motion.div variants={itemVariants} whileHover={{ y: -2 }} data-testid={`provider-${p.id}`}>
      <Card className="p-5 h-full flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div><div className="font-medium">{p.name}</div><p className="text-xs text-ink-400 mt-0.5">{p.note}</p></div>
          {!p.keyName ? <Badge tone="cyan">No key needed</Badge> : saved ? <Badge tone="green">Key saved</Badge> : <Badge>No key</Badge>}
        </div>
        <div className="mt-3 flex flex-wrap gap-1">{p.models.map((m) => <code key={m} className="rounded-md bg-ink-850 border border-ink-700 px-1.5 py-0.5 text-[11px] text-ink-300">{m}</code>)}</div>
        {p.keyName && (
          <div className="mt-4">
            <Label htmlFor={`key-${p.id}`} hint={p.keyName}>API key</Label>
            {saved ? (
              <div className="flex items-center gap-2">
                <code className="flex-1 truncate rounded-xl border border-ink-700 bg-ink-950/70 px-3 h-10 leading-10 text-xs font-mono" data-testid={`key-masked-${p.id}`}>{mask(saved)}</code>
                <Button size="sm" variant="danger" data-testid={`key-remove-${p.id}`} icon={<Trash2 className="size-3.5" />} onClick={() => { setSecret(p.keyName!, ''); setTest(null); toast(`${p.name} key removed`); }}>Remove</Button>
              </div>
            ) : (
              <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (!draft.trim()) return; setSecret(p.keyName!, draft.trim()); setDraft(''); toast(`${p.name} key saved`); }}>
                <Input id={`key-${p.id}`} data-testid={`key-${p.id}`} type="password" autoComplete="off" spellCheck={false} placeholder="Paste your key" value={draft} onChange={(e) => setDraft(e.target.value)} />
                <Button type="submit" size="md" data-testid={`key-save-${p.id}`} disabled={!draft.trim()}>Save</Button>
              </form>
            )}
          </div>
        )}
        <div className="mt-auto pt-4 flex items-center gap-3">
          <Button size="sm" data-testid={`test-${p.id}`} onClick={run} disabled={busy || !ready} icon={<Zap className="size-3.5" />}>{busy ? 'Testing…' : 'Test'}</Button>
          {test && <span role="status" data-testid={`test-result-${p.id}`} className={test.ok ? 'text-xs text-emerald-300 truncate' : 'text-xs text-red-300 line-clamp-2'}>{test.text}</span>}
        </div>
      </Card>
    </motion.div>
  );
}

export default function Models() {
  const { settings, setSettings, exportAll, importAll, resetAll } = useApp();
  const [confirm, setConfirm] = useState(false); const file = useRef<HTMLInputElement>(null);
  const provider = PROVIDERS.find((p) => p.id === settings.defaultProvider) ?? PROVIDERS[0];
  const download = () => {
    const blob = new Blob([exportAll()], { type: 'application/json' }); const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `agentloom-workspace-${new Date().toISOString().slice(0, 10)}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Workspace exported');
  };
  const onImport = async (f?: File) => {
    if (!f) return;
    try { importAll(await f.text()); toast('Workspace imported'); } catch (e) { toast(e instanceof Error ? e.message : 'Import failed', 'err'); }
    if (file.current) file.current.value = '';
  };
  return (
    <div data-testid="page-models">
      <PageHeader eyebrow="Settings" title="Models & keys" subtitle="Bring your own provider keys. The mock model runs offline with no key, so every flow works out of the box." />

      <Card className="p-4 mb-6 flex items-start gap-3 border-brand-500/25 bg-brand-500/5">
        <Lock className="size-4 mt-0.5 text-brand-300 shrink-0" />
        <p className="text-sm text-ink-300" data-testid="security-note">Keys are stored only in this browser's localStorage and sent directly to the provider. Nothing passes through an AgentLoom server. Phase 2 moves keys to a server-side vault.</p>
      </Card>

      <Card className="p-5 mb-8">
        <CatSectionTitle title="Defaults" sub="New agents start with this provider and model." />
        <div className="grid gap-4 sm:grid-cols-2 max-w-2xl">
          <div><Label htmlFor="default-provider">Default provider</Label>
            <Select id="default-provider" data-testid="default-provider" value={settings.defaultProvider}
              onChange={(e) => { const p = PROVIDERS.find((x) => x.id === e.target.value)!; setSettings({ defaultProvider: p.id as ProviderId, defaultModel: p.models[0] }); }}>
              {PROVIDERS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select></div>
          <div><Label htmlFor="default-model">Default model</Label>
            <Select id="default-model" data-testid="default-model" value={settings.defaultModel} onChange={(e) => setSettings({ defaultModel: e.target.value })}>
              {provider.models.map((m) => <option key={m} value={m}>{m}</option>)}
            </Select></div>
        </div>
      </Card>

      <CatSectionTitle title="Providers" sub={`${PROVIDERS.length} supported`} right={<KeyRound className="size-4 text-ink-400" />} />
      <Stagger className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{PROVIDERS.map((p) => <ProviderCard key={p.id} p={p} />)}</Stagger>

      <section className="mt-12">
        <CatSectionTitle title="Data" sub="Agents, flows, projects, policies and MCP servers. Keys are never included in exports." />
        <Card className="p-5 flex flex-wrap gap-3">
          <Button data-testid="export-all" onClick={download} icon={<Download className="size-4" />}>Export workspace</Button>
          <Button onClick={() => file.current?.click()} icon={<Upload className="size-4" />}>Import workspace</Button>
          <input ref={file} type="file" accept="application/json,.json" className="sr-only" aria-label="Import workspace file" data-testid="import-all" onChange={(e) => onImport(e.target.files?.[0])} />
          <Button variant="danger" data-testid="reset-all" onClick={() => setConfirm(true)} icon={<RotateCcw className="size-4" />}>Reset demo data</Button>
        </Card>
      </section>

      <Modal open={confirm} onClose={() => setConfirm(false)} title="Reset demo data?">
        <p className="text-sm text-ink-300">This replaces your agents, flows, projects, policies and MCP servers with the original demo set and clears run history and chat. Saved keys are kept. Export first if you want a copy.</p>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" data-testid="reset-confirm" onClick={() => { resetAll(); setConfirm(false); toast('Demo data restored'); }}>Reset</Button>
        </div>
      </Modal>
    </div>
  );
}
