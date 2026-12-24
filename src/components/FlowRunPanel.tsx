import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ChevronDown, Loader2, Play, Square, UserCheck, X } from 'lucide-react';
import type { Flow, FlowRun, RunStep } from '../types';
import { useApp } from '../store';
import { runFlow } from '../lib/engine';
import { config } from '../lib/api/config';
import { eventBases, getApi } from '../lib/api';
import { session } from '../lib/api/auth';
import { friendlyMessage } from '../lib/api/errors';
import { runOnServer } from '../lib/api/runner';
import { remote } from '../store/remote';
import { Badge, Button, JsonView, Label, Textarea, cx } from './ui';
import { NODE_META, STATUS_COLOR } from './FlowNodes';
import type { RunStatus } from './FlowNodes';

const statusTone = { ok: 'green', blocked: 'amber', error: 'red', waiting: 'cyan', skipped: 'neutral' } as const;

function StepRow({ step, index }: { step: RunStep; index: number }) {
  const [open, setOpen] = useState(false);
  const meta = NODE_META[step.type];
  const Icon = meta.icon;
  return (
    <motion.li layout initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} transition={{ type: 'spring', stiffness: 420, damping: 32 }}
      data-testid={`run-step-${step.nodeId}`} data-status={step.status} className="relative pl-7">
      <span className="absolute left-[9px] top-6 bottom-[-10px] w-px bg-ink-700" aria-hidden />
      <span className="absolute left-0 top-2.5 grid size-[19px] place-items-center rounded-full border-2 border-ink-900" style={{ background: STATUS_COLOR[step.status] }} aria-hidden>
        <span className="text-[9px] font-bold text-ink-950">{index + 1}</span>
      </span>
      <div className="rounded-xl border border-ink-700 bg-ink-900/80">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-ring flex w-full items-center gap-2.5 rounded-xl p-2.5 text-left">
          <Icon className="size-4 shrink-0" style={{ color: meta.color }} aria-hidden />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><span className="truncate text-sm font-medium">{step.label}</span><Badge tone={statusTone[step.status]}>{step.status}</Badge></div>
            {step.note && <div className="mt-0.5 truncate text-xs text-ink-400" title={step.note}>{step.note}</div>}
          </div>
          <span className="font-mono text-[11px] text-ink-400">{step.ms} ms</span>
          <ChevronDown className={cx('size-4 text-ink-400 transition-transform', open && 'rotate-180')} aria-hidden />
        </button>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
              <div className="space-y-2 px-2.5 pb-2.5">
                <div><div className="mb-1 text-[10px] uppercase tracking-wider text-ink-400">Input</div><JsonView value={step.input} className="max-h-48 text-[11px]" /></div>
                <div><div className="mb-1 text-[10px] uppercase tracking-wider text-ink-400">Output</div><JsonView value={step.output} className="max-h-48 text-[11px]" /></div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.li>
  );
}

