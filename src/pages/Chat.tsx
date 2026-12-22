import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowUp, Bot, Crown, MessageSquare, Sparkles, Trash2 } from 'lucide-react';
import type { AgentSpec, ChatMessage, FlowRun, RunStep } from '../types';
import { useApp, type ChatMsg } from '../store';
import { getApi } from '../lib/api';
import { friendlyMessage } from '../lib/api/errors';
import { AGENT_JSON_INSTRUCTIONS, coerceAgentSpec, generateAgentSpec, nameFrom, parseCommand } from '../lib/agentgen';
import { complete, getProvider } from '../lib/providers';
import { runAgent, runFlow, type EngineDeps } from '../lib/engine';
import { TOOLS } from '../lib/tools';
import { TEMPLATES } from '../content/templates';
import { Button, Select, cx } from '../components/ui';
import { ApprovalCard, ChatBubble, TypingIndicator } from '../components/ChatParts';

const DEFAULT = 'default';
const SUGGESTIONS = [
  '/create agent that triages support emails and drafts replies',
  '/create-super coordinate an incident response team',
  '/tools pdf',
  '/run Incident Copilot',
  '/help',
];
const HELP = `Here is what I understand:

- \`/create <description>\` builds a solo agent from a plain description
- \`/create-super <description>\` builds a super agent plus two linked sub agents
- \`/agents\` lists your agents
- \`/tools <word>\` finds tools, for example \`/tools pdf\`
- \`/run <flow name>\` runs a flow and pauses for approval on high-risk steps
- \`/help\` shows this list

Anything else goes to the agent selected on the left, or to me if none is selected. You can also write "create an agent that ..." in plain words.`;

const SYSTEM = 'You are the AgentLoom assistant inside a browser-based studio for building AI agents, super agents with sub agents, flows, tools, guardrails and MCP connections. Answer briefly and concretely. Suggest chat commands like /create, /create-super, /tools, /run and /help when they help.';

function extractJson(text: string): unknown {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('The model did not return JSON.');
  return JSON.parse(m[0]);
}

function friendly(e: unknown) {
  const msg = (e as Error)?.message ?? String(e);
  if (/api key/i.test(msg)) return `${msg} Open **Models & keys** to add it, or pick the offline Mock model as the default.`;
  if (/failed to fetch|network/i.test(msg)) return `I could not reach the model provider (${msg}). Check your connection, or for Ollama make sure it is running with OLLAMA_ORIGINS=*.`;
  return `Something went wrong: ${msg}`;
}

const stepLine = (s: RunStep) => `- **${s.label}** (${s.type}) · ${s.status}${s.note ? ` · ${s.note}` : ''} · ${s.ms} ms`;
const short = (v: unknown, n = 600) => { const t = typeof v === 'string' ? v : JSON.stringify(v, null, 2); return t && t.length > n ? `${t.slice(0, n)}…` : t ?? ''; };

