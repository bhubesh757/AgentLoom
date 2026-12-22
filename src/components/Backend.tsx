/** Connected (backend) mode UI: mode badge, connection settings, sign-in gate, user menu. */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Cloud, CloudOff, KeyRound, LogOut, RefreshCw, Server } from 'lucide-react';
import { Badge, Button, Input, Label, Modal, Select, cx, toast } from './ui';
import { config } from '../lib/api/config';
import { clearConnectionOverride, saveConnectionOverride } from '../lib/api/config';
import { oidcBoot, oidcSignIn, session, signInDev, signOut } from '../lib/api/auth';
import { friendlyMessage } from '../lib/api/errors';
import { getApi } from '../lib/api';
import type { UserRole } from '../lib/api/types';
import { connectRemote, remote } from '../store/remote';
import { useApp } from '../store';

const useSession = () => useSyncExternalStore(session.subscribe, session.get, session.get);

export function ConnectionDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const c = config();
  const [api, setApi] = useState(c.apiUrl);
  const [ing, setIng] = useState(c.ingressUrl);
  const [err, setErr] = useState('');
  const valid = (u: string) => !u || /^https?:\/\/[^\s]+$/.test(u.trim());
  const save = () => {
    if (!valid(api) || !valid(ing)) return setErr('URLs must start with http:// or https://');
    saveConnectionOverride({ apiUrl: api, ingressUrl: ing });
    window.location.reload();
  };
  return (
    <Modal open={open} onClose={onClose} title="Connection">
      <form className="space-y-4" data-testid="connection-form" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <p className="text-sm text-ink-400">Leave the API URL empty for the offline demo (everything runs in this browser). Set it to use the AgentLoom backend.</p>
        <div><Label htmlFor="conn-api" hint="e.g. https://app.example.com/api">API URL</Label>
          <Input id="conn-api" data-testid="conn-api" value={api} onChange={(e) => { setApi(e.target.value); setErr(''); }} placeholder="http://localhost:8080" /></div>
        <div><Label htmlFor="conn-ing" hint="optional, live run events">Ingress URL</Label>
          <Input id="conn-ing" data-testid="conn-ingress" value={ing} onChange={(e) => { setIng(e.target.value); setErr(''); }} placeholder="http://localhost:8070" /></div>
        {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          {c.overridden && <Button type="button" variant="ghost" onClick={() => { clearConnectionOverride(); window.location.reload(); }}>Reset to default</Button>}
          <Button type="button" variant="ghost" data-testid="conn-demo" onClick={() => { saveConnectionOverride({ apiUrl: '', ingressUrl: '' }); window.location.reload(); }}>Use demo mode</Button>
          <Button type="submit" variant="primary" data-testid="conn-save">Save and reload</Button>
        </div>
      </form>
    </Modal>
  );
}

