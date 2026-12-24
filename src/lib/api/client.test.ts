import { describe, expect, it, vi } from 'vitest';
import { ApiError, friendlyMessage, parseProblem } from './errors';
import { createApiClient } from './client';

type Call = { url: string; init: RequestInit };
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json', ...headers } });

function fakeFetch(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    return r;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}
const hdr = (c: Call, name: string) => new Headers(c.init.headers).get(name);

describe('errors', () => {
  it('parses an RFC 7807 problem body', () => {
    const p = parseProblem({ type: 'x', title: 'Conflict', status: 409, detail: 'Publish the flow before running it.', request_id: 'r1' }, 409);
    expect(p.status).toBe(409);
    expect(p.detail).toBe('Publish the flow before running it.');
    expect(p.requestId).toBe('r1');
  });
  it('maps statuses to friendly messages', () => {
    expect(friendlyMessage(new ApiError({ status: 401, title: 'Authentication required' }))).toMatch(/sign in/i);
    expect(friendlyMessage(new ApiError({ status: 403, title: 'Not allowed' }))).toMatch(/permission/i);
    expect(friendlyMessage(new ApiError({ status: 429, title: 'Too many' }))).toMatch(/too many/i);
    expect(friendlyMessage(new ApiError({ status: 503, title: 'x' }))).toMatch(/unavailable|try again/i);
    expect(friendlyMessage(new ApiError({ status: 0, title: 'Network error' }))).toMatch(/reach the server/i);
    // 409/422 keep the server's own detail, which is written for people
    expect(friendlyMessage(new ApiError({ status: 409, title: 'Conflict', detail: 'Approval is already approved.' }))).toBe('Approval is already approved.');
    const v = new ApiError({ status: 422, title: 'Validation failed', detail: 'The flow is not valid and cannot be published.', errors: [{ message: 'Flow needs an output node.' }] });
    expect(friendlyMessage(v)).toContain('Flow needs an output node.');
  });
  it('lists 422 field errors from FastAPI validation (loc + msg)', () => {
    const v = new ApiError({ status: 422, title: 'Validation failed', errors: [{ loc: ['body', 'name'], msg: 'String should have at least 1 character' }] });
    expect(friendlyMessage(v)).toContain('name: String should have at least 1 character');
  });
});