export default function Chat() {
  const chat = useApp((s) => s.chat);
  const agents = useApp((s) => s.agents);
  const addChat = useApp((s) => s.addChat);
  const clearChat = useApp((s) => s.clearChat);
  const [selected, setSelected] = useState<string>(DEFAULT);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<{ what: string } | null>(null);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const selectedAgent = agents.find((a) => a.id === selected);

  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }, [chat.length, busy, pending]);
  useEffect(() => () => { resolver.current?.(false); }, []);
  useEffect(() => { if (selected !== DEFAULT && !selectedAgent) setSelected(DEFAULT); }, [selected, selectedAgent]);

  const say = (content: string, extra: Partial<ChatMsg> = {}) => addChat({ role: 'assistant', content, ...extra });

  const deps = (): EngineDeps => {
    const s = useApp.getState();
    return {
      agents: s.agents, policies: s.policies, getKey: (k) => s.secrets[k],
      approve: (what) => new Promise<boolean>((resolve) => { resolver.current = resolve; setPending({ what }); }),
    };
  };
  const answer = (ok: boolean) => { const r = resolver.current; resolver.current = null; setPending(null); r?.(ok); };

  async function buildSpec(description: string, role: 'solo' | 'super'): Promise<{ spec: AgentSpec; via: string }> {
    const { settings, secrets } = useApp.getState();
    const p = getProvider(settings.defaultProvider);
    const live = p && p.id !== 'mock' && (!p.keyName || !!secrets[p.keyName]);
    const withDefaults = (a: AgentSpec): AgentSpec => ({ ...a, role, provider: settings.defaultProvider, model: settings.defaultModel });
    const api = getApi();
    if (api) {
      // Backend mode: the server's LLM drafts the agent (POST /v1/agents/generate); it is saved like any other agent.
      try {
        const d = await api.generateAgent(description, role);
        const spec = coerceAgentSpec({ ...d, id: undefined }, description);
        return { spec: { ...spec, role, tools: d.tools ?? spec.tools, ...(d.provider ? { provider: d.provider as AgentSpec['provider'] } : {}), ...(d.model ? { model: d.model } : {}) }, via: 'the AgentLoom server' };
      } catch (e) {
        return { spec: withDefaults(generateAgentSpec(description, { role })), via: `the offline generator, because the server could not draft it: ${friendlyMessage(e)}` };
      }
    }
    if (live) {
      try {
        const msgs: ChatMessage[] = [
          { role: 'system', content: `${AGENT_JSON_INSTRUCTIONS}\nRole must be "${role}".\nAvailable tool ids: ${TOOLS.map((t) => t.id).join(', ')}` },
          { role: 'user', content: description },
        ];
        const r = await complete({ provider: p.id, model: settings.defaultModel, messages: msgs, temperature: 0.2, json: true }, (k) => secrets[k]);
        return { spec: withDefaults(coerceAgentSpec(extractJson(r.text), description)), via: `${p.name} (${settings.defaultModel})` };
      } catch (e) {
        return { spec: withDefaults(generateAgentSpec(description, { role })), via: `the offline generator, because ${p.name} failed: ${(e as Error).message}` };
      }
    }
    return { spec: withDefaults(generateAgentSpec(description, { role })), via: 'the offline generator (set a default model with a key in Models & keys to use an LLM)' };
  }

  async function handle(text: string) {
    const cmd = parseCommand(text);
    const { upsertAgent, addRun } = useApp.getState();
    switch (cmd.kind) {
      case 'help': say(HELP); return;
      case 'list-agents': {
        const list = useApp.getState().agents;
        if (!list.length) { say('You have no agents yet. Try `/create agent that summarises meeting notes`.'); return; }
        say(`You have ${list.length} agent${list.length === 1 ? '' : 's'}:\n\n${list.map((a) => `- **${a.name}** · ${a.role} · ${a.model} · ${a.tools.length} tools${a.role === 'super' ? ` · ${a.subAgents.length} sub agents` : ''}`).join('\n')}`);
        return;
      }
      case 'list-tools': {
        const words = cmd.query.toLowerCase().split(/\s+/).filter(Boolean);
        const scored = TOOLS.map((t) => {
          const hay = `${t.id} ${t.name} ${t.description} ${t.category}`.toLowerCase();
          return { t, score: words.length ? words.reduce((s, w) => s + (hay.includes(w) ? (t.id.includes(w) || t.name.toLowerCase().includes(w) ? 3 : 1) : 0), 0) : 1 };
        }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
        if (!scored.length) { say(`No tools match "${cmd.query}". Try a broader word such as \`text\`, \`date\` or \`json\`.`); return; }
        say(`${words.length ? `Top ${scored.length} tools for "${cmd.query}"` : `${scored.length} of ${TOOLS.length} tools`}:\n\n| Tool | Category | Risk |\n|---|---|---|\n${scored.map(({ t }) => `| **${t.name}** \`${t.id}\` | ${t.category} | ${t.risk} |`).join('\n')}`);
        return;
      }
      case 'create-agent': case 'create-super': {
        const role = cmd.kind === 'create-super' ? 'super' : 'solo';
        const { spec, via } = await buildSpec(cmd.description, role);
        let subs: AgentSpec[] = [];
        if (role === 'super') {
          const base = spec.name.replace(/\s*Agent$/i, '') || nameFrom(cmd.description).replace(/\s*Agent$/i, '');
          const { settings } = useApp.getState();
          const mk = (task: string, suffix: string): AgentSpec => ({ ...generateAgentSpec(`${task} ${cmd.description}`, { provider: settings.defaultProvider, model: settings.defaultModel }), role: 'sub', name: `${base} ${suffix}` });
          subs = [mk('Research, gather facts and analyse the situation to', 'Analyst'), mk('Plan actions and draft clear messages to', 'Responder')];
          subs.forEach(upsertAgent);
          spec.subAgents = subs.map((s) => s.id);
        }
        upsertAgent(spec);
        say(`Created **${spec.name}** with ${via}.${subs.length ? ` It delegates to ${subs.map((s) => `**${s.name}**`).join(' and ')}.` : ''} It has ${spec.tools.length} tools and ${spec.guardrails.length} guardrails. Open it in the editor to adjust the prompt or test it.`, { attachment: { kind: 'agent', agentId: spec.id } });
        return;
      }
      case 'run-flow': {
        const flows = useApp.getState().flows;
        const flow = flows.find((f) => f.name.toLowerCase() === cmd.name.toLowerCase()) ?? flows.find((f) => f.name.toLowerCase().includes(cmd.name.toLowerCase()));
        if (!flow) { say(`I could not find a flow named "${cmd.name}". Your flows: ${flows.map((f) => `**${f.name}**`).join(', ') || 'none yet'}.`); return; }
        const sample = TEMPLATES.find((t) => t.flow.id === flow.id)?.sampleInput ?? 'Run started from chat.';
        say(`Running **${flow.name}** with its sample input. High-risk steps will wait for your approval here.`);
        const run: FlowRun = await runFlow(flow, sample, deps());
        addRun(run);
        const verdict = run.status === 'ok' ? 'finished' : run.status === 'blocked' ? 'stopped at a blocked step' : 'failed';
        say(`**${flow.name}** ${verdict} after ${run.steps.length} steps.\n\n${run.steps.map(stepLine).join('\n')}\n\n**Output**\n\n\`\`\`\n${short(run.output)}\n\`\`\``);
        return;
      }
      case 'message': {
        const agent = selected !== DEFAULT ? useApp.getState().agents.find((a) => a.id === selected) : undefined;
        if (agent) {
          const r = await runAgent(agent, cmd.text, deps());
          if (r.blocked) { say(`A guardrail stopped this message: ${r.blocked}`, { agentId: agent.id }); return; }
          const out = (r.output ?? {}) as { reply?: string; tools?: { tool: string; ok: boolean }[]; subAgents?: { agent: string; blocked?: string }[] };
          const notes = [
            out.tools?.length ? `Tools used: ${out.tools.map((t) => `\`${t.tool}\`${t.ok ? '' : ' (error)'}`).join(', ')}` : '',
            out.subAgents?.length ? `Sub agents: ${out.subAgents.map((s) => `${s.agent}${s.blocked ? ' (blocked)' : ''}`).join(', ')}` : '',
          ].filter(Boolean);
          say(`${out.reply ?? short(r.output)}${notes.length ? `\n\n> ${notes.join(' · ')}` : ''}`, { agentId: agent.id });
          return;
        }
        const { settings, secrets, chat: history } = useApp.getState();
        const prior: ChatMessage[] = history.filter((m) => !m.agentId).slice(-8, -1).map((m) => ({ role: m.role, content: m.content }));
        const r = await complete({ provider: settings.defaultProvider, model: settings.defaultModel, messages: [{ role: 'system', content: SYSTEM }, ...prior, { role: 'user', content: cmd.text }], temperature: 0.4 }, (k) => secrets[k]);
        say(settings.defaultProvider === 'mock' ? `${r.text}\n\nThis reply comes from the offline Mock model. Add a key in **Models & keys** for real answers, or type \`/help\`.` : r.text);
        return;
      }
    }
  }

  async function send(raw?: string) {
    const text = (raw ?? input).trim();
    if (!text || busy) return;
    setInput('');
    addChat({ role: 'user', content: text, agentId: selected !== DEFAULT ? selected : undefined });
    setBusy(true);
    try { await handle(text); } catch (e) { say(friendly(e)); } finally { setBusy(false); inputRef.current?.focus(); }
  }

  const nameOf = (m: ChatMsg) => (m.agentId ? agents.find((a) => a.id === m.agentId)?.name : undefined);
  const activeLabel = selectedAgent?.name ?? 'AgentLoom assistant';

  return (
    <div data-testid="page-chat" className="flex h-[calc(100dvh-6.5rem)] min-h-[480px] gap-4 md:h-[calc(100dvh-8.5rem)] lg:h-[calc(100dvh-5rem)]">
      <aside className="hidden w-64 shrink-0 flex-col overflow-hidden rounded-2xl border border-ink-700/70 bg-ink-900/70 md:flex" aria-label="Choose who to talk to">
        <div className="border-b border-ink-800 px-4 py-3 text-xs font-medium uppercase tracking-wider text-ink-400">Talk to</div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2" role="listbox" aria-label="Agents">
          <AgentRow id={DEFAULT} name="AgentLoom assistant" sub="Builds agents, finds tools, runs flows" active={selected === DEFAULT} onPick={setSelected} icon={<Sparkles className="size-4" />} />
          {agents.length > 0 && <div className="px-2 pb-1 pt-3 text-[11px] uppercase tracking-wider text-ink-400">Your agents</div>}
          {agents.map((a) => <AgentRow key={a.id} id={a.id} name={a.name} sub={`${a.role} · ${a.model}`} active={selected === a.id} onPick={setSelected} icon={a.role === 'super' ? <Crown className="size-4" /> : <Bot className="size-4" />} />)}
        </div>
      </aside>

      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-ink-700/70 bg-ink-900/40">
        <header className="flex items-center justify-between gap-3 border-b border-ink-800 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <MessageSquare className="size-4 shrink-0 text-brand-300" />
            <span className="hidden truncate text-sm font-medium md:inline">{activeLabel}</span>
            <Select aria-label="Talk to" data-testid="chat-agent-select" className="h-9 md:hidden" value={selected} onChange={(e) => setSelected(e.target.value)}>
              <option value={DEFAULT}>AgentLoom assistant</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          </div>
          <Button size="sm" variant="ghost" data-testid="chat-clear" icon={<Trash2 className="size-3.5" />} onClick={() => { answer(false); clearChat(); }} disabled={!chat.length && !busy}>Clear</Button>
        </header>

        <div ref={scroller} className="flex-1 space-y-5 overflow-y-auto px-4 py-6 md:px-6" aria-live="polite" data-testid="chat-messages">
          {chat.length === 0 && !busy && (
            <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="mx-auto flex max-w-xl flex-col items-center pt-6 text-center md:pt-14">
              <div className="grid size-14 place-items-center rounded-2xl border border-brand-500/30 bg-brand-500/15 text-brand-300 shadow-[0_0_40px_-10px_var(--color-brand-500)]"><Sparkles className="size-6" /></div>
              <h1 className="mt-5 text-2xl font-semibold tracking-tight">Describe an agent. Get a working spec.</h1>
              <p className="mt-2 text-sm text-ink-400">Type a command or plain request. Without an API key, agents are generated offline and replies come from the Mock model.</p>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map((s, i) => (
                  <motion.button key={s} type="button" data-testid={`chat-suggestion-${i}`} onClick={() => send(s)} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 + i * 0.05 }} whileHover={{ y: -2 }}
                    className="focus-ring rounded-full border border-ink-700 bg-ink-850 px-3.5 py-1.5 text-left font-mono text-xs text-ink-200 hover:border-brand-500/40 hover:text-white">{s}</motion.button>
                ))}
              </div>
            </motion.div>
          )}
          {chat.map((m) => <ChatBubble key={m.id} m={m} agentName={m.role === 'assistant' ? nameOf(m) : undefined} />)}
          <AnimatePresence>
            {pending && <ApprovalCard key="approval" what={pending.what} onAnswer={answer} />}
            {busy && !pending && <TypingIndicator key="typing" label={activeLabel} />}
          </AnimatePresence>
        </div>

        <form className="border-t border-ink-800 p-3 md:p-4" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <div className="flex items-end gap-2 rounded-2xl border border-ink-700 bg-ink-850 p-2 transition-colors focus-within:border-brand-500/60">
            <label htmlFor="chat-input" className="sr-only">Message</label>
            <textarea id="chat-input" ref={inputRef} data-testid="chat-input" rows={1} value={input}
              onChange={(e) => { setInput(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 180)}px`; }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
              placeholder={selectedAgent ? `Message ${selectedAgent.name}` : 'Try /create agent that ... or /help'}
              className="max-h-44 min-h-[2.25rem] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-ink-100 outline-none placeholder:text-ink-400" />
            <button type="submit" data-testid="chat-send" aria-label="Send" disabled={!input.trim() || busy}
              className={cx('focus-ring grid size-9 shrink-0 place-items-center rounded-xl transition-all', input.trim() && !busy ? 'bg-brand-500 text-white hover:bg-brand-400' : 'bg-ink-800 text-ink-400')}>
              <ArrowUp className="size-4" />
            </button>
          </div>
          <p className="mt-1.5 px-1 text-[11px] text-ink-400">Enter to send · Shift+Enter for a new line</p>
        </form>
      </section>
    </div>
  );
}

function AgentRow({ id, name, sub, active, onPick, icon }: { id: string; name: string; sub: string; active: boolean; onPick: (id: string) => void; icon: React.ReactNode }) {
  return (
    <button type="button" role="option" aria-selected={active} data-testid={`chat-agent-${id}`} onClick={() => onPick(id)}
      className={cx('focus-ring relative flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors', active ? 'text-white' : 'text-ink-300 hover:bg-ink-850 hover:text-ink-100')}>
      {active && <motion.span layoutId="chat-agent-pill" className="absolute inset-0 rounded-xl border border-brand-500/30 bg-brand-500/15" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />}
      <span className={cx('relative grid size-8 shrink-0 place-items-center rounded-lg border', active ? 'border-brand-500/40 text-brand-300' : 'border-ink-700 text-ink-400')}>{icon}</span>
      <span className="relative min-w-0"><span className="block truncate text-sm">{name}</span><span className="block truncate text-[11px] text-ink-400">{sub}</span></span>
    </button>
  );
}
