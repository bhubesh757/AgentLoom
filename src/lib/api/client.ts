/** Typed fetch client for the AgentLoom API. */
import { ApiError, parseProblem } from './errors';
import type {
  ApiAgent, ApiAgentBody, ApiApproval, ApiFlow, ApiFlowBody, ApiKey, ApiKeyCreated, ApiMe, ApiRun, ApiRunAccepted,
  ApiRunStep, ApiTool, DevTokenOut, Page, ServerRunStatus, UserRole,
} from './types';

export interface ClientOptions {
  baseUrl: string;
  getToken: () => string | undefined | null;
  fetch?: typeof fetch;
  /** Called once per 401 so the app can send the user back to sign-in. */
  onUnauthorized?: () => void;
  maxRetries?: number;
  retryDelayMs?: number;
}

/** RFC 4122 v4 id; works on plain-http hosts where crypto.randomUUID is missing. */
export function uuid(): string {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  const b = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const joinUrl = (base: string, path: string) => `${base.replace(/\/+$/, '')}${path}`;
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Req = { method?: string; body?: unknown; headers?: Record<string, string>; auth?: boolean; signal?: AbortSignal };

export function createApiClient(opts: ClientOptions) {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const maxRetries = opts.maxRetries ?? 2;
  const delay = opts.retryDelayMs ?? 400;

  async function once<T>(path: string, r: Req): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json', 'X-Request-ID': uuid(), ...r.headers };
    if (r.body !== undefined) headers['Content-Type'] = 'application/json';
    const token = r.auth === false ? undefined : opts.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let res: Response;
    try {
      res = await doFetch(joinUrl(opts.baseUrl, path), { method: r.method ?? 'GET', headers, body: r.body === undefined ? undefined : JSON.stringify(r.body), signal: r.signal });
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new ApiError({ status: 0, title: 'Network error', detail: (e as Error).message });
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : undefined; } catch { /* not JSON */ }
    if (!res.ok) {
      if (res.status === 401) opts.onUnauthorized?.();
      const ra = Number(res.headers.get('Retry-After'));
      throw new ApiError({ ...parseProblem(body, res.status), requestId: parseProblem(body, res.status).requestId ?? res.headers.get('X-Request-ID') ?? undefined, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : undefined });
    }
    return body as T;
  }

  async function request<T>(path: string, r: Req = {}): Promise<T> {
    const idempotent = (r.method ?? 'GET') === 'GET';
    for (let attempt = 0; ; attempt++) {
      try { return await once<T>(path, r); } catch (e) {
        const retry = idempotent && attempt < maxRetries && e instanceof ApiError && (e.status === 0 || RETRYABLE.has(e.status));
        if (!retry) throw e;
        await sleep(e.retryAfter ? Math.min(e.retryAfter * 1000, 10_000) : delay * 2 ** attempt);
      }
    }
  }

  async function all<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    const sep = path.includes('?') ? '&' : '?';
    for (let i = 0; i < 100; i++) {
      const page: Page<T> = await request<Page<T>>(`${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      out.push(...(page?.items ?? []));
      cursor = page?.nextCursor ?? null;
      if (!cursor) break;
    }
    return out;
  }

  const enc = encodeURIComponent;
  return {
    request,
    health: () => request<{ status: string; version?: string }>('/healthz', { auth: false }),
    devToken: (b: { tenantName: string; email: string; role: UserRole }) =>
      request<DevTokenOut>('/v1/auth/dev-token', { method: 'POST', auth: false, body: { tenant_name: b.tenantName, email: b.email, role: b.role } }),
    me: () => request<ApiMe>('/v1/me'),
    listAgents: () => all<ApiAgent>('/v1/agents'),
    getAgent: (id: string) => request<ApiAgent>(`/v1/agents/${enc(id)}`),
    createAgent: (b: ApiAgentBody) => request<ApiAgent>('/v1/agents', { method: 'POST', body: b }),
    patchAgent: (id: string, b: Partial<ApiAgentBody>) => request<ApiAgent>(`/v1/agents/${enc(id)}`, { method: 'PATCH', body: b }),
    deleteAgent: (id: string) => request<void>(`/v1/agents/${enc(id)}`, { method: 'DELETE' }),
    generateAgent: (description: string, role: 'solo' | 'super' = 'solo') =>
      request<ApiAgentBody>('/v1/agents/generate', { method: 'POST', body: { description, role } }),
    listFlows: () => all<ApiFlow>('/v1/flows'),
    getFlow: (id: string) => request<ApiFlow>(`/v1/flows/${enc(id)}`),
    createFlow: (b: ApiFlowBody) => request<ApiFlow>('/v1/flows', { method: 'POST', body: b }),
    patchFlow: (id: string, b: Partial<ApiFlowBody>) => request<ApiFlow>(`/v1/flows/${enc(id)}`, { method: 'PATCH', body: b }),
    deleteFlow: (id: string) => request<void>(`/v1/flows/${enc(id)}`, { method: 'DELETE' }),
    publishFlow: (id: string) => request<ApiFlow>(`/v1/flows/${enc(id)}/publish`, { method: 'POST' }),
    startRun: (b: { flowId?: string; agentId?: string; input: Record<string, unknown> }, idempotencyKey: string = uuid()) =>
      request<ApiRunAccepted>('/v1/runs', { method: 'POST', body: b, headers: { 'Idempotency-Key': idempotencyKey } }),
    listRuns: (status?: ServerRunStatus) => request<Page<ApiRun>>(`/v1/runs?limit=50${status ? `&status=${status}` : ''}`),
    getRun: (id: string) => request<ApiRun>(`/v1/runs/${enc(id)}`),
    getSteps: (id: string) => request<ApiRunStep[]>(`/v1/runs/${enc(id)}/steps`),
    cancelRun: (id: string) => request<ApiRun>(`/v1/runs/${enc(id)}/cancel`, { method: 'POST' }),
    listApprovals: (status: ApiApproval['status'] = 'pending') => all<ApiApproval>(`/v1/approvals?status=${status}`),
    decideApproval: (id: string, decision: 'approve' | 'reject', reason?: string) =>
      request<ApiApproval>(`/v1/approvals/${enc(id)}/decision`, { method: 'POST', body: { decision, reason } }),
    listTools: () => request<ApiTool[]>('/v1/tools'),
    listApiKeys: () => request<ApiKey[]>('/v1/api-keys'),
    createApiKey: (name: string) => request<ApiKeyCreated>('/v1/api-keys', { method: 'POST', body: { name } }),
    revokeApiKey: (id: string) => request<void>(`/v1/api-keys/${enc(id)}`, { method: 'DELETE' }),
  };
}
export type ApiClient = ReturnType<typeof createApiClient>;
