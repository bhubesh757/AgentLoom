import { useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { Check, Copy } from 'lucide-react';
import { cx } from './ui';

export function CatCopy({ text, label = 'Copy', testId }: { text: string; label?: string; testId?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" data-testid={testId} aria-label={label}
      onClick={async () => { try { await navigator.clipboard.writeText(text); } catch { /* clipboard may be blocked */ } setDone(true); setTimeout(() => setDone(false), 1400); }}
      className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-ink-700 bg-ink-850 px-2.5 h-8 text-xs text-ink-300 hover:text-ink-100 hover:border-ink-600 transition-colors">
      {done ? <Check className="size-3.5 text-emerald-300" /> : <Copy className="size-3.5" />}{done ? 'Copied' : label}
    </button>
  );
}

export function CatToggle({ checked, onChange, label, testId }: { checked: boolean; onChange: (v: boolean) => void; label: string; testId?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} data-testid={testId} onClick={() => onChange(!checked)}
      className={cx('focus-ring relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors', checked ? 'bg-brand-500 border-brand-400' : 'bg-ink-800 border-ink-700')}>
      <motion.span layout transition={{ type: 'spring', stiffness: 500, damping: 32 }} className={cx('block size-4 rounded-full bg-white shadow', checked ? 'ml-6' : 'ml-1')} />
    </button>
  );
}

export function CatChip({ active, onClick, children, testId, group = 'default' }: { active: boolean; onClick: () => void; children: ReactNode; testId?: string; group?: string }) {
  return (
    <button type="button" onClick={onClick} data-testid={testId} aria-pressed={active}
      className={cx('focus-ring relative inline-flex items-center gap-1.5 rounded-full border px-3 h-8 text-xs transition-colors', active ? 'border-brand-500/50 text-white' : 'border-ink-700 text-ink-300 hover:text-ink-100 hover:border-ink-600')}>
      {active && <motion.span layoutId={`cat-chip-${group}`} className="absolute inset-0 rounded-full bg-brand-500/20" transition={{ type: 'spring', stiffness: 420, damping: 34 }} />}
      <span className="relative inline-flex items-center gap-1.5">{children}</span>
    </button>
  );
}

export function CatSectionTitle({ title, sub, right }: { title: string; sub?: string; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
      <div><h2 className="text-lg font-semibold tracking-tight">{title}</h2>{sub && <p className="text-sm text-ink-400 mt-0.5">{sub}</p>}</div>
      {right}
    </div>
  );
}

/** Primary-looking link (avoids nesting a button inside an anchor). */
export const catLinkBtn = (primary = false) => cx('focus-ring inline-flex items-center justify-center gap-2 rounded-xl h-10 px-4 text-sm font-medium transition-colors whitespace-nowrap',
  primary ? 'bg-brand-500 text-white hover:bg-brand-400 shadow-[0_8px_24px_-8px_var(--color-brand-500)]' : 'border border-ink-700 bg-ink-850 hover:border-ink-600 hover:bg-ink-800 text-ink-100');
