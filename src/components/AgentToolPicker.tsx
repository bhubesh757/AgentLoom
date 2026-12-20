import { useMemo, useState } from 'react';
import { Check, Search } from 'lucide-react';
import { TOOLS, TOOL_CATEGORIES } from '../lib/tools';
import { Badge, Input, cx, riskTone } from './ui';

/** Searchable tool multi-select, grouped by category, with risk badges. */
export function AgentToolPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const [q, setQ] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const selected = useMemo(() => new Set(value), [value]);
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return TOOL_CATEGORIES.map((c) => ({
      ...c,
      tools: TOOLS.filter((t) => t.category === c.id && (!onlySelected || selected.has(t.id)) && (!needle || `${t.id} ${t.name} ${t.description}`.toLowerCase().includes(needle))),
    })).filter((g) => g.tools.length);
  }, [q, onlySelected, selected]);
  const toggle = (id: string) => onChange(selected.has(id) ? value.filter((x) => x !== id) : [...value, id]);

  return (
    <div data-testid="tool-picker" className="rounded-xl border border-ink-700 bg-ink-950/40">
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-700 p-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-ink-400" />
          <Input aria-label="Search tools" data-testid="tool-picker-search" placeholder={`Search ${TOOLS.length} tools`} value={q} onChange={(e) => setQ(e.target.value)} className="h-9 pl-9" />
        </div>
        <label className="flex cursor-pointer items-center gap-2 px-1 text-xs text-ink-300">
          <input type="checkbox" className="accent-brand-500" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} />Selected ({value.length})
        </label>
      </div>
      <div className="max-h-72 overflow-y-auto p-2" role="group" aria-label="Tools">
        {groups.length === 0 && <p className="p-3 text-sm text-ink-400">No tools match.</p>}
        {groups.map((g) => (
          <div key={g.id} className="mb-2">
            <div className="sticky top-0 z-10 bg-ink-900/95 px-2 py-1 text-[11px] font-medium uppercase tracking-wider text-ink-400 backdrop-blur">{g.label}</div>
            {g.tools.map((t) => {
              const on = selected.has(t.id);
              return (
                <button type="button" key={t.id} role="checkbox" aria-checked={on} data-testid={`tool-option-${t.id}`} onClick={() => toggle(t.id)}
                  className={cx('focus-ring flex w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors', on ? 'bg-brand-500/10' : 'hover:bg-ink-850')}>
                  <span className={cx('mt-0.5 grid size-4 shrink-0 place-items-center rounded border', on ? 'border-brand-400 bg-brand-500 text-white' : 'border-ink-600')}>{on && <Check className="size-3" />}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm"><span className="truncate">{t.name}</span><Badge tone={riskTone(t.risk)}>{t.risk}</Badge></span>
                    <span className="block truncate text-xs text-ink-400">{t.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
