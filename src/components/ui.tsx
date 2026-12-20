import { motion } from 'framer-motion';
import type { ButtonHTMLAttributes, ReactNode, InputHTMLAttributes, TextareaHTMLAttributes, SelectHTMLAttributes } from 'react';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'outline' | 'danger'; size?: 'sm' | 'md'; icon?: ReactNode };
export function Button({ variant = 'outline', size = 'md', icon, className, children, ...rest }: BtnProps) {
  return (
    <button {...rest} className={cx('focus-ring inline-flex items-center justify-center gap-2 rounded-xl font-medium transition-all active:scale-[.98] disabled:opacity-40 disabled:pointer-events-none whitespace-nowrap',
      size === 'sm' ? 'h-8 px-3 text-xs' : 'h-10 px-4 text-sm',
      variant === 'primary' && 'bg-brand-500 text-white shadow-[0_0_0_1px_rgba(255,255,255,.08)_inset,0_8px_24px_-8px_var(--color-brand-500)] hover:bg-brand-400',
      variant === 'outline' && 'border border-ink-700 bg-ink-850 hover:border-ink-600 hover:bg-ink-800 text-ink-100',
      variant === 'ghost' && 'hover:bg-ink-800 text-ink-300 hover:text-ink-100',
      variant === 'danger' && 'border border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20', className)}>
      {icon}{children}
    </button>
  );
}

export function Card({ className, children, ...rest }: { className?: string; children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return <div {...rest} className={cx('rounded-2xl border border-ink-700/70 bg-ink-900/80', className)}>{children}</div>;
}

const tones = { neutral: 'bg-ink-800 text-ink-300 border-ink-700', brand: 'bg-brand-500/15 text-brand-300 border-brand-500/30', green: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25', amber: 'bg-amber-500/10 text-amber-300 border-amber-500/25', red: 'bg-red-500/10 text-red-300 border-red-500/25', cyan: 'bg-cyan-500/10 text-cyan-300 border-cyan-500/25' };
export function Badge({ tone = 'neutral', children, className }: { tone?: keyof typeof tones; children: ReactNode; className?: string }) {
  return <span className={cx('inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium', tones[tone], className)}>{children}</span>;
}
export const riskTone = (r: string) => (r === 'high' ? 'red' : r === 'medium' ? 'amber' : 'green') as keyof typeof tones;

export function PageHeader({ title, subtitle, actions, eyebrow }: { title: string; subtitle?: ReactNode; actions?: ReactNode; eyebrow?: string }) {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease: [0.2, 0.8, 0.2, 1] }} className="flex flex-wrap items-end justify-between gap-4 mb-6">
      <div>
        {eyebrow && <div className="text-xs uppercase tracking-[0.18em] text-brand-300 mb-2">{eyebrow}</div>}
        <h1 className="text-2xl md:text-3xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="text-ink-400 mt-1.5 max-w-2xl text-sm">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </motion.div>
  );
}

const field = 'focus-ring w-full rounded-xl border border-ink-700 bg-ink-850 px-3 text-sm text-ink-100 placeholder:text-ink-400 focus:border-brand-500/60 transition-colors';
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(field, 'h-10', p.className)} />;
export const Textarea = (p: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cx(field, 'py-2.5 leading-relaxed', p.className)} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={cx(field, 'h-10', p.className)} />;
export function Label({ children, hint, htmlFor }: { children: ReactNode; hint?: string; htmlFor?: string }) {
  return <label htmlFor={htmlFor} className="block text-xs font-medium text-ink-300 mb-1.5">{children}{hint && <span className="text-ink-400 font-normal"> · {hint}</span>}</label>;
}

export function Empty({ icon, title, body, action }: { icon?: ReactNode; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-16 px-6 rounded-2xl border border-dashed border-ink-700">
      {icon && <div className="text-brand-300 mb-3">{icon}</div>}
      <div className="font-medium">{title}</div>
      {body && <p className="text-sm text-ink-400 mt-1 max-w-sm">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Stagger({ children, className }: { children: ReactNode; className?: string }) {
  return <motion.div className={className} initial="hidden" animate="show" variants={{ hidden: {}, show: { transition: { staggerChildren: 0.035 } } }}>{children}</motion.div>;
}
export const itemVariants = { hidden: { opacity: 0, y: 10 }, show: { opacity: 1, y: 0, transition: { duration: 0.3 } } };

export function JsonView({ value, className }: { value: unknown; className?: string }) {
  return <pre className={cx('font-mono text-[12px] leading-5 text-ink-300 bg-ink-950/70 border border-ink-700 rounded-xl p-3 overflow-auto', className)}>{typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}

export function Modal({ open, onClose, title, children, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean }) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <motion.div initial={{ opacity: 0, scale: 0.97, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} className={cx('relative glass rounded-2xl p-6 w-full max-h-[88vh] overflow-auto', wide ? 'max-w-3xl' : 'max-w-lg')}>
        <div className="flex items-center justify-between mb-4"><h2 className="font-semibold">{title}</h2><button aria-label="Close" onClick={onClose} className="focus-ring text-ink-400 hover:text-ink-100 rounded-lg px-2">✕</button></div>
        {children}
      </motion.div>
    </div>
  );
}

/** Tiny toast bus */
type Toast = { id: number; text: string; tone: 'ok' | 'err' };
let listeners: ((t: Toast[]) => void)[] = []; let toasts: Toast[] = [];
export function toast(text: string, tone: Toast['tone'] = 'ok') {
  const t = { id: Date.now() + Math.random(), text, tone }; toasts = [...toasts, t]; listeners.forEach((l) => l(toasts));
  setTimeout(() => { toasts = toasts.filter((x) => x.id !== t.id); listeners.forEach((l) => l(toasts)); }, 3200);
}
export function subscribeToasts(l: (t: Toast[]) => void) { listeners.push(l); return () => { listeners = listeners.filter((x) => x !== l); }; }
