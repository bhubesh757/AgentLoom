import { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Loader2, Play, ShieldAlert } from 'lucide-react';
import type { AgentSpec } from '../types';
import { useApp } from '../store';
import { runAgent } from '../lib/engine';
import { Badge, Button, JsonView, Label, Textarea } from './ui';

type Result = { reply?: string; tools: { tool: string; ok: boolean; output: unknown }[]; subAgents: { agent: string; output: unknown; blocked?: string }[]; blocked?: string; denied: string[]; error?: string; latencyMs?: number };

/** Runs the draft agent with the store's agents, policies and keys. High-risk approvals are auto-denied in test mode. */
export function AgentTestPanel({ agent }: { agent: AgentSpec }) {
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);

  const run = async () => {
    if (!input.trim() || busy) return;
    setBusy(true); setRes(null);
    const denied: string[] = [];
    const { agents, policies, secrets } = useApp.getState();
    const others = agents.filter((a) => a.id !== agent.id);
    try {
      const r = await runAgent(agent, input, {
        agents: [...others, agent], policies, getKey: (k) => secrets[k],
        approve: async (what) => { denied.push(what); return false; },
      });
      const out = (r.output ?? {}) as { reply?: string; tools?: Result['tools']; subAgents?: Result['subAgents']; latencyMs?: number };
      setRes({ reply: out.reply, tools: (out.tools ?? r.calls) as Result['tools'], subAgents: out.subAgents ?? [], blocked: r.blocked, denied, latencyMs: out.latencyMs });
    } catch (e) {
      setRes({ tools: [], subAgents: [], denied, error: (e as Error).message });
    } finally { setBusy(false); }
  };

  return (
    <div data-testid="agent-test" className="space-y-4">
      <div className="flex items-start gap-2 rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-200">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
        <span>Test mode: high-risk tools and approval steps are denied automatically, so nothing with side effects runs. Unsaved edits are used.</span>
      </div>
      <div>
        <Label htmlFor="agent-test-input">Test input</Label>
        <Textarea id="agent-test-input" data-testid="agent-test-input" rows={4} value={input} onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) run(); }} placeholder="Paste a sample message, ticket or document. Ctrl+Enter runs it." />
      </div>
      <Button variant="primary" data-testid="agent-test-run" onClick={run} disabled={busy || !input.trim()} icon={busy ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}>{busy ? 'Running' : 'Run'}</Button>

      <AnimatePresence>
        {res && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="space-y-3" data-testid="agent-test-result" aria-live="polite">
            {res.error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">{res.error}</div>}
            {res.blocked && <div data-testid="agent-test-blocked" className="rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200"><div className="mb-1 font-medium">Blocked by a guardrail</div>{res.blocked}</div>}
            {res.denied.length > 0 && <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-200">Auto-denied in test mode: {res.denied.join('; ')}</div>}
            {res.reply !== undefined && (
              <div>
                <div className="mb-1.5 flex items-center justify-between text-xs text-ink-400"><span>Reply</span>{res.latencyMs !== undefined && <span>{res.latencyMs} ms</span>}</div>
                <div data-testid="agent-test-reply" className="whitespace-pre-wrap rounded-xl border border-ink-700 bg-ink-850 p-3 text-sm">{res.reply}</div>
              </div>
            )}
            {res.tools.length > 0 && (
              <div>
                <div className="mb-1.5 text-xs text-ink-400">Tool calls ({res.tools.length})</div>
                <div className="space-y-2">{res.tools.map((c, i) => (
                  <details key={i} className="rounded-xl border border-ink-700 bg-ink-900">
                    <summary className="focus-ring flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-sm"><span className="font-mono text-xs">{c.tool}</span><Badge tone={c.ok ? 'green' : 'red'}>{c.ok ? 'ok' : 'error'}</Badge></summary>
                    <JsonView value={c.output} className="m-2 max-h-48" />
                  </details>
                ))}</div>
              </div>
            )}
            {res.subAgents.length > 0 && (
              <div>
                <div className="mb-1.5 text-xs text-ink-400">Sub agent results ({res.subAgents.length})</div>
                <div className="space-y-2">{res.subAgents.map((s, i) => (
                  <details key={i} className="rounded-xl border border-ink-700 bg-ink-900">
                    <summary className="focus-ring flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2 text-sm">{s.agent}<Badge tone={s.blocked ? 'red' : 'cyan'}>{s.blocked ? 'blocked' : 'done'}</Badge></summary>
                    {s.blocked ? <p className="px-3 pb-3 text-sm text-red-200">{s.blocked}</p> : <JsonView value={s.output} className="m-2 max-h-48" />}
                  </details>
                ))}</div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
