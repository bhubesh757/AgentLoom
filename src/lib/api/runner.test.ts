import { describe, expect, it, vi } from 'vitest';
import { runOnServer, runInputFromText } from './runner';
import type { ApiClient } from './client';
import type { StreamOptions } from './sse';
import type { ApiApproval, ApiRun, ApiRunStep, RunEvent } from './types';

const run = (status: ApiRun['status'], output: unknown = null): ApiRun => ({ id: 'r1', flowId: 'f1', agentId: null, flowVersion: 1, status, input: {}, output, error: null, tokensIn: 0, tokensOut: 0, costUsd: 0, createdBy: null, createdAt: '2026-12-22T10:00:00Z', startedAt: null, finishedAt: null });
const step = (seq: number, nodeId: string, status = 'ok'): ApiRunStep => ({ id: `s${seq}`, seq, nodeId, nodeType: 'tool', label: nodeId, status, input: null, output: { seq }, note: null, latencyMs: 3, startedAt: 'x', finishedAt: 'y' });
const approval: ApiApproval = { id: 'ap1', runId: 'r1', nodeId: 'tool', toolId: 'devops-restart-service', args: { service: 'api' }, risk: 'high', message: 'Restart api?', status: 'pending', decidedBy: null, decidedAt: null, reason: null, expiresAt: '2026-12-22T10:15:00Z', createdAt: '2026-12-22T10:00:00Z' };

function fakeStream(events: { id: string; data: RunEvent }[]) {
  return vi.fn(async (o: StreamOptions) => { for (const e of events) { o.onEvent(e); if (e.data.type === 'done') return; } });
}

describe('runInputFromText', () => {
  it('uses a JSON object as-is and wraps anything else as {text}', () => {
    expect(runInputFromText('{"severity":"high"}')).toEqual({ severity: 'high' });
    expect(runInputFromText('hello')).toEqual({ text: 'hello' });
    expect(runInputFromText('[1,2]')).toEqual({ text: '[1,2]' });
  });
});

