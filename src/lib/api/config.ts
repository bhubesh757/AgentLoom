/**
 * Runtime connection settings. Order: Settings-panel override (localStorage, URLs only) →
 * window.__AGENTLOOM_CONFIG__ from /config.js (written by the container at start) → VITE_* build env.
 * Empty API URL = offline demo mode (everything runs in the browser, as before).
 */
export type AuthMode = 'dev' | 'oidc';
export interface RuntimeConfig {
  apiUrl: string; ingressUrl: string; mcpUrl: string; authMode: AuthMode; oidcIssuer: string; oidcClientId: string;
  mode: 'demo' | 'connected'; overridden: boolean;
}
export interface WindowConfig { apiUrl?: string; ingressUrl?: string; mcpUrl?: string; authMode?: AuthMode; oidcIssuer?: string; oidcClientId?: string }
interface StorageLike { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void }

const OVERRIDE_KEY = 'agentloom-connection';

const cleanUrl = (v: unknown): string => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? s.replace(/\/+$/, '') : ''; } catch { return ''; }
};

function safeStorage(): StorageLike | undefined {
  try { return typeof localStorage !== 'undefined' ? localStorage : undefined; } catch { return undefined; }
}

export function readOverride(storage = safeStorage()): { apiUrl: string; ingressUrl: string } | null {
  try {
    const raw = storage?.getItem(OVERRIDE_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    return { apiUrl: cleanUrl(o.apiUrl), ingressUrl: cleanUrl(o.ingressUrl) };
  } catch { return null; }
}
export function saveConnectionOverride(o: { apiUrl: string; ingressUrl: string }, storage = safeStorage()) {
  storage?.setItem(OVERRIDE_KEY, JSON.stringify({ apiUrl: cleanUrl(o.apiUrl), ingressUrl: cleanUrl(o.ingressUrl) }));
}
export function clearConnectionOverride(storage = safeStorage()) { storage?.removeItem(OVERRIDE_KEY); }

export function readConfig(src: { env?: Record<string, string | undefined>; win?: WindowConfig; storage?: StorageLike } = {}): RuntimeConfig {
  const env = src.env ?? ((import.meta as unknown as { env?: Record<string, string> }).env ?? {});
  const win = 'win' in src ? src.win : (globalThis as { __AGENTLOOM_CONFIG__?: WindowConfig }).__AGENTLOOM_CONFIG__;
  const ovr = readOverride('storage' in src ? src.storage : safeStorage());
  const pick = (w: unknown, e: unknown) => (typeof w === 'string' && w.trim() ? w.trim() : typeof e === 'string' ? e.trim() : '');
  const apiUrl = ovr ? ovr.apiUrl : cleanUrl(pick(win?.apiUrl, env.VITE_API_URL));
  const ingressUrl = ovr ? ovr.ingressUrl : cleanUrl(pick(win?.ingressUrl, env.VITE_INGRESS_URL));
  const authMode: AuthMode = pick(win?.authMode, env.VITE_AUTH_MODE) === 'oidc' ? 'oidc' : 'dev';
  let mcpUrl = cleanUrl(pick(win?.mcpUrl, env.VITE_MCP_URL));
  if (!mcpUrl && apiUrl) mcpUrl = new URL('/mcp', apiUrl).href;
  return {
    apiUrl, ingressUrl, mcpUrl: apiUrl ? mcpUrl : '', authMode,
    oidcIssuer: cleanUrl(pick(win?.oidcIssuer, env.VITE_OIDC_ISSUER)),
    oidcClientId: pick(win?.oidcClientId, env.VITE_OIDC_CLIENT_ID) || 'agentloom-web',
    mode: apiUrl ? 'connected' : 'demo', overridden: !!ovr,
  };
}

let cached: RuntimeConfig | null = null;
/** The config for this page load (a change in Settings reloads the page). */
export const config = (): RuntimeConfig => (cached ??= readConfig());
export const isConnected = () => config().mode === 'connected';
/** Tests only. */
export const resetConfigCache = () => { cached = null; };
