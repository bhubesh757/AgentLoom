/** Start a run on the server and follow it live (SSE), with a polling fallback. */
import type { FlowRun, RunStep } from '../../types';
import { uuid, type ApiClient } from './client';
import { ApiError } from './errors';
import { runStatusToFlowRun, stepFromApi, stepFromEvent } from './mappers';
import { streamRunEvents, type StreamOptions } from './sse';
import type { ApiApproval, ApiRun } from './types';

export function runInputFromText(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* plain text */ }
  return { text };
}

const TERMINAL = new Set(['succeeded', 'failed', 'blocked', 'cancelled', 'timed_out', 'budget_exceeded']);

export interface ServerRunOptions {
  api: ApiClient;
  flowId: string;
  input: string;
  bases: string[];
  getToken: () => string | undefined | null;
  onStep?: (s: RunStep) => void;
  onApproval?: (a: ApiApproval) => void;
  onStatus?: (status: string) => void;
  onRunId?: (id: string) => void;
  signal?: AbortSignal;
  /** Injected in tests. */
  stream?: (o: StreamOptions) => Promise<void>;
  pollMs?: number;
}

export async function runOnServer(o: ServerRunOptions): Promise<FlowRun> {
  const startedAt = new Date().toISOString();
  const accepted = await o.api.startRun({ flowId: o.flowId, input: runInputFromText(o.input) }, uuid());
  o.onRunId?.(accepted.id);
  o.onStatus?.(accepted.status);
  const seen = new Map<number, string>(); // seq -> status: the engine reuses a seq when a waiting step finishes
  const shownApprovals = new Set<string>();
  const emitStep = (s: RunStep | null) => {
    if (!s) return;
    if (s.seq !== undefined) { if (seen.get(s.seq) === s.status) return; seen.set(s.seq, s.status); }
    o.onStep?.(s);
  };
  const showApprovals = async () => {
    try {
      const pending = await o.api.listApprovals('pending');
      for (const a of pending) if (a.runId === accepted.id && !shownApprovals.has(a.id)) { shownApprovals.add(a.id); o.onApproval?.(a); }
    } catch { /* the card shows on the next event or poll */ }
  };

  const stream = o.stream ?? streamRunEvents;
  try {
    await stream({
      bases: o.bases, runId: accepted.id, getToken: o.getToken, signal: o.signal,
      onEvent: ({ data }) => {
        if (data.type === 'step') emitStep(stepFromEvent(data));
        else if (data.type === 'approval') {
          const a = data.approval as Partial<ApiApproval> | undefined;
          if (a?.id) {
            if (!shownApprovals.has(a.id)) {
              shownApprovals.add(a.id);
              o.onApproval?.({ runId: accepted.id, nodeId: '', toolId: null, args: {}, risk: 'high', message: '', status: 'pending', decidedBy: null, decidedAt: null, reason: null, expiresAt: '', createdAt: '', ...a } as ApiApproval);
            }
          } else void showApprovals();
        }
        else if (data.type === 'status') {
          o.onStatus?.(String(data.status));
          if (data.status === 'waiting_approval') void showApprovals();
        }
      },
    });
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) throw e;
    // Stream unavailable: poll the run until it ends.
    for (let i = 0; i < 3600 && !o.signal?.aborted; i++) {
      const r = await o.api.getRun(accepted.id);
      o.onStatus?.(r.status);
      for (const s of await o.api.getSteps(accepted.id)) emitStep(stepFromApi(s));
      if (r.status === 'waiting_approval') await showApprovals();
      if (TERMINAL.has(r.status)) break;
      await new Promise((res) => setTimeout(res, o.pollMs ?? 1000));
    }
  }
  return finalRun(o.api, accepted.id, o.flowId, startedAt);
}

/** The DB is the source of truth once the run ends. */
export async function finalRun(api: ApiClient, runId: string, flowId: string, startedAt: string): Promise<FlowRun> {
  const [r, steps]: [ApiRun, Awaited<ReturnType<ApiClient['getSteps']>>] = await Promise.all([api.getRun(runId), api.getSteps(runId)]);
  const status = runStatusToFlowRun(r.status) ?? 'error';
  return {
    id: r.id, flowId, startedAt: r.startedAt ?? startedAt, status, steps: steps.map(stepFromApi),
    output: status === 'ok' ? r.output : (r.error ?? r.output ?? r.status),
  };
}
