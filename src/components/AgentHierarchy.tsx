import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Bot, Crown } from 'lucide-react';
import type { AgentRole, AgentSpec } from '../types';
import { Badge, cx } from './ui';

export const roleTone = (r: AgentRole) => (r === 'super' ? 'brand' : r === 'sub' ? 'cyan' : 'neutral') as 'brand' | 'cyan' | 'neutral';
export const roleLabel = (r: AgentRole) => (r === 'super' ? 'Super agent' : r === 'sub' ? 'Sub agent' : 'Solo');

/** Indented tree: each super agent with its sub agents, joined by connector lines. */
export function AgentHierarchy({ agents, filter = '' }: { agents: AgentSpec[]; filter?: string }) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const needle = filter.trim().toLowerCase();
  const supers = agents.filter((a) => a.role === 'super').filter((s) => {
    if (!needle) return true;
    const names = [s.name, ...s.subAgents.map((id) => byId.get(id)?.name ?? '')].join(' ').toLowerCase();
    return names.includes(needle);
  });

  return (
    <div data-testid="hierarchy" className="space-y-5">
      {supers.length === 0 && <p className="text-sm text-ink-400">No super agents yet. Create one to delegate work to sub agents.</p>}
      {supers.map((s, i) => {
        const subs = s.subAgents.map((id) => byId.get(id)).filter((x): x is AgentSpec => !!x);
        return (
          <motion.div key={s.id} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.05, duration: 0.25 }} data-testid={`hierarchy-${s.id}`}>
            <Link to={`/agents/${s.id}`} className="focus-ring inline-flex items-center gap-2.5 rounded-xl border border-brand-500/35 bg-brand-500/10 px-3 py-2 text-sm hover:bg-brand-500/20">
              <Crown className="size-4 text-brand-300" /><span className="font-medium">{s.name}</span><Badge tone="brand">{subs.length} sub</Badge>
            </Link>
            <ul className="relative ml-5 mt-1">
              {subs.length === 0 && <li className="relative pl-7 pt-2 text-xs text-ink-400"><Connector last />No sub agents linked yet.</li>}
              {subs.map((a, j) => (
                <li key={a.id} className="relative pl-7 pt-2">
                  <Connector last={j === subs.length - 1} />
                  <Link to={`/agents/${a.id}`} className="focus-ring inline-flex items-center gap-2 rounded-lg border border-ink-700 bg-ink-850 px-2.5 py-1.5 text-sm text-ink-200 hover:border-ink-600 hover:text-white">
                    <Bot className={cx('size-3.5', a.role === 'sub' ? 'text-cyan-300' : 'text-ink-400')} />{a.name}
                    <span className="hidden font-mono text-[11px] text-ink-400 sm:inline">{a.model}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </motion.div>
        );
      })}
    </div>
  );
}

function Connector({ last }: { last?: boolean }) {
  return (
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-6">
      <span className={cx('absolute left-0 top-0 border-l border-ink-600', last ? 'h-[1.35rem]' : 'h-full')} />
      <span className="absolute left-0 top-[1.35rem] w-5 border-t border-ink-600" />
    </span>
  );
}
