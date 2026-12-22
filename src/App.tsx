import { lazy, Suspense, useEffect, useState } from 'react';
import { HashRouter, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { Bot, Boxes, BookOpen, Cpu, FolderKanban, LayoutDashboard, MessageSquare, PlugZap, ShieldCheck, Workflow, Menu, X } from 'lucide-react';
import { cx, subscribeToasts } from './components/ui';
import { AuthGate, ModeBadge, UserMenu } from './components/Backend';
import { config } from './lib/api/config';

const Home = lazy(() => import('./pages/Home'));
const Agents = lazy(() => import('./pages/Agents'));
const AgentEditor = lazy(() => import('./pages/AgentEditor'));
const Chat = lazy(() => import('./pages/Chat'));
const Flows = lazy(() => import('./pages/Flows'));
const FlowEditor = lazy(() => import('./pages/FlowEditor'));
const Tools = lazy(() => import('./pages/Tools'));
const Mcp = lazy(() => import('./pages/Mcp'));
const Guardrails = lazy(() => import('./pages/Guardrails'));
const Models = lazy(() => import('./pages/Models'));
const Learn = lazy(() => import('./pages/Learn'));
const Projects = lazy(() => import('./pages/Projects'));

export const NAV = [
  { to: '/', label: 'Overview', icon: LayoutDashboard },
  { to: '/chat', label: 'Chat', icon: MessageSquare },
  { to: '/agents', label: 'Agents', icon: Bot },
  { to: '/flows', label: 'Flows', icon: Workflow },
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  { to: '/tools', label: 'Tools', icon: Boxes },
  { to: '/mcp', label: 'MCP', icon: PlugZap },
  { to: '/guardrails', label: 'Guardrails', icon: ShieldCheck },
  { to: '/models', label: 'Models & keys', icon: Cpu },
  { to: '/learn', label: 'Learn', icon: BookOpen },
];

function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <img src="./favicon.svg" alt="" className="size-8" />
      <div className="leading-tight"><div className="font-semibold tracking-tight">AgentLoom</div><div className="text-[10px] uppercase tracking-[0.2em] text-ink-400">Orchestration studio</div></div>
    </div>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav aria-label="Main" className="flex flex-col gap-1 p-3">
      {NAV.map(({ to, label, icon: Icon }) => (
        <NavLink key={to} to={to} end={to === '/'} onClick={onNavigate} data-testid={`nav-${label.split(' ')[0].toLowerCase()}`}
          className={({ isActive }) => cx('focus-ring group relative flex items-center gap-3 rounded-xl px-3 py-2 text-sm transition-colors', isActive ? 'text-white' : 'text-ink-400 hover:text-ink-100 hover:bg-ink-850')}>
          {({ isActive }) => (<>
            {isActive && <motion.span layoutId="nav-pill" className="absolute inset-0 rounded-xl bg-gradient-to-r from-brand-500/25 to-brand-500/5 border border-brand-500/30" transition={{ type: 'spring', stiffness: 400, damping: 34 }} />}
            <Icon className="relative size-4" /><span className="relative">{label}</span>
          </>)}
        </NavLink>
      ))}
    </nav>
  );
}

function Toasts() {
  const [list, setList] = useState<{ id: number; text: string; tone: 'ok' | 'err' }[]>([]);
  useEffect(() => subscribeToasts(setList), []);
  return (
    <div className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2" aria-live="polite">
      <AnimatePresence>{list.map((t) => (
        <motion.div key={t.id} role="status" initial={{ opacity: 0, y: 12, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 6 }}
          className={cx('glass rounded-xl px-4 py-2.5 text-sm shadow-xl', t.tone === 'err' ? 'border-red-500/40 text-red-200' : 'text-ink-100')}>{t.text}</motion.div>
      ))}</AnimatePresence>
    </div>
  );
}

function Shell() {
  const loc = useLocation(); const [open, setOpen] = useState(false);
  const full = loc.pathname.startsWith('/flows/');
  return (
    <div className="flex h-full">
      <aside className="hidden lg:flex w-60 shrink-0 flex-col border-r border-ink-800 bg-ink-900/60">
        <div className="px-5 pt-5 pb-3"><Logo /></div>
        <Sidebar />
        <div className="mt-auto space-y-2 p-4 text-[11px] text-ink-400 leading-relaxed">
          <ModeBadge />
          {config().mode === 'connected'
            ? <UserMenu />
            : <div>Phase 1 preview · runs in your browser.<br />Keys stay on this device.</div>}
        </div>
      </aside>
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="lg:hidden flex items-center justify-between px-4 h-14 border-b border-ink-800">
          <Logo />
          <ModeBadge className="ml-auto mr-2" />
          <button aria-label={open ? 'Close menu' : 'Open menu'} className="focus-ring rounded-lg p-2" onClick={() => setOpen(!open)}>{open ? <X className="size-5" /> : <Menu className="size-5" />}</button>
        </header>
        {open && <div className="lg:hidden border-b border-ink-800 bg-ink-900"><Sidebar onNavigate={() => setOpen(false)} /></div>}
        <main className={cx('flex-1 min-h-0', full ? 'overflow-hidden' : 'overflow-y-auto')}>
          <Suspense fallback={<div className="p-10 text-ink-400 text-sm">Loading…</div>}>
            <AnimatePresence mode="wait">
              <motion.div key={loc.pathname} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} className={full ? 'h-full' : 'mx-auto max-w-7xl px-4 md:px-8 py-6 md:py-10'}>
                <Routes location={loc}>
                  <Route path="/" element={<Home />} />
                  <Route path="/chat" element={<Chat />} />
                  <Route path="/agents" element={<Agents />} />
                  <Route path="/agents/:id" element={<AgentEditor />} />
                  <Route path="/flows" element={<Flows />} />
                  <Route path="/flows/:id" element={<FlowEditor />} />
                  <Route path="/projects" element={<Projects />} />
                  <Route path="/projects/:id" element={<Projects />} />
                  <Route path="/tools" element={<Tools />} />
                  <Route path="/mcp" element={<Mcp />} />
                  <Route path="/guardrails" element={<Guardrails />} />
                  <Route path="/models" element={<Models />} />
                  <Route path="/learn" element={<Learn />} />
                  <Route path="/learn/:id" element={<Learn />} />
                  <Route path="*" element={<div className="text-center py-24"><div className="text-5xl font-semibold text-gradient">404</div><p className="text-ink-400 mt-2">This page doesn't exist.</p><NavLink className="text-brand-300 underline mt-4 inline-block" to="/">Back to overview</NavLink></div>} />
                </Routes>
              </motion.div>
            </AnimatePresence>
          </Suspense>
        </main>
      </div>
    </div>
  );
}

/** Toasts sit outside the gate so they also show on the sign-in screen. */
export default function App() { return <HashRouter><AuthGate><Shell /></AuthGate><Toasts /></HashRouter>; }
