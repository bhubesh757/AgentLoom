import { motion } from 'framer-motion';
import type { Flow, FlowNodeType } from '../types';

const COLS: { title: string; types: FlowNodeType[]; color: string }[] = [
  { title: 'Trigger', types: ['trigger'], color: '#3ee0d0' },
  { title: 'Agents', types: ['superAgent', 'agent', 'llm'], color: '#9a84ff' },
  { title: 'Tools & checks', types: ['tool', 'mcp', 'guardrail', 'humanApproval', 'condition', 'transform'], color: '#fbbf24' },
  { title: 'Output', types: ['output'], color: '#34d399' },
];

/** Animated trigger -> agents -> tools -> output overview built from a flow's nodes. */
export function CatArchDiagram({ flow }: { flow: Flow }) {
  const W = 760; const colW = 160; const gap = (W - colW * 4) / 3; const rowH = 34; const top = 36; const maxRows = 5;
  const cols = COLS.map((c) => {
    const nodes = flow.nodes.filter((n) => c.types.includes(n.type));
    const shown = nodes.slice(0, maxRows); const more = nodes.length - shown.length;
    return { ...c, labels: [...shown.map((n) => n.data.label), ...(more > 0 ? [`+${more} more`] : [])] };
  });
  const rows = Math.max(1, ...cols.map((c) => c.labels.length));
  const H = top + rows * (rowH + 8) + 20;
  const x = (i: number) => i * (colW + gap);
  const midY = (n: number) => top + (Math.max(1, n) * (rowH + 8) - 8) / 2;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label={`Architecture of ${flow.name}: trigger, agents, tools and output`} data-testid="arch-diagram">
      <defs>
        <linearGradient id="cat-arch-line" x1="0" x2="1"><stop offset="0" stopColor="#7c5cff" stopOpacity=".2" /><stop offset="1" stopColor="#3ee0d0" stopOpacity=".7" /></linearGradient>
      </defs>
      {cols.slice(0, -1).map((c, i) => {
        const x1 = x(i) + colW; const x2 = x(i + 1); const y1 = midY(c.labels.length); const y2 = midY(cols[i + 1].labels.length);
        const d = `M${x1},${y1} C${x1 + gap / 2},${y1} ${x2 - gap / 2},${y2} ${x2},${y2}`;
        return (
          <g key={i}>
            <path d={d} fill="none" stroke="url(#cat-arch-line)" strokeWidth="2" />
            <motion.path d={d} fill="none" stroke="#b9a8ff" strokeWidth="2" strokeDasharray="4 10" initial={{ strokeDashoffset: 0 }} animate={{ strokeDashoffset: -56 }} transition={{ repeat: Infinity, duration: 1.6, ease: 'linear' }} />
            <circle r="3.5" fill="#3ee0d0">
              <animateMotion dur="2.4s" repeatCount="indefinite" begin={`${i * 0.5}s`} path={d} />
            </circle>
          </g>
        );
      })}
      {cols.map((c, i) => (
        <g key={c.title} transform={`translate(${x(i)},0)`}>
          <text x={colW / 2} y={18} textAnchor="middle" fontSize="11" letterSpacing="1.5" fill="#7d869c">{c.title.toUpperCase()}</text>
          {c.labels.length === 0 && <text x={colW / 2} y={top + 20} textAnchor="middle" fontSize="11" fill="#7d869c">none</text>}
          {c.labels.map((l, j) => (
            <motion.g key={j} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.12 + j * 0.05 }}>
              <rect x={0} y={top + j * (rowH + 8)} width={colW} height={rowH} rx={10} fill="#11141c" stroke={c.color} strokeOpacity=".45" />
              <circle cx={14} cy={top + j * (rowH + 8) + rowH / 2} r={3.5} fill={c.color} />
              <text x={26} y={top + j * (rowH + 8) + rowH / 2 + 4} fontSize="12" fill="#e6e9f2">{l.length > 19 ? `${l.slice(0, 18)}…` : l}</text>
            </motion.g>
          ))}
        </g>
      ))}
    </svg>
  );
}
