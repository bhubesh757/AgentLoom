/**
 * Sign-in for backend mode. The access token lives in memory and sessionStorage (cleared when the
 * tab closes), never in localStorage. Dev mode calls POST /v1/auth/dev-token; OIDC mode uses
 * Keycloak through oidc-client-ts (authorization code + PKCE, silent renew with the refresh token).
 */
import type { ApiClient } from './client';
import type { RuntimeConfig } from './config';
import type { UserRole } from './types';

export interface Session { token: string; expiresAt: number; email?: string; role?: string; tenant?: string; via: 'dev' | 'oidc' }
interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

const KEY = 'agentloom-session';
const SKEW_MS = 30_000;

export function createSessionStore(storage: StorageLike | undefined, now: () => number = Date.now) {
  let current: Session | null = null;
  let reason: string | undefined;
  const subs = new Set<() => void>();
  try { const raw = storage?.getItem(KEY); if (raw) current = JSON.parse(raw); } catch { current = null; }
  const emit = () => subs.forEach((f) => f());
  const valid = () => (current && current.expiresAt - SKEW_MS > now() ? current : null);
  return {
    now,
    get: () => valid(),
    getToken: (): string | undefined => valid()?.token,
    set(s: Session) { current = s; reason = undefined; try { storage?.setItem(KEY, JSON.stringify(s)); } catch { /* private mode */ } emit(); },
    clear(why?: string) { current = null; reason = why; try { storage?.removeItem(KEY); } catch { /* ignore */ } emit(); },
    lastReason: () => reason,
    subscribe(fn: () => void) { subs.add(fn); return () => { subs.delete(fn); }; },
  };
}
export type SessionStore = ReturnType<typeof createSessionStore>;

const browserSession = () => { try { return typeof sessionStorage !== 'undefined' ? sessionStorage : undefined; } catch { return undefined; } };
/** The app's one session store. */
export const session = createSessionStore(browserSession());

export async function signInDev(api: ApiClient, store: SessionStore, b: { tenantName: string; email: string; role: UserRole }, now: () => number = store.now): Promise<Session> {
  const r = await api.devToken(b);
  const s: Session = { token: r.access_token, expiresAt: now() + r.expires_in * 1000, email: b.email, role: b.role, tenant: b.tenantName, via: 'dev' };
  store.set(s);
  return s;
}

// ------------------------------------------------------------------ OIDC (Keycloak)
const ROLES = ['owner', 'admin', 'builder', 'approver', 'viewer'];

export function oidcSettings(cfg: Pick<RuntimeConfig, 'oidcIssuer' | 'oidcClientId'>, loc: { origin: string; pathname: string }) {
  const here = `${loc.origin}${loc.pathname}`;
  return {
    authority: cfg.oidcIssuer, client_id: cfg.oidcClientId, response_type: 'code' as const, scope: 'openid profile email',
    redirect_uri: here, post_logout_redirect_uri: here, automaticSilentRenew: true, loadUserInfo: false,
  };
}

interface OidcUserLike { access_token: string; expires_at?: number; profile: Record<string, unknown> }
export function sessionFromOidcUser(u: OidcUserLike): Session {
  const p = u.profile ?? {};
  const roles = ((p.realm_access as { roles?: string[] } | undefined)?.roles ?? []);
  return {
    token: u.access_token, expiresAt: (u.expires_at ?? Math.floor(Date.now() / 1000) + 300) * 1000,
    email: typeof p.email === 'string' ? p.email : undefined,
    tenant: typeof p.tenant_id === 'string' ? p.tenant_id : undefined,
    role: ROLES.find((r) => roles.includes(r)), via: 'oidc',
  };
}

type UM = import('oidc-client-ts').UserManager;
let manager: Promise<UM> | null = null;

/** Lazy so demo mode never loads oidc-client-ts. */
export function oidcManager(cfg: RuntimeConfig): Promise<UM> {
  manager ??= import('oidc-client-ts').then(({ UserManager, WebStorageStateStore }) => {
    const um = new UserManager({ ...oidcSettings(cfg, window.location), userStore: new WebStorageStateStore({ store: window.sessionStorage }) });
    um.events.addUserLoaded((u) => session.set(sessionFromOidcUser(u)));
    um.events.addAccessTokenExpired(() => session.clear('expired'));
    um.events.addSilentRenewError(() => session.clear('expired'));
    return um;
  });
  return manager;
}

export async function oidcSignIn(cfg: RuntimeConfig) { await (await oidcManager(cfg)).signinRedirect(); }

/** On boot: finish a redirect back from Keycloak, or pick up a user still in sessionStorage. */
export async function oidcBoot(cfg: RuntimeConfig): Promise<Session | null> {
  const um = await oidcManager(cfg);
  const q = new URLSearchParams(window.location.search);
  if (q.has('code') && q.has('state')) {
    const u = await um.signinRedirectCallback();
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.hash || '#/'}`);
    const s = sessionFromOidcUser(u); session.set(s); return s;
  }
  if (q.has('error')) {
    window.history.replaceState(null, '', `${window.location.pathname}#/`);
    throw new Error(q.get('error_description') ?? q.get('error') ?? 'Sign-in failed');
  }
  const u = await um.getUser();
  if (u && !u.expired) { const s = sessionFromOidcUser(u); session.set(s); return s; }
  return null;
}

export async function signOut(cfg: RuntimeConfig) {
  const via = session.get()?.via;
  session.clear('signed-out');
  if (via === 'oidc' || cfg.authMode === 'oidc') {
    const um = await oidcManager(cfg);
    await um.removeUser();
    await um.signoutRedirect().catch(() => {});
  }
}