describe('runOnServer', () => {
  it('starts the run, streams steps live, surfaces approvals and returns the final DB state', async () => {
    const api = {
      startRun: vi.fn(async () => ({ id: 'r1', status: 'queued' })),
      listApprovals: vi.fn(async () => [{ ...approval, runId: 'other' }, approval]),
      getRun: vi.fn(async () => run('succeeded', { done: true })),
      getSteps: vi.fn(async () => [step(1, 'trigger'), step(2, 'tool'), step(3, 'output')]),
    } as unknown as ApiClient;
    const stream = fakeStream([
      { id: '1-0', data: { type: 'status', status: 'running' } },
      { id: '2-0', data: { type: 'step', seq: 1, node_id: 'trigger', node_type: 'trigger', label: 'Start', status: 'ok', latency_ms: 1 } },
      { id: '3-0', data: { type: 'approval', approval_id: 'ap1', node_id: 'tool' } },
      { id: '3-1', data: { type: 'step', seq: 1, node_id: 'trigger', node_type: 'trigger', label: 'Start', status: 'ok', latency_ms: 1 } }, // duplicate after reconnect
      { id: '4-0', data: { type: 'done', status: 'succeeded' } },
    ]);
    const steps: string[] = []; const approvals: string[] = []; const statuses: string[] = [];
    const r = await runOnServer({
      api, flowId: 'f1', input: 'hi', bases: ['http://ing'], getToken: () => 't', stream,
      onStep: (s) => steps.push(`${s.seq}:${s.nodeId}`), onApproval: (a) => approvals.push(a.id), onStatus: (s) => statuses.push(s),
    });
    expect(api.startRun).toHaveBeenCalledWith({ flowId: 'f1', input: { text: 'hi' } }, expect.any(String));
    expect(steps).toEqual(['1:trigger']);
    expect(approvals).toEqual(['ap1']);
    expect(statuses).toContain('running');
    expect(r).toMatchObject({ id: 'r1', flowId: 'f1', status: 'ok', output: { done: true } });
    expect(r.steps.map((s) => s.nodeId)).toEqual(['trigger', 'tool', 'output']);
  });

  it('re-emits a step when the same seq changes status (waiting -> ok after approval) and uses the embedded approval', async () => {
    const api = {
      startRun: vi.fn(async () => ({ id: 'r1', status: 'queued' })),
      listApprovals: vi.fn(async () => []),
      getRun: vi.fn(async () => run('succeeded')),
      getSteps: vi.fn(async () => []),
    } as unknown as ApiClient;
    const stream = fakeStream([
      { id: '1', data: { type: 'step', step: { seq: 2, nodeId: 'tool', nodeType: 'tool', label: 'Restart', status: 'waiting', latencyMs: 0 } } },
      { id: '2', data: { type: 'approval', approval: { id: 'ap9', nodeId: 'tool', toolId: 'devops-restart-service', args: {}, risk: 'high', message: 'Restart?', status: 'pending', expiresAt: 'z' } } },
      { id: '3', data: { type: 'step', step: { seq: 2, nodeId: 'tool', nodeType: 'tool', label: 'Restart', status: 'ok', latencyMs: 9 } } },
      { id: '4', data: { type: 'done', status: 'succeeded' } },
    ]);
    const steps: string[] = []; const approvals: ApiApproval[] = [];
    await runOnServer({ api, flowId: 'f1', input: 'x', bases: ['http://a'], getToken: () => 't', stream, onStep: (s) => steps.push(`${s.seq}:${s.status}`), onApproval: (a) => approvals.push(a) });
    expect(steps).toEqual(['2:waiting', '2:ok']);
    expect(approvals.map((a) => [a.id, a.runId, a.toolId])).toEqual([['ap9', 'r1', 'devops-restart-service']]);
    expect(api.listApprovals).not.toHaveBeenCalled();
  });

  it('maps a blocked run (approval rejected)', async () => {
    const api = {
      startRun: vi.fn(async () => ({ id: 'r1', status: 'queued' })),
      listApprovals: vi.fn(async () => []),
      getRun: vi.fn(async () => ({ ...run('blocked'), error: 'Rejected by approver' })),
      getSteps: vi.fn(async () => [step(1, 'trigger'), step(2, 'tool', 'blocked')]),
    } as unknown as ApiClient;
    const r = await runOnServer({ api, flowId: 'f1', input: '{}', bases: ['http://a'], getToken: () => 't', stream: fakeStream([{ id: '1', data: { type: 'done', status: 'blocked' } }]) });
    expect(r.status).toBe('blocked');
    expect(r.output).toBe('Rejected by approver');
  });

  it('falls back to polling when the event stream cannot be used', async () => {
    const getRun = vi.fn().mockResolvedValueOnce(run('running')).mockResolvedValue(run('succeeded', 'ok!'));
    const api = {
      startRun: vi.fn(async () => ({ id: 'r1', status: 'queued' })),
      listApprovals: vi.fn(async () => []),
      getRun,
      getSteps: vi.fn(async () => [step(1, 'trigger')]),
    } as unknown as ApiClient;
    const stream = vi.fn(async () => { throw new Error('stream down'); });
    const onStep = vi.fn();
    const r = await runOnServer({ api, flowId: 'f1', input: 'x', bases: ['http://a'], getToken: () => 't', stream, pollMs: 0, onStep });
    expect(r.status).toBe('ok');
    expect(r.output).toBe('ok!');
    expect(onStep).toHaveBeenCalledWith(expect.objectContaining({ nodeId: 'trigger' }));
  });

  it('rethrows auth errors from the stream', async () => {
    const api = { startRun: vi.fn(async () => ({ id: 'r1', status: 'queued' })) } as unknown as ApiClient;
    const { ApiError } = await import('./errors');
    const stream = vi.fn(async () => { throw new ApiError({ status: 401, title: 'x' }); });
    await expect(runOnServer({ api, flowId: 'f1', input: 'x', bases: ['http://a'], getToken: () => 't', stream })).rejects.toMatchObject({ status: 401 });
  });
});
