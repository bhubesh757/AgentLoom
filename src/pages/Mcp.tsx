import { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { PlugZap, Plus, Trash2, Activity, Search, Globe, Terminal } from 'lucide-react';
import type { MCPServerConn } from '../types';
import { OWN_MCP_SERVER, uid, useApp } from '../store';
import { Badge, Button, Card, Empty, Input, Label, Modal, PageHeader, Select, JsonView, toast } from '../components/ui';
import { CatCopy, CatSectionTitle } from '../components/CatBits';
import { ServerMcp } from '../components/ServerPanels';
import { config } from '../lib/api/config';

const statusTone = (s: MCPServerConn['status']) => (s === 'connected' ? 'green' : s === 'error' ? 'red' : s === 'disconnected' ? 'neutral' : 'amber') as 'green' | 'red' | 'neutral' | 'amber';

function validMcpUrl(url: string) {
  if (url.startsWith('stdio://')) return url.length > 'stdio://'.length;
  try { const u = new URL(url); return u.protocol === 'https:'; } catch { return false; }
}

function AddServer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const upsertMcp = useApp((s) => s.upsertMcp);
  const [name, setName] = useState(''); const [url, setUrl] = useState('');
  const [transport, setTransport] = useState<MCPServerConn['transport']>('streamable-http'); const [auth, setAuth] = useState('');
  const [err, setErr] = useState('');
  const save = () => {
    if (!name.trim()) return setErr('Give the server a name.');
    if (!validMcpUrl(url.trim())) return setErr('URL must start with https:// or stdio://');
    upsertMcp({ id: uid('mcp'), name: name.trim(), url: url.trim(), transport: url.startsWith('stdio://') ? 'stdio' : transport, status: 'unknown', tools: [], authHeader: auth.trim() || undefined });
    toast(`Added ${name.trim()}`); setName(''); setUrl(''); setAuth(''); setErr(''); onClose();
  };
  return (
    <Modal open={open} onClose={onClose} title="Add MCP server">
      <form data-testid="add-mcp" className="space-y-4" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <div><Label htmlFor="mcp-name">Name</Label><Input id="mcp-name" data-testid="mcp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Linear" autoFocus /></div>
        <div><Label htmlFor="mcp-url" hint="https:// or stdio://">URL</Label><Input id="mcp-url" data-testid="mcp-url" value={url} onChange={(e) => { setUrl(e.target.value); setErr(''); }} placeholder="https://mcp.example.com/mcp" /></div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div><Label htmlFor="mcp-transport">Transport</Label>
            <Select id="mcp-transport" data-testid="mcp-transport" value={transport} onChange={(e) => setTransport(e.target.value as MCPServerConn['transport'])}>
              <option value="streamable-http">Streamable HTTP</option><option value="sse">SSE</option><option value="stdio">stdio</option>
            </Select></div>
          <div><Label htmlFor="mcp-auth" hint="optional">Auth header name</Label><Input id="mcp-auth" data-testid="mcp-auth" value={auth} onChange={(e) => setAuth(e.target.value)} placeholder="Authorization" /></div>
        </div>
        {err && <p role="alert" data-testid="mcp-error" className="text-sm text-red-300">{err}</p>}
        <p className="text-xs text-ink-400">The header value is read from your saved keys under the same name. It is never stored with the server.</p>
        <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" data-testid="mcp-save">Save server</Button></div>
      </form>
    </Modal>
  );
}

async function testConnection(m: MCPServerConn, secret?: string): Promise<{ ok: boolean; message: string }> {
  if (m.transport === 'stdio' || m.url.startsWith('stdio://')) return { ok: false, message: 'stdio servers run as local processes; a browser cannot start them. The phase 2 backend will host them.' };
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 5000);
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (m.authHeader && secret) headers[m.authHeader] = secret;
    const res = await fetch(m.url, { method: 'POST', signal: ctrl.signal, headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'AgentLoom', version: '0.1.0' } } }) });
    if (!res.ok) return { ok: false, message: `Server answered HTTP ${res.status}.` };
    return { ok: true, message: 'Initialize handshake succeeded.' };
  } catch (e) {
    if ((e as Error).name === 'AbortError') return { ok: false, message: 'No answer within 5 seconds.' };
    return { ok: false, message: 'The browser blocked the request (CORS) or the server is unreachable. A backend proxy arrives in phase 2 to connect any server.' };
  } finally { clearTimeout(t); }
}

