import { useState } from 'react';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Bot, ChevronRight, Crown, ExternalLink, ShieldAlert, Sparkles, User } from 'lucide-react';
import type { ChatMsg } from '../store';
import { useApp } from '../store';
import { getProvider } from '../lib/providers';
import { Markdown } from './Markdown';
import { Badge, Button, JsonView, cx } from './ui';

export function ChatBubble({ m, agentName }: { m: ChatMsg; agentName?: string }) {
  const mine = m.role === 'user';
  return (
    <motion.div layout="position" initial={{ opacity: 0, y: 10, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
      data-testid={`chat-msg-${m.role}`} className={cx('flex gap-3', mine && 'flex-row-reverse')}>
      <div className={cx('grid size-8 shrink-0 place-items-center rounded-xl border', mine ? 'border-ink-700 bg-ink-800 text-ink-300' : 'border-brand-500/30 bg-brand-500/15 text-brand-300')}>
        {mine ? <User className="size-4" /> : <Sparkles className="size-4" />}
      </div>
      <div className={cx('min-w-0 max-w-[85%] md:max-w-[75%]', mine && 'flex flex-col items-end')}>
        {!mine && <div className="mb-1 text-[11px] text-ink-400">{agentName ?? 'AgentLoom assistant'}</div>}
        <div className={cx('rounded-2xl px-4 py-2.5 text-sm leading-relaxed', mine ? 'rounded-tr-md bg-brand-500 text-white whitespace-pre-wrap break-words' : 'rounded-tl-md border border-ink-700/70 bg-ink-900/90')}>
          {mine ? m.content : <Markdown source={m.content} />}
        </div>
        {m.attachment?.kind === 'agent' && <CreatedAgentCard agentId={m.attachment.agentId} />}
      </div>
    </motion.div>
  );
}

export function CreatedAgentCard({ agentId }: { agentId: string }) {
  const agent = useApp((s) => s.agents.find((a) => a.id === agentId));
  const all = useApp((s) => s.agents);
  const [open, setOpen] = useState(false);
  if (!agent) return <div className="mt-2 rounded-xl border border-dashed border-ink-700 p-3 text-xs text-ink-400">This agent was deleted.</div>;
  const subs = agent.subAgents.map((id) => all.find((a) => a.id === id)?.name).filter(Boolean) as string[];
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }} data-testid="created-agent-card"
      className="mt-2 w-full max-w-md rounded-2xl border border-brand-500/30 bg-gradient-to-b from-brand-500/10 to-ink-900/90 p-4">
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-xl border border-brand-500/40 bg-brand-500/15 text-brand-300">{agent.role === 'super' ? <Crown className="size-4" /> : <Bot className="size-4" />}</div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{agent.name}</span><Badge tone={agent.role === 'super' ? 'brand' : 'neutral'}>{agent.role}</Badge></div>
          <p className="mt-0.5 line-clamp-2 text-xs text-ink-400">{agent.description}</p>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-lg bg-ink-850 py-1.5"><div className="font-medium">{agent.tools.length}</div><div className="text-ink-400">tools</div></div>
        <div className="rounded-lg bg-ink-850 py-1.5"><div className="font-medium">{agent.guardrails.length}</div><div className="text-ink-400">guardrails</div></div>
        <div className="rounded-lg bg-ink-850 py-1.5"><div className="truncate px-1 font-medium">{getProvider(agent.provider)?.name.split(' ')[0] ?? agent.provider}</div><div className="truncate px-1 text-ink-400">{agent.model}</div></div>
      </div>
      {subs.length > 0 && <div className="mt-3 text-xs text-ink-300"><span className="text-ink-400">Sub agents: </span>{subs.join(', ')}</div>}
      {agent.tools.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{agent.tools.slice(0, 6).map((t) => <span key={t} className="rounded bg-ink-850 px-1.5 py-0.5 font-mono text-[10px] text-ink-300">{t}</span>)}</div>}
      <div className="mt-3 flex items-center justify-between gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="focus-ring inline-flex items-center gap-1 rounded text-xs text-ink-300 hover:text-ink-100">
          <ChevronRight className={cx('size-3.5 transition-transform', open && 'rotate-90')} />{open ? 'Hide JSON' : 'Show JSON'}
        </button>
        <Link to={`/agents/${agent.id}`} data-testid="open-in-editor" className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-400">Open in editor<ExternalLink className="size-3" /></Link>
      </div>
      {open && <JsonView value={agent} className="mt-3 max-h-64" />}
    </motion.div>
  );
}

export function TypingIndicator({ label }: { label: string }) {
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex items-center gap-3" data-testid="chat-typing" aria-live="polite">
      <div className="grid size-8 place-items-center rounded-xl border border-brand-500/30 bg-brand-500/15 text-brand-300"><Sparkles className="size-4" /></div>
      <div className="flex items-center gap-1 rounded-2xl rounded-tl-md border border-ink-700/70 bg-ink-900/90 px-4 py-3" aria-label={`${label} is typing`}>
        {[0, 1, 2].map((i) => <motion.span key={i} className="size-1.5 rounded-full bg-ink-300" animate={{ opacity: [0.3, 1, 0.3], y: [0, -2, 0] }} transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.15 }} />)}
      </div>
    </motion.div>
  );
}

export function ApprovalCard({ what, onAnswer }: { what: string; onAnswer: (ok: boolean) => void }) {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} data-testid="chat-approval" role="alertdialog" aria-label="Approval needed"
      className="ml-11 max-w-md rounded-2xl border border-amber-500/30 bg-amber-500/5 p-4">
      <div className="flex items-start gap-2 text-sm text-amber-100"><ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-300" /><div><div className="font-medium">Approval needed</div><div className="mt-0.5 text-amber-200/80">{what}</div></div></div>
      <div className="mt-3 flex gap-2">
        <Button size="sm" variant="primary" data-testid="chat-approve" onClick={() => onAnswer(true)}>Approve</Button>
        <Button size="sm" variant="danger" data-testid="chat-reject" onClick={() => onAnswer(false)}>Reject</Button>
      </div>
    </motion.div>
  );
}
