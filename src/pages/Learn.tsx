import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { motion, useScroll, useSpring } from 'framer-motion';
import { ArrowLeft, ArrowRight, BookOpen, Clock, Search } from 'lucide-react';
import type { Tutorial } from '../types';
import { TUTORIALS } from '../content/tutorials';
import { Markdown } from '../components/Markdown';
import { Badge, Empty, Input, PageHeader, Stagger, itemVariants } from '../components/ui';
import { CatChip, catLinkBtn } from '../components/CatBits';

const LEVEL_TONE = { beginner: 'green', intermediate: 'amber', advanced: 'red' } as const;
const LEVELS = ['all', 'beginner', 'intermediate', 'advanced'] as const;
const slug = (s: string) => s.toLowerCase().replace(/[`*]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function Library() {
  const [q, setQ] = useState(''); const [level, setLevel] = useState<(typeof LEVELS)[number]>('all');
  const list = useMemo(() => { const s = q.trim().toLowerCase(); return TUTORIALS.filter((t) => (level === 'all' || t.level === level) && (!s || t.title.toLowerCase().includes(s) || t.summary.toLowerCase().includes(s) || t.tags.some((x) => x.toLowerCase().includes(s)))); }, [q, level]);
  return (
    <div data-testid="page-learn">
      <PageHeader eyebrow="Learn" title="Guides for building agents" subtitle="Short, practical tutorials on context engineering, tools, guardrails, MCP and shipping agents to production." />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center mb-6">
        <div className="relative flex-1"><Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-ink-400" aria-hidden />
          <Input data-testid="learn-search" aria-label="Search tutorials" placeholder="Search tutorials" className="pl-9" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Level">
          {LEVELS.map((l) => <CatChip group="level" key={l} active={level === l} onClick={() => setLevel(l)} testId={`level-${l}`}>{l === 'all' ? 'All levels' : l}</CatChip>)}
        </div>
      </div>
      {list.length === 0 ? <Empty icon={<BookOpen className="size-6" />} title="No tutorials match" body="Try another word or level." /> : (
        <Stagger key={`${level}-${q}`} className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {list.map((t) => (
            <motion.div key={t.id} variants={itemVariants} whileHover={{ y: -3 }}>
              <Link to={`/learn/${t.id}`} data-testid={`tutorial-${t.id}`} className="focus-ring group block h-full rounded-2xl border border-ink-700/70 bg-ink-900/80 p-5 hover:border-brand-500/40 transition-colors">
                <div className="flex items-center gap-2 text-xs text-ink-400"><Badge tone={LEVEL_TONE[t.level]}>{t.level}</Badge><span className="inline-flex items-center gap-1"><Clock className="size-3" />{t.minutes} min</span></div>
                <h2 className="mt-3 font-semibold tracking-tight group-hover:text-white">{t.title}</h2>
                <p className="mt-1.5 text-sm text-ink-400 line-clamp-3">{t.summary}</p>
                <div className="mt-4 flex flex-wrap gap-1.5">{t.tags.map((x) => <span key={x} className="text-[11px] text-ink-400">#{x}</span>)}</div>
              </Link>
            </motion.div>
          ))}
        </Stagger>
      )}
    </div>
  );
}

function Detail({ t }: { t: Tutorial }) {
  const idx = TUTORIALS.findIndex((x) => x.id === t.id); const prev = TUTORIALS[idx - 1]; const next = TUTORIALS[idx + 1];
  const toc = useMemo(() => t.body.split('\n').filter((l) => /^##\s/.test(l)).map((l) => l.replace(/^##\s+/, '')), [t]);
  const ref = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { mainRef.current = ref.current?.closest('main') ?? null; mainRef.current?.scrollTo({ top: 0 }); }, [t.id]);
  // add ids to rendered h2s so the TOC can jump to them
  useEffect(() => { ref.current?.querySelectorAll('.md h2').forEach((h) => { h.id = slug(h.textContent ?? ''); (h as HTMLElement).style.scrollMarginTop = '24px'; }); }, [t.id]);
  const { scrollYProgress } = useScroll({ container: mainRef as React.RefObject<HTMLElement> });
  const width = useSpring(scrollYProgress, { stiffness: 200, damping: 30 });
  return (
    <div data-testid="page-learn" ref={ref}>
      <motion.div aria-hidden className="fixed left-0 right-0 top-0 z-40 h-0.5 origin-left bg-gradient-to-r from-brand-500 to-cyan-glow" style={{ scaleX: width }} data-testid="reading-progress" />
      <Link to="/learn" data-testid="learn-back" className="focus-ring inline-flex items-center gap-1.5 rounded-lg text-sm text-ink-400 hover:text-ink-100"><ArrowLeft className="size-4" />All tutorials</Link>
      <div className="mt-6 grid gap-10 lg:grid-cols-[1fr_220px]">
        <article data-testid="tutorial-detail" className="min-w-0 max-w-3xl">
          <div className="flex items-center gap-2 text-xs text-ink-400"><Badge tone={LEVEL_TONE[t.level]}>{t.level}</Badge><span className="inline-flex items-center gap-1"><Clock className="size-3" />{t.minutes} min read</span></div>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight">{t.title}</h1>
          <p className="mt-2 text-ink-400">{t.summary}</p>
          <div className="mt-8"><Markdown source={t.body} /></div>
          <nav aria-label="Tutorial navigation" className="mt-12 grid gap-3 sm:grid-cols-2 border-t border-ink-800 pt-6">
            {prev ? <Link to={`/learn/${prev.id}`} data-testid="learn-prev" className="focus-ring rounded-xl border border-ink-700 p-4 hover:border-brand-500/40"><div className="text-xs text-ink-400 flex items-center gap-1"><ArrowLeft className="size-3" />Previous</div><div className="mt-1 text-sm font-medium">{prev.title}</div></Link> : <span />}
            {next && <Link to={`/learn/${next.id}`} data-testid="learn-next" className="focus-ring rounded-xl border border-ink-700 p-4 text-right hover:border-brand-500/40"><div className="text-xs text-ink-400 flex items-center justify-end gap-1">Next<ArrowRight className="size-3" /></div><div className="mt-1 text-sm font-medium">{next.title}</div></Link>}
          </nav>
        </article>
        {toc.length > 0 && (
          <aside className="hidden lg:block">
            <div className="sticky top-6" data-testid="learn-toc">
              <div className="text-xs uppercase tracking-[0.18em] text-ink-400 mb-3">On this page</div>
              <ul className="space-y-2 border-l border-ink-800">
                {toc.map((h) => <li key={h}><button type="button" onClick={() => document.getElementById(slug(h))?.scrollIntoView({ behavior: 'smooth' })} className="focus-ring -ml-px border-l border-transparent pl-3 text-left text-sm text-ink-400 hover:text-ink-100 hover:border-brand-400">{h.replace(/[`*]/g, '')}</button></li>)}
              </ul>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

export default function Learn() {
  const { id } = useParams();
  if (!id) return <Library />;
  const t = TUTORIALS.find((x) => x.id === id);
  if (!t) return <div data-testid="page-learn"><Empty icon={<BookOpen className="size-6" />} title="Tutorial not found" action={<Link to="/learn" className={catLinkBtn()}>Back to tutorials</Link>} /></div>;
  return <Detail key={t.id} t={t} />;
}