function ServerCard({ m }: { m: MCPServerConn }) {
  const { upsertMcp, deleteMcp } = useApp();
  const secret = useApp((s) => (m.authHeader ? s.secrets[m.authHeader] : undefined));
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState('');
  const test = async () => {
    setBusy(true); const r = await testConnection(m, secret); setBusy(false); setMsg(r.message);
    upsertMcp({ ...m, status: r.ok ? 'connected' : 'error' });
  };
  return (
    <motion.div layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.98 }} data-testid={`mcp-server-${m.id}`}>
      <Card className="p-5 h-full flex flex-col">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-ink-700 bg-ink-850 text-ink-300">{m.transport === 'stdio' ? <Terminal className="size-4" /> : <Globe className="size-4" />}</span>
            <div className="min-w-0"><div className="font-medium truncate">{m.name}</div><code className="block text-[11px] text-ink-400 font-mono truncate">{m.url}</code></div>
          </div>
          <Badge tone={statusTone(m.status)} className="shrink-0"><span className="size-1.5 rounded-full bg-current" />{m.status}</Badge>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5"><Badge>{m.transport}</Badge>{m.authHeader && <Badge tone="brand">auth: {m.authHeader}</Badge>}<Badge>{m.tools.length} tools</Badge></div>
        {m.tools.length > 0 && <ul className="mt-3 space-y-1 text-xs text-ink-400">{m.tools.slice(0, 4).map((t) => <li key={t.name}><code className="text-ink-300">{t.name}</code> · {t.description}</li>)}</ul>}
        {msg && <p role="status" data-testid="mcp-test-msg" className={m.status === 'connected' ? 'mt-3 text-xs text-emerald-300' : 'mt-3 text-xs text-red-300'}>{msg}</p>}
        <div className="mt-auto pt-4 flex gap-2">
          <Button size="sm" onClick={test} disabled={busy} data-testid={`mcp-test-${m.id}`} icon={<Activity className="size-3.5" />}>{busy ? 'Testing…' : 'Test connection'}</Button>
          <Button size="sm" variant="ghost" aria-label={`Delete ${m.name}`} data-testid={`mcp-delete-${m.id}`} onClick={() => { deleteMcp(m.id); toast(`Removed ${m.name}`); }} icon={<Trash2 className="size-3.5" />}>Delete</Button>
        </div>
      </Card>
    </motion.div>
  );
}

function OwnServer() {
  const [q, setQ] = useState('');
  const config = JSON.stringify({ mcpServers: { agentloom: { url: OWN_MCP_SERVER.url, headers: { Authorization: 'Bearer <your AgentLoom token>' } } } }, null, 2);
  const tools = useMemo(() => { const s = q.trim().toLowerCase(); return OWN_MCP_SERVER.tools.filter((t) => !s || t.name.includes(s) || t.description.toLowerCase().includes(s)); }, [q]);
  return (
    <section data-testid="own-mcp" className="mt-12">
      <CatSectionTitle title="AgentLoom MCP server" sub="Other apps, such as Claude Desktop or Cursor, can connect to AgentLoom and call its tools." right={<Badge tone="amber" className="text-xs">Backend in phase 2</Badge>} />
      <div className="grid gap-4 lg:grid-cols-5">
        <Card className="p-5 lg:col-span-2 space-y-4">
          <div>
            <div className="text-xs font-medium text-ink-300 mb-1.5">Endpoint</div>
            <div className="flex items-center gap-2"><code className="flex-1 truncate rounded-lg border border-ink-700 bg-ink-950/70 px-3 py-2 text-xs font-mono">{OWN_MCP_SERVER.url}</code><CatCopy text={OWN_MCP_SERVER.url} /></div>
            <p className="mt-2 text-xs text-ink-400">Placeholder. The server goes live when the phase 2 backend is deployed on Render.</p>
          </div>
          <div>
            <div className="flex items-center justify-between mb-1.5"><span className="text-xs font-medium text-ink-300">Client config (Claude Desktop, Cursor)</span><CatCopy text={config} testId="copy-mcp-config" /></div>
            <JsonView value={config} />
          </div>
        </Card>
        <Card className="p-5 lg:col-span-3 flex flex-col min-h-0">
          <div className="flex items-center justify-between gap-3 mb-3"><span className="text-sm font-medium">Exposed tools <span className="text-ink-400 font-normal">{OWN_MCP_SERVER.tools.length}</span></span></div>
          <div className="relative mb-3"><Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-ink-400" aria-hidden />
            <Input data-testid="own-mcp-search" aria-label="Search exposed tools" placeholder="Filter tools" className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} /></div>
          <ul className="max-h-80 overflow-auto divide-y divide-ink-800 rounded-xl border border-ink-800">
            {tools.map((t) => <li key={t.name} className="px-3 py-2"><code className="text-xs text-brand-300">{t.name}</code><p className="text-xs text-ink-400 line-clamp-1">{t.description}</p></li>)}
            {tools.length === 0 && <li className="px-3 py-6 text-center text-xs text-ink-400">No tools match.</li>}
          </ul>
        </Card>
      </div>
    </section>
  );
}

export default function Mcp() {
  const servers = useApp((s) => s.mcpServers).filter((m) => m.id !== 'mcp-agentloom');
  const [adding, setAdding] = useState(false);
  return (
    <div data-testid="page-mcp">
      <PageHeader eyebrow="Model Context Protocol" title="MCP servers" subtitle="Connect external MCP servers so agents can use their tools, and expose AgentLoom's own tools to other apps."
        actions={<Button variant="primary" data-testid="add-mcp-open" onClick={() => setAdding(true)} icon={<Plus className="size-4" />}>Add server</Button>} />
      <CatSectionTitle title="Connected servers" sub={`${servers.length} configured`} />
      {servers.length === 0 ? (
        <Empty icon={<PlugZap className="size-6" />} title="No MCP servers yet" body="Add a server URL to make its tools available to your agents." action={<Button size="sm" onClick={() => setAdding(true)}>Add server</Button>} />
      ) : (
        <motion.div layout className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <AnimatePresence>{servers.map((m) => <ServerCard key={m.id} m={m} />)}</AnimatePresence>
        </motion.div>
      )}
      {config().mode === 'connected' ? <ServerMcp /> : <OwnServer />}
      <AddServer open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}
