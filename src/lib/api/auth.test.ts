import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig, saveConnectionOverride, clearConnectionOverride } from './config';
import { createSessionStore, oidcSettings, sessionFromOidcUser, signInDev } from './auth';
import { createApiClient } from './client';

class MemStorage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
  removeItem(k: string) { this.m.delete(k); }
}

describe('runtime config', () => {
  it('is demo mode when nothing is set', () => {
    const c = readConfig({ env: {}, win: undefined, storage: new MemStorage() });
    expect(c.apiUrl).toBe('');
    expect(c.mode).toBe('demo');
    expect(c.authMode).toBe('dev');
    expect(c.oidcClientId).toBe('agentloom-web');
  });
  it('reads VITE_* env, then /config.js, then the Settings override', () => {
    const s = new MemStorage();
    const env = { VITE_API_URL: 'http://env-api', VITE_INGRESS_URL: 'http://env-ing', VITE_AUTH_MODE: 'oidc', VITE_OIDC_ISSUER: 'http://kc/realms/al' };
    expect(readConfig({ env, win: undefined, storage: s })).toMatchObject({ apiUrl: 'http://env-api', ingressUrl: 'http://env-ing', authMode: 'oidc', mode: 'connected', oidcIssuer: 'http://kc/realms/al' });
    const win = { apiUrl: 'http://cfg-api', ingressUrl: '', authMode: 'dev' as const };
    expect(readConfig({ env, win, storage: s })).toMatchObject({ apiUrl: 'http://cfg-api', ingressUrl: 'http://env-ing', authMode: 'dev' });
    saveConnectionOverride({ apiUrl: 'http://ovr/', ingressUrl: '' }, s);
    expect(readConfig({ env, win, storage: s })).toMatchObject({ apiUrl: 'http://ovr', ingressUrl: '', overridden: true });
  });
  it('an explicit empty override forces demo mode; clearing it restores defaults', () => {
    const s = new MemStorage();
    const env = { VITE_API_URL: 'http://env-api' };
    saveConnectionOverride({ apiUrl: '', ingressUrl: '' }, s);
    expect(readConfig({ env, win: undefined, storage: s }).mode).toBe('demo');
    clearConnectionOverride(s);
    expect(readConfig({ env, win: undefined, storage: s }).mode).toBe('connected');
  });
  it('derives the MCP endpoint from the API host unless set', () => {
    const s = new MemStorage();
    expect(readConfig({ env: { VITE_API_URL: 'https://app.example/api' }, win: undefined, storage: s }).mcpUrl).toBe('https://app.example/mcp');
    expect(readConfig({ env: { VITE_API_URL: 'http://localhost:8080', VITE_MCP_URL: 'http://localhost:8081/mcp' }, win: undefined, storage: s }).mcpUrl).toBe('http://localhost:8081/mcp');
    expect(readConfig({ env: {}, win: undefined, storage: s }).mcpUrl).toBe('');
  });
  it('rejects non-http(s) URLs', () => {
    expect(readConfig({ env: { VITE_API_URL: 'javascript:alert(1)' }, win: undefined, storage: new MemStorage() }).apiUrl).toBe('');
  });
});

describe('session store', () => {
  let storage: MemStorage;
  beforeEach(() => { storage = new MemStorage(); });

  it('keeps the token in sessionStorage (not localStorage) and survives a reload', () => {
    const s1 = createSessionStore(storage, () => 1_000);
    s1.set({ token: 'jwt', expiresAt: 500_000, email: 'me@acme.test', role: 'owner', tenant: 'acme', via: 'dev' });
    expect(s1.getToken()).toBe('jwt');
    const s2 = createSessionStore(storage, () => 1_000);
    expect(s2.get()?.email).toBe('me@acme.test');
  });
  it('treats an expired token as signed out', () => {
    let now = 1_000;
    const s = createSessionStore(storage, () => now);
    s.set({ token: 'jwt', expiresAt: 2_000, via: 'dev' });
    now = 2_500;
    expect(s.getToken()).toBeUndefined();
  });
  it('notifies subscribers on change and clear', () => {
    const s = createSessionStore(storage, () => 0);
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.set({ token: 'a', expiresAt: 10, via: 'dev' });
    s.clear('expired');
    expect(fn).toHaveBeenCalledTimes(2);
    expect(s.lastReason()).toBe('expired');
    off();
  });
});

describe('dev sign-in', () => {
  it('calls POST /v1/auth/dev-token and stores the session', async () => {
    const storage = new MemStorage();
    const store = createSessionStore(storage, () => 1_000_000);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ access_token: 'jwt-1', token_type: 'bearer', expires_in: 3600, tenant_id: 't1', user_id: 'u1' }), { status: 200 }));
    const api = createApiClient({ baseUrl: 'http://api', getToken: store.getToken, fetch: fetchFn as unknown as typeof fetch });
    const s = await signInDev(api, store, { tenantName: 'acme', email: 'me@acme.test', role: 'builder' });
    expect(s).toMatchObject({ token: 'jwt-1', role: 'builder', tenant: 'acme', email: 'me@acme.test', via: 'dev' });
    expect(s.expiresAt).toBe(1_000_000 + 3600 * 1000);
    expect(store.getToken()).toBe('jwt-1');
  });
});

describe('OIDC', () => {
  it('builds authorization-code + PKCE settings for Keycloak', () => {
    const st = oidcSettings({ oidcIssuer: 'http://kc:8180/realms/agentloom', oidcClientId: 'agentloom-web' }, { origin: 'http://app:8088', pathname: '/studio/' });
    expect(st).toMatchObject({
      authority: 'http://kc:8180/realms/agentloom', client_id: 'agentloom-web', response_type: 'code',
      redirect_uri: 'http://app:8088/studio/', post_logout_redirect_uri: 'http://app:8088/studio/', automaticSilentRenew: true,
    });
    expect(st.scope).toContain('openid');
  });
  it('maps an OIDC user to a session (tenant claim + first known realm role)', () => {
    const s = sessionFromOidcUser({ access_token: 'at', expires_at: 2_000, profile: { email: 'a@b.c', tenant_id: 'acme', realm_access: { roles: ['offline_access', 'approver', 'viewer'] } } });
    expect(s).toEqual({ token: 'at', expiresAt: 2_000_000, email: 'a@b.c', tenant: 'acme', role: 'approver', via: 'oidc' });
  });
});