export function FlowRunPanel({ flow, initialInput, onStatus, onClose }: { flow: Flow; initialInput: string; onStatus: (s: Record<string, RunStatus>) => void; onClose: () => void }) {
  const agents = useApp((s) => s.agents);
  const policies = useApp((s) => s.policies);
  const addRun = useApp((s) => s.addRun);
  const [input, setInput] = useState(initialInput);
  const [steps, setSteps] = useState<RunStep[]>([]);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<FlowRun | null>(null);
  const [approval, setApproval] = useState<{ what: string; detail?: string; resolve: (ok: boolean) => void } | null>(null);
  const [serverError, setServerError] = useState('');
  const [deciding, setDeciding] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<string | null>(null);
  const connected = config().mode === 'connected';
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => { abortRef.current?.abort(); onStatus({}); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); }, [steps.length, approval, result]);

  /** Backend mode: save + publish, start on the server, follow live over SSE. */
  const startServer = async () => {
    const api = getApi(); const r = remote();
    if (!api || !r) return;
    const ac = new AbortController(); abortRef.current = ac; runIdRef.current = null;
    setSteps([]); setResult(null); setServerError(''); setRunning(true);
    const status: Record<string, RunStatus> = {};
    const trigger = flow.nodes.find((n) => n.type === 'trigger');
    if (trigger) status[trigger.id] = 'running';
    onStatus({ ...status });
    try {
      const flowId = await r.publish(flow.id);
      const run = await runOnServer({
        api, flowId, input, bases: eventBases(), getToken: session.getToken, signal: ac.signal,
        onRunId: (id) => { runIdRef.current = id; },
        onStep: (step) => {
          // a waiting step (approval) is finished later under the same seq: replace it in place
          setSteps((s) => (step.seq !== undefined && s.some((x) => x.seq === step.seq) ? s.map((x) => (x.seq === step.seq ? step : x)) : [...s, step]));
          status[step.nodeId] = step.status;
          for (const e of flow.edges) if (e.source === step.nodeId && step.status === 'ok' && !status[e.target]) status[e.target] = 'running';
          onStatus({ ...status });
        },
        onApproval: (a) => {
          const decide = async (ok: boolean) => {
            setDeciding(true);
            try { await api.decideApproval(a.id, ok ? 'approve' : 'reject', ok ? 'approved in the flow editor' : 'rejected in the flow editor'); setApproval(null); }
            catch (e) { setServerError(friendlyMessage(e)); }
            finally { setDeciding(false); }
          };
          setApproval({ what: a.message || `Run ${a.toolId ?? a.nodeId}?`, detail: `${a.toolId ? `${a.toolId} · ` : ''}${a.risk} risk${Object.keys(a.args ?? {}).length ? ` · ${JSON.stringify(a.args).slice(0, 160)}` : ''}`, resolve: (ok) => void decide(ok) });
        },
      });
      setApproval(null);
      setSteps(run.steps);
      setResult(run); addRun(run);
      for (const st of run.steps) status[st.nodeId] = st.status;
    } catch (e) {
      setServerError(friendlyMessage(e));
    } finally {
      for (const k of Object.keys(status)) if (status[k] === 'running') delete status[k];
      onStatus({ ...status });
      setRunning(false);
    }
  };

  const start = async () => {
    if (connected) return startServer();
    const ac = new AbortController(); abortRef.current = ac;
    setSteps([]); setResult(null); setRunning(true);
    const status: Record<string, RunStatus> = {};
    const trigger = flow.nodes.find((n) => n.type === 'trigger');
    if (trigger) status[trigger.id] = 'running';
    onStatus({ ...status });
    const run = await runFlow(flow, input, {
      agents, policies, signal: ac.signal,
      getKey: (k) => useApp.getState().secrets[k],
      approve: (what) => new Promise<boolean>((resolve) => setApproval({ what, resolve: (ok) => { setApproval(null); resolve(ok); } })),
      onStep: (step) => {
        setSteps((s) => [...s, step]);
        status[step.nodeId] = step.status;
        if (step.status === 'ok') {
          const branch = step.type === 'condition' ? (step.note?.endsWith('true') ? 'true' : 'false') : null;
          for (const e of flow.edges) if (e.source === step.nodeId && (!branch || !e.sourceHandle || e.sourceHandle === branch) && !status[e.target]) status[e.target] = 'running';
        }
        onStatus({ ...status });
      },
    });
    for (const k of Object.keys(status)) if (status[k] === 'running') delete status[k];
    onStatus({ ...status });
    setRunning(false); setResult(run); addRun(run);
  };

  const stop = () => {
    if (connected) {
      const id = runIdRef.current; const api = getApi();
      setApproval(null);
      if (id && api) void api.cancelRun(id).catch((e) => setServerError(friendlyMessage(e)));
      return; // the stream ends with a `done` event; then the final state is read
    }
    abortRef.current?.abort(); approval?.resolve(false);
  };

  return (
    <motion.aside data-testid="run-panel" aria-label="Run flow" initial={{ x: 40, opacity: 0 }} animate={{ x: 0, opacity: 1 }} exit={{ x: 40, opacity: 0 }} transition={{ type: 'spring', stiffness: 360, damping: 34 }}
      className="absolute right-3 top-3 bottom-3 z-30 flex w-[min(420px,calc(100%-1.5rem))] flex-col rounded-2xl glass shadow-2xl">
      <div className="flex items-center justify-between border-b border-ink-700/70 p-4">
        <div><div className="text-sm font-semibold">Run flow</div><div className="text-xs text-ink-400">{flow.nodes.length} nodes · {connected ? 'runs on the server' : 'runs in your browser'}</div></div>
        <button aria-label="Close run panel" onClick={onClose} className="focus-ring rounded-lg p-1.5 text-ink-400 hover:bg-ink-800 hover:text-ink-100"><X className="size-4" /></button>
      </div>
      <div className="space-y-3 border-b border-ink-700/70 p-4">
        <div><Label htmlFor="run-input" hint="text or JSON">Input</Label>
          <Textarea id="run-input" data-testid="run-input" rows={4} className="font-mono text-xs" value={input} onChange={(e) => setInput(e.target.value)} disabled={running} /></div>
        {running
          ? <Button variant="danger" className="w-full" onClick={stop} icon={<Square className="size-3.5" />}>Stop run</Button>
          : <Button variant="primary" className="w-full" data-testid="start-run" onClick={start} icon={<Play className="size-4" />}>{result ? 'Run again' : 'Start run'}</Button>}
      </div>
      <div ref={listRef} className="flex-1 overflow-y-auto p-4" aria-live="polite">
        {!steps.length && !running && !result && <p className="py-8 text-center text-sm text-ink-400">Steps appear here as each node runs.</p>}
        <ol className="space-y-2.5" data-testid="run-steps">
          {steps.map((s, i) => <StepRow key={`${s.nodeId}-${i}`} step={s} index={i} />)}
        </ol>
        <AnimatePresence>
          {approval && (
            <motion.div key="approval" initial={{ opacity: 0, y: 8, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4 }}
              data-testid="approval-card" className="mt-3 rounded-xl border border-orange-400/40 bg-orange-500/10 p-3.5">
              <div className="flex items-center gap-2 text-sm font-medium text-orange-200"><UserCheck className="size-4" aria-hidden />Approval needed</div>
              <p className="mt-1.5 text-sm text-ink-100">{approval.what}</p>
              {approval.detail && <p className="mt-1 break-all font-mono text-[11px] text-ink-400" data-testid="approval-detail">{approval.detail}</p>}
              <div className="mt-3 flex gap-2">
                <Button variant="primary" size="sm" data-testid="approve" disabled={deciding} onClick={() => approval.resolve(true)} autoFocus>Approve</Button>
                <Button variant="danger" size="sm" data-testid="reject" disabled={deciding} onClick={() => approval.resolve(false)}>Reject</Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        {serverError && <p role="alert" data-testid="run-error" className="mt-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200">{serverError}</p>}
        {running && !approval && <div className="mt-3 flex items-center gap-2 text-xs text-ink-400"><Loader2 className="size-3.5 animate-spin" aria-hidden />Running…</div>}
        {result && (
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} data-testid="run-result" data-status={result.status} className="mt-4">
            <div className="mb-2 flex items-center gap-2 text-sm font-medium">Final output <Badge tone={result.status === 'ok' ? 'green' : result.status === 'blocked' ? 'amber' : 'red'}>{result.status}</Badge>
              <span className="ml-auto font-mono text-[11px] text-ink-400">{result.steps.reduce((a, s) => a + s.ms, 0)} ms total</span></div>
            <JsonView value={result.output ?? '(no output)'} className="max-h-72" />
          </motion.div>
        )}
      </div>
    </motion.aside>
  );
}
