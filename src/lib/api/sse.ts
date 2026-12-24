/**
 * Server-Sent Events over fetch. EventSource cannot send an Authorization header, so we read
 * the stream ourselves, reconnect with Last-Event-ID, and fall back from the Rust ingress to
 * the API's own SSE endpoint when the ingress is unreachable.
 */
import { ApiError, parseProblem } from './errors';
import { joinUrl } from './client';
import type { RunEvent } from './types';

export interface SseMessage { id?: string; event: string; data: string }

/** Incremental text/event-stream parser (WHATWG rules, minus `retry`). */
export function createSseParser(onMessage: (m: SseMessage) => void) {
  let buf = '';
  let id: string | undefined; let event = ''; let data: string[] = [];
  const dispatch = () => {
    if (data.length) onMessage({ id, event: event || 'message', data: data.join('\n') });
    id = undefined; event = ''; data = [];
  };
  return {
    push(chunk: string) {
      buf += chunk;
      const lines = buf.split(/\r\n|\r|\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') { dispatch(); continue; }
        if (line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i < 0 ? line : line.slice(0, i);
        const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'event') event = value;
        else if (field === 'id' && !value.includes('\0')) id = value;
      }
    },
  };
}

export interface StreamOptions {
  /** Base URLs to try in order, e.g. [ingress, api]. */
  bases: string[];
  runId: string;
  getToken: () => string | undefined | null;
  onEvent: (e: { id?: string; data: RunEvent }) => void;
  onFallback?: (base: string) => void;
  /** Called when (re)connected; useful to show "live" state. */
  onOpen?: (base: string) => void;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  lastEventId?: string;
  maxReconnects?: number;
  backoffMs?: number;
}

const FALLBACK_STATUS = new Set([404, 405, 502, 503, 504]);
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});

/** Resolves after a `done` event (or abort); rejects on auth errors or when reconnects run out. */
export async function streamRunEvents(o: StreamOptions): Promise<void> {
  const doFetch = o.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const maxReconnects = o.maxReconnects ?? 8;
  const backoff = o.backoffMs ?? 500;
  let baseIdx = 0; let lastId = o.lastEventId; let failures = 0; let everConnected = false;

  while (!o.signal?.aborted) {
    const base = o.bases[baseIdx];
    let gotEvent = false; let done = false; let lastError: ApiError | null = null;
    try {
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      const token = o.getToken(); if (token) headers.Authorization = `Bearer ${token}`;
      if (lastId) headers['Last-Event-ID'] = lastId;
      const res = await doFetch(joinUrl(base, `/v1/runs/${encodeURIComponent(o.runId)}/events`), { headers, signal: o.signal });
      if (!res.ok || !res.body) {
        let body: unknown; try { body = await res.json(); } catch { /* ignore */ }
        lastError = new ApiError(parseProblem(body, res.status));
        if (res.status === 401 || res.status === 403) throw lastError;
        if (!FALLBACK_STATUS.has(res.status)) throw lastError;
      } else {
        everConnected = true; o.onOpen?.(base);
        const parser = createSseParser((m) => {
          if (done) return;
          let data: RunEvent;
          try { data = JSON.parse(m.data); } catch { data = { type: m.event, raw: m.data }; }
          if (!data || typeof data !== 'object') data = { type: m.event, raw: m.data };
          if (!data.type) data.type = m.event;
          if (m.id) lastId = m.id;
          gotEvent = true;
          o.onEvent({ id: m.id, data });
          if (data.type === 'done') done = true;
        });
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        try {
          while (!done) {
            const { value, done: end } = await reader.read();
            if (end) break;
            parser.push(value);
          }
        } finally { reader.cancel().catch(() => {}); }
        if (done) return;
      }
    } catch (e) {
      if (o.signal?.aborted || (e as Error).name === 'AbortError') return;
      if (e instanceof ApiError && (e.status === 401 || e.status === 403 || !FALLBACK_STATUS.has(e.status))) throw e;
      lastError = e instanceof ApiError ? e : new ApiError({ status: 0, title: 'Network error', detail: (e as Error).message });
    }
    if (o.signal?.aborted) return;
    // Never reached this base: try the next one (ingress → API) before counting a failure.
    if (!everConnected && baseIdx < o.bases.length - 1) { baseIdx++; o.onFallback?.(o.bases[baseIdx]); continue; }
    failures = gotEvent ? 0 : failures + 1;
    if (failures > maxReconnects) throw lastError ?? new ApiError({ status: 0, title: 'Network error', detail: 'Event stream lost' });
    await sleep(Math.min(backoff * 2 ** Math.max(0, failures - 1), 10_000), o.signal);
  }
}