/** "Demo" or "Connected" pill; opens the connection settings. */
export function ModeBadge({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const connected = config().mode === 'connected';
  const status = useApp((s) => s.remote.status);
  return (
    <>
      <button type="button" data-testid="mode-badge" data-mode={connected ? 'connected' : 'demo'} onClick={() => setOpen(true)} title="Connection settings"
        className={cx('focus-ring inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium', connected ? (status === 'error' ? 'border-red-500/40 text-red-300' : 'border-emerald-500/30 text-emerald-300') : 'border-amber-500/30 text-amber-300', className)}>
        {connected ? <Cloud className="size-3.5" aria-hidden /> : <CloudOff className="size-3.5" aria-hidden />}
        {connected ? 'Connected' : 'Demo'}
      </button>
      {open && <ConnectionDialog open onClose={() => setOpen(false)} />}
    </>
  );
}

export function UserMenu() {
  const s = useSession();
  if (config().mode !== 'connected' || !s) return null;
  return (
    <div className="flex items-center gap-2 text-[11px] text-ink-400" data-testid="user-menu">
      <span className="truncate" title={s.email}>{s.email ?? 'signed in'}{s.role ? ` · ${s.role}` : ''}</span>
      <button type="button" data-testid="sign-out" aria-label="Sign out" className="focus-ring ml-auto rounded p-1 hover:text-ink-100" onClick={() => void signOut(config())}><LogOut className="size-3.5" /></button>
    </div>
  );
}

function SignIn({ error }: { error?: string }) {
  const c = config();
  const [tenant, setTenant] = useState('acme');
  const [email, setEmail] = useState('me@acme.test');
  const [role, setRole] = useState<UserRole>('owner');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(error ?? (session.lastReason() === 'expired' ? 'Your session ended. Please sign in again.' : ''));
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      if (c.authMode === 'oidc') await oidcSignIn(c);
      else await signInDev(getApi()!, session, { tenantName: tenant.trim(), email: email.trim(), role });
    } catch (e) { setErr(friendlyMessage(e)); } finally { setBusy(false); }
  };
  return (
    <div className="grid min-h-full place-items-center p-6" data-testid="sign-in">
      <motion.form initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}
        className="glass w-full max-w-sm space-y-4 rounded-2xl p-6">
        <div className="flex items-center gap-2.5"><img src="./favicon.svg" alt="" className="size-8" /><div><div className="font-semibold">Sign in to AgentLoom</div><div className="text-xs text-ink-400 truncate">{c.apiUrl}</div></div></div>
        {c.authMode === 'dev' ? (<>
          <Badge tone="amber">Dev sign-in · local and test only</Badge>
          <div><Label htmlFor="si-tenant">Workspace (tenant)</Label><Input id="si-tenant" data-testid="si-tenant" value={tenant} onChange={(e) => setTenant(e.target.value)} required /></div>
          <div><Label htmlFor="si-email">Email</Label><Input id="si-email" data-testid="si-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
          <div><Label htmlFor="si-role">Role</Label>
            <Select id="si-role" data-testid="si-role" value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
              {['owner', 'admin', 'builder', 'approver', 'viewer'].map((r) => <option key={r} value={r}>{r}</option>)}
            </Select></div>
        </>) : <p className="text-sm text-ink-400">You will be sent to your organisation's sign-in page (Keycloak) and back.</p>}
        {err && <p role="alert" data-testid="si-error" className="text-sm text-red-300">{err}</p>}
        <Button type="submit" variant="primary" className="w-full" disabled={busy} data-testid="si-submit" icon={<KeyRound className="size-4" />}>{busy ? 'Signing in…' : c.authMode === 'oidc' ? 'Continue with Keycloak' : 'Sign in'}</Button>
        <div className="text-center"><ModeBadge /></div>
      </motion.form>
    </div>
  );
}

/** In connected mode, nothing renders until the user is signed in and the workspace is loaded. */
export function AuthGate({ children }: { children: ReactNode }) {
  const c = config();
  const s = useSession();
  const [booting, setBooting] = useState(c.mode === 'connected' && c.authMode === 'oidc');
  const [bootError, setBootError] = useState<string>();
  const remoteState = useApp((x) => x.remote);

  useEffect(() => {
    if (c.mode !== 'connected' || c.authMode !== 'oidc') return;
    oidcBoot(c).catch((e) => setBootError(friendlyMessage(e))).finally(() => setBooting(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const token = s?.token;
  useEffect(() => {
    if (c.mode !== 'connected' || !token) return;
    const r = remote() ?? connectRemote(getApi()!, toast);
    void r.loadAll();
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  if (c.mode !== 'connected') return <>{children}</>;
  if (booting) return <div className="p-10 text-sm text-ink-400">Signing in…</div>;
  if (!s) return <SignIn error={bootError} />;
  if (remoteState.status === 'error') {
    return (
      <div className="grid min-h-full place-items-center p-6" data-testid="load-error">
        <div className="glass max-w-md space-y-3 rounded-2xl p-6 text-center">
          <Server className="mx-auto size-6 text-red-300" aria-hidden />
          <div className="font-semibold">Could not load your workspace</div>
          <p className="text-sm text-ink-400">{remoteState.error}</p>
          <div className="flex justify-center gap-2">
            <Button onClick={() => void remote()?.loadAll()} icon={<RefreshCw className="size-4" />}>Try again</Button>
            <ModeBadge />
          </div>
        </div>
      </div>
    );
  }
  if (remoteState.status !== 'ready') return <div className="p-10 text-sm text-ink-400" data-testid="loading-workspace">Loading your workspace…</div>;
  return <>{children}</>;
}
