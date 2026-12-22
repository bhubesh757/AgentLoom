import { describe, expect, it, vi } from 'vitest';
import { createSseParser, streamRunEvents, type SseMessage } from './sse';

function stream(chunks: string[], opts: { error?: boolean } = {}) {
  const enc = new TextEncoder();
  const queue = [...chunks];
  // pull-based so queued chunks are delivered before the simulated network error
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const ch = queue.shift();
      if (ch !== undefined) c.enqueue(enc.encode(ch));
      else if (opts.error) c.error(new TypeError('network error'));
      else c.close();
    },
  });
}
const sse = (chunks: string[], status = 200, opts: { error?: boolean } = {}) => new Response(stream(chunks, opts), { status, headers: { 'content-type': 'text/event-stream' } });
const ev = (id: string, type: string, data: object) => `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

describe('SSE parser', () => {
  it('parses events split across chunks, CRLF, comments and multi-line data', () => {
    const out: SseMessage[] = [];
    const p = createSseParser((m) => out.push(m));
    p.push(': ping\n\nid: 1-0\nevent: st');
    p.push('ep\r\ndata: {"a":\r\ndata: 1}\r\n\r\n');
    p.push('data: plain\n\n');
    expect(out).toEqual([{ id: '1-0', event: 'step', data: '{"a":\n1}' }, { id: undefined, event: 'message', data: 'plain' }]);
  });
  it('ignores events with no data lines', () => {
    const out: SseMessage[] = [];
    const p = createSseParser((m) => out.push(m));
    p.push('event: x\n\nretry: 100\n\n');
    expect(out).toEqual([]);
  });
});

type Call = { url: string; headers: Headers };
function fakeFetch(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: new Headers(init.headers) });
    const r = responses.shift();
    if (!r) throw new Error('no more');
    if (r instanceof Error) throw r;
    return r;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

describe('streamRunEvents', () => {
  it('sends the bearer token and stops after done', async () => {
    const f = fakeFetch(sse([ev('1-0', 'status', { status: 'running' }), ev('2-0', 'done', { status: 'succeeded' }), ev('3-0', 'step', {})]));
    const got: string[] = [];
    await streamRunEvents({ bases: ['http://ing.test'], runId: 'r1', getToken: () => 'tok', fetch: f.fetch, onEvent: (e) => got.push(`${e.id}:${e.data.type}`) });
    expect(got).toEqual(['1-0:status', '2-0:done']);
    expect(f.calls[0].url).toBe('http://ing.test/v1/runs/r1/events');
    expect(f.calls[0].headers.get('Authorization')).toBe('Bearer tok');
    expect(f.calls[0].headers.get('Accept')).toBe('text/event-stream');
  });

  it('reconnects with Last-Event-ID after the stream drops', async () => {
    const f = fakeFetch(sse([ev('1-0', 'step', { node_id: 'a' })], 200, { error: true }), sse([ev('2-0', 'done', { status: 'succeeded' })]));
    const got: string[] = [];
    await streamRunEvents({ bases: ['http://ing.test'], runId: 'r1', getToken: () => 't', fetch: f.fetch, backoffMs: 0, onEvent: (e) => got.push(e.id ?? '') });
    expect(got).toEqual(['1-0', '2-0']);
    expect(f.calls[1].headers.get('Last-Event-ID')).toBe('1-0');
  });

  it('reconnects when the server closes the stream without done', async () => {
    const f = fakeFetch(sse([ev('1-0', 'step', {})]), sse([ev('2-0', 'done', {})]));
    const got: string[] = [];
    await streamRunEvents({ bases: ['http://a.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, onEvent: (e) => got.push(e.id ?? '') });
    expect(got).toEqual(['1-0', '2-0']);
  });

  it('falls back to the next base (API) when the ingress cannot be reached', async () => {
    const f = fakeFetch(new TypeError('Failed to fetch'), sse([ev('1-0', 'done', {})]));
    const onFallback = vi.fn();
    await streamRunEvents({ bases: ['http://ing.test', 'http://api.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, onEvent: () => {}, onFallback });
    expect(f.calls.map((c) => c.url)).toEqual(['http://ing.test/v1/runs/r/events', 'http://api.test/v1/runs/r/events']);
    expect(onFallback).toHaveBeenCalledWith('http://api.test');
  });

  it('also falls back on 502/503/404 from the ingress', async () => {
    const f = fakeFetch(new Response('bad gateway', { status: 502 }), sse([ev('1-0', 'done', {})]));
    await streamRunEvents({ bases: ['http://ing.test', 'http://api.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, onEvent: () => {} });
    expect(f.calls).toHaveLength(2);
  });

  it('fails fast on 401/403 without retrying', async () => {
    const f = fakeFetch(new Response(JSON.stringify({ title: 'Authentication required', status: 401 }), { status: 401, headers: { 'content-type': 'application/problem+json' } }));
    await expect(streamRunEvents({ bases: ['http://a.test', 'http://b.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, onEvent: () => {} })).rejects.toMatchObject({ status: 401 });
    expect(f.calls).toHaveLength(1);
  });

  it('gives up after maxReconnects', async () => {
    const f = fakeFetch(new TypeError('x'), new TypeError('x'), new TypeError('x'));
    await expect(streamRunEvents({ bases: ['http://a.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, maxReconnects: 2, onEvent: () => {} })).rejects.toMatchObject({ status: 0 });
    expect(f.calls).toHaveLength(3);
  });

  it('stops quietly when aborted', async () => {
    const ac = new AbortController();
    const f = fakeFetch(sse([ev('1-0', 'step', {})]), sse([]));
    await streamRunEvents({ bases: ['http://a.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, backoffMs: 0, signal: ac.signal, onEvent: () => ac.abort() });
    expect(f.calls).toHaveLength(1);
  });

  it('passes non-JSON data through as raw text', async () => {
    const f = fakeFetch(sse(['id: 1-0\nevent: done\ndata: not json\n\n']));
    const got: unknown[] = [];
    await streamRunEvents({ bases: ['http://a.test'], runId: 'r', getToken: () => 't', fetch: f.fetch, onEvent: (e) => got.push(e.data) });
    expect(got).toEqual([{ type: 'done', raw: 'not json' }]);
  });
});