describe('api client', () => {
  it('sends base URL, bearer token, JSON and an X-Request-ID', async () => {
    const f = fakeFetch(json(200, { items: [], nextCursor: null }));
    const api = createApiClient({ baseUrl: 'http://api.test/', getToken: () => 'tok', fetch: f.fetch });
    await api.listAgents();
    expect(f.calls[0].url).toBe('http://api.test/v1/agents?limit=200');
    expect(hdr(f.calls[0], 'Authorization')).toBe('Bearer tok');
    expect(hdr(f.calls[0], 'X-Request-ID')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('follows nextCursor until all pages are read', async () => {
    const f = fakeFetch(json(200, { items: [{ id: 'a' }], nextCursor: 'c1' }), json(200, { items: [{ id: 'b' }], nextCursor: null }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch });
    const all = await api.listFlows();
    expect(all.map((x) => x.id)).toEqual(['a', 'b']);
    expect(f.calls[1].url).toBe('http://api.test/v1/flows?limit=200&cursor=c1');
  });

  it('throws ApiError with the problem detail on errors', async () => {
    const f = fakeFetch(json(409, { title: 'Conflict', status: 409, detail: 'Publish the flow before running it.', request_id: 'abc' }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch });
    const err = await api.startRun({ flowId: 'f1', input: {} }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.requestId).toBe('abc');
    expect(err.message).toBe('Publish the flow before running it.');
  });

  it('retries idempotent GETs on 503 and network errors, not POSTs', async () => {
    const f = fakeFetch(json(503, { title: 'x', status: 503 }), new TypeError('Failed to fetch'), json(200, []));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch, retryDelayMs: 0 });
    await expect(api.listTools()).resolves.toEqual([]);
    expect(f.calls).toHaveLength(3);

    const g = fakeFetch(json(503, { title: 'x', status: 503 }));
    const api2 = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: g.fetch, retryDelayMs: 0 });
    await expect(api2.createAgent({ name: 'a' })).rejects.toBeInstanceOf(ApiError);
    expect(g.calls).toHaveLength(1);
  });

  it('does not retry GETs on 4xx', async () => {
    const f = fakeFetch(json(404, { title: 'Not found', status: 404, detail: 'Run x not found.' }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch, retryDelayMs: 0 });
    await expect(api.getRun('x')).rejects.toMatchObject({ status: 404 });
    expect(f.calls).toHaveLength(1);
  });

  it('maps a network failure to status 0', async () => {
    const f = fakeFetch(new TypeError('Failed to fetch'));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch, retryDelayMs: 0, maxRetries: 0 });
    await expect(api.me()).rejects.toMatchObject({ status: 0 });
  });

  it('starts runs with an Idempotency-Key and reuses a given key', async () => {
    const f = fakeFetch(json(202, { id: 'r1', status: 'queued' }), json(202, { id: 'r1', status: 'queued' }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch });
    await api.startRun({ flowId: 'f', input: { text: 'hi' } });
    expect(hdr(f.calls[0], 'Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ flowId: 'f', input: { text: 'hi' } });
    await api.startRun({ flowId: 'f', input: {} }, 'key-1');
    expect(hdr(f.calls[1], 'Idempotency-Key')).toBe('key-1');
  });

  it('calls onUnauthorized for 401 responses', async () => {
    const onUnauthorized = vi.fn();
    const f = fakeFetch(json(401, { title: 'Authentication required', status: 401 }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch, onUnauthorized });
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('dev-token uses snake_case and no Authorization header', async () => {
    const f = fakeFetch(json(200, { access_token: 'jwt', token_type: 'bearer', expires_in: 3600, tenant_id: 't', user_id: 'u' }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => undefined, fetch: f.fetch });
    const r = await api.devToken({ tenantName: 'acme', email: 'me@acme.test', role: 'owner' });
    expect(r.access_token).toBe('jwt');
    expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ tenant_name: 'acme', email: 'me@acme.test', role: 'owner' });
    expect(hdr(f.calls[0], 'Authorization')).toBeNull();
  });

  it('handles 204 No Content', async () => {
    const f = fakeFetch(new Response(null, { status: 204 }));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch });
    await expect(api.deleteAgent('a')).resolves.toBeUndefined();
    expect(f.calls[0].init.method).toBe('DELETE');
  });

  it('builds the remaining endpoints', async () => {
    const f = fakeFetch(...Array.from({ length: 10 }, () => json(200, {})));
    const api = createApiClient({ baseUrl: 'http://api.test', getToken: () => 't', fetch: f.fetch });
    await api.publishFlow('f1');
    await api.decideApproval('ap1', 'reject', 'no');
    await api.generateAgent('triage bot');
    await api.createApiKey('cli');
    await api.getSteps('r1');
    await api.cancelRun('r1');
    await api.patchFlow('f1', { name: 'x' });
    await api.listApprovals();
    expect(f.calls.map((c) => `${c.init.method ?? 'GET'} ${c.url.replace('http://api.test', '')}`)).toEqual([
      'POST /v1/flows/f1/publish', 'POST /v1/approvals/ap1/decision', 'POST /v1/agents/generate', 'POST /v1/api-keys',
      'GET /v1/runs/r1/steps', 'POST /v1/runs/r1/cancel', 'PATCH /v1/flows/f1', 'GET /v1/approvals?status=pending&limit=200',
    ]);
    expect(JSON.parse(String(f.calls[1].init.body))).toEqual({ decision: 'reject', reason: 'no' });
  });
});
