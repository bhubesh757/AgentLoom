/** Connected-mode panels: the toolgate catalog (GET /v1/tools) and the MCP endpoint + API keys. */
import { useEffect, useState } from 'react';
import { KeyRound, RefreshCw, Server, Trash2 } from 'lucide-react';
import { Badge, Button, Card, Input, JsonView, Label, riskTone, toast } from './ui';
import { CatCopy, CatSectionTitle } from './CatBits';
import { getApi } from '../lib/api';
import { config } from '../lib/api/config';
import { friendlyMessage } from '../lib/api/errors';
import { toolFromApi } from '../lib/api/mappers';
import type { ApiKey } from '../lib/api/types';
import type { ToolDef } from '../types';

export function ServerTools() {
  const [tools, setTools] = useState<ToolDef[] | null>(null);
  const [err, setErr] = useState('');
  const load = () => {
    const api = getApi(); if (!api) return;
    setErr('');
    api.listTools().then((t) => setTools(t.map(toolFromApi))).catch((e) => setErr(friendlyMessage(e)));
  };
  useEffect(load, []);
  return (
    <section data-testid="server-tools" className="mb-10">
      <CatSectionTitle title="Server tools" sub="Run by toolgate for agents and flows on the server. High-risk tools wait for a human approval."
        right={<Button size="sm" variant="ghost" onClick={load} icon={<RefreshCw className="size-3.5" />}>Refresh</Button>} />
      {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
      {!tools && !err && <p className="text-sm text-ink-400">Loading the server catalog…</p>}
      {tools && (
        <div className="overflow-auto rounded-2xl border border-ink-700/70">
          <table className="w-full text-sm">
            <thead className="bg-ink-900 text-left text-xs text-ink-400"><tr><th className="px-3 py-2">Tool</th><th className="px-3 py-2">Category</th><th className="px-3 py-2">Risk</th><th className="px-3 py-2">Runs</th></tr></thead>
            <tbody className="divide-y divide-ink-800">
              {tools.map((t) => (
                <tr key={t.id} data-testid={`server-tool-${t.id}`}>
                  <td className="px-3 py-2"><div className="font-medium">{t.name}</div><code className="text-[11px] text-ink-400">{t.id}</code></td>
                  <td className="px-3 py-2 text-ink-300">{t.category}</td>
                  <td className="px-3 py-2"><Badge tone={riskTone(t.risk)}>{t.risk}</Badge></td>
                  <td className="px-3 py-2"><Badge tone={t.mode === 'local' ? 'cyan' : 'brand'}>{t.mode === 'local' ? 'native' : 'simulated'}</Badge></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="mt-2 text-xs text-ink-400">The catalog below is the browser's own; its playground runs in this tab.</p>
    </section>
  );
}

export function ServerMcp() {
  const url = config().mcpUrl;
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [name, setName] = useState('Claude Desktop');
  const [created, setCreated] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const api = getApi();
  const load = () => { api?.listApiKeys().then(setKeys).catch((e) => setErr(friendlyMessage(e))); };
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps
  const create = async () => {
    if (!api || !name.trim()) return;
    setErr('');
    try { const k = await api.createApiKey(name.trim()); setCreated(k.key); load(); toast(`Created key "${k.name}"`); }
    catch (e) { setErr(friendlyMessage(e)); }
  };
  const revoke = async (k: ApiKey) => {
    if (!api) return;
    try { await api.revokeApiKey(k.id); load(); toast(`Revoked "${k.name}"`); } catch (e) { setErr(friendlyMessage(e)); }
  };
  const clientConfig = JSON.stringify({ mcpServers: { agentloom: { url, headers: { Authorization: `Bearer ${created ?? 'al_<your API key>'}` } } } }, null, 2);
  return (
    <section data-testid="server-mcp" className="mt-12">
      <CatSectionTitle title="AgentLoom MCP server" sub="Live on your backend. Other apps connect with an API key." right={<Badge tone="green" className="text-xs">Connected</Badge>} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="space-y-4 p-5">
          <div>
            <div className="mb-1.5 text-xs font-medium text-ink-300">Endpoint</div>
            <div className="flex items-center gap-2"><code data-testid="mcp-endpoint" className="flex-1 truncate rounded-lg border border-ink-700 bg-ink-950/70 px-3 py-2 font-mono text-xs">{url}</code><CatCopy text={url} /></div>
            <p className="mt-2 text-xs text-ink-400">Tools: list_agents, list_flows, start_run, get_run, list_pending_approvals. Approvals stay with people.</p>
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between"><span className="text-xs font-medium text-ink-300">Client config</span><CatCopy text={clientConfig} /></div>
            <JsonView value={clientConfig} />
          </div>
        </Card>
        <Card className="space-y-4 p-5">
          <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <div className="flex-1"><Label htmlFor="key-name">New API key</Label><Input id="key-name" data-testid="api-key-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} /></div>
            <Button type="submit" variant="primary" data-testid="api-key-create" icon={<KeyRound className="size-4" />}>Create</Button>
          </form>
          {created && (
            <div data-testid="api-key-created" className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3">
              <div className="text-xs text-emerald-200">Copy it now. It is shown only once.</div>
              <div className="mt-1.5 flex items-center gap-2"><code className="flex-1 break-all font-mono text-xs">{created}</code><CatCopy text={created} /></div>
              <Button size="sm" variant="ghost" className="mt-2" onClick={() => setCreated(null)}>I saved it</Button>
            </div>
          )}
          {err && <p role="alert" className="text-sm text-red-300">{err}</p>}
          <ul className="divide-y divide-ink-800 rounded-xl border border-ink-800" data-testid="api-key-list">
            {keys.length === 0 && <li className="px-3 py-4 text-center text-xs text-ink-400"><Server className="mx-auto mb-1 size-4" />No keys yet.</li>}
            {keys.map((k) => (
              <li key={k.id} className="flex items-center gap-2 px-3 py-2 text-sm">
                <span className="flex-1 truncate">{k.name} <code className="text-[11px] text-ink-400">{k.prefix}…</code></span>
                {k.revokedAt ? <Badge>revoked</Badge> : <Button size="sm" variant="ghost" aria-label={`Revoke ${k.name}`} onClick={() => void revoke(k)} icon={<Trash2 className="size-3.5" />}>Revoke</Button>}
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </section>
  );
}
