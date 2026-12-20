import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowRight, Bot, Boxes, BookOpen, MessageSquare, PlugZap, ShieldCheck, Workflow, Sparkles, Cpu } from 'lucide-react';
import { useApp } from '../store';
import { TOOLS } from '../lib/tools';
import { TUTORIALS } from '../content/tutorials';
import { PROVIDERS } from '../lib/providers';
import { Card, Stagger, itemVariants, Badge } from '../components/ui';

const FEATURES = [
  { to: '/chat', icon: MessageSquare, title: 'Create agents by chatting', body: 'Type "/create agent that triages support email" and get a working agent spec in JSON.' },
  { to: '/flows', icon: Workflow, title: 'Visual workflow manager', body: 'Connect triggers, super agents, sub agents, tools, guardrails and approvals on a canvas.' },
  { to: '/agents', icon: Bot, title: 'Super and sub agents', body: 'Supervisors hand work to specialists with a JSON contract, then combine the answers.' },
  { to: '/tools', icon: Boxes, title: `${TOOLS.length} ready tools`, body: 'Text, data, DevOps, security, finance, geo and more, each with a schema and a playground.' },
  { to: '/guardrails', icon: ShieldCheck, title: 'Guardrails built in', body: 'PII redaction, prompt-injection shield, secret leak checks, cost limits and human approval.' },
  { to: '/mcp', icon: PlugZap, title: 'MCP both ways', body: 'Connect external MCP servers, and expose AgentLoom tools to other apps through its own MCP server.' },
  { to: '/models', icon: Cpu, title: 'Any model', body: `${PROVIDERS.length - 1} providers including OpenAI, Claude and Gemini, using your own keys. An offline mock model for demos.` },
  { to: '/learn', icon: BookOpen, title: 'Learn as you build', body: `${TUTORIALS.length} tutorials on context engineering, guardrails, MCP, evals and shipping agents.` },
];

function Orbit() {
  const nodes = [0, 1, 2, 3, 4, 5];
  return (
    <div className="relative size-72 md:size-80 mx-auto" aria-hidden>
      <div className="absolute inset-0 rounded-full bg-brand-500/20 blur-3xl" />
      <motion.div className="absolute inset-6 rounded-full border border-brand-500/30" animate={{ rotate: 360 }} transition={{ duration: 40, repeat: Infinity, ease: 'linear' }}>
        {nodes.map((i) => <span key={i} className="absolute size-3 rounded-full bg-cyan-glow shadow-[0_0_16px_var(--color-cyan-glow)]" style={{ left: `${50 + 50 * Math.cos((i / 6) * 2 * Math.PI)}%`, top: `${50 + 50 * Math.sin((i / 6) * 2 * Math.PI)}%`, transform: 'translate(-50%,-50%)' }} />)}
      </motion.div>
      <motion.div className="absolute inset-20 rounded-full border border-cyan-glow/30" animate={{ rotate: -360 }} transition={{ duration: 25, repeat: Infinity, ease: 'linear' }}>
        {[0, 1, 2].map((i) => <span key={i} className="absolute size-2.5 rounded-full bg-brand-400" style={{ left: `${50 + 50 * Math.cos((i / 3) * 2 * Math.PI)}%`, top: `${50 + 50 * Math.sin((i / 3) * 2 * Math.PI)}%`, transform: 'translate(-50%,-50%)' }} />)}
      </motion.div>
      <motion.div className="absolute inset-[38%] rounded-2xl glass flex items-center justify-center" animate={{ scale: [1, 1.06, 1] }} transition={{ duration: 3, repeat: Infinity }}>
        <Sparkles className="size-7 text-brand-300" />
      </motion.div>
    </div>
  );
}

export default function Home() {
  const { agents, flows, projects, runs, policies } = useApp();
  const stats = [
    { label: 'Agents', value: agents.length, sub: `${agents.filter((a) => a.role === 'super').length} super` },
    { label: 'Flows', value: flows.length, sub: `${runs.length} runs` },
    { label: 'Tools', value: TOOLS.length, sub: `${TOOLS.filter((t) => t.mode === 'local').length} run locally` },
    { label: 'Guardrails on', value: policies.filter((p) => p.enabled).length, sub: `of ${policies.length}` },
  ];
  return (
    <div data-testid="page-home">
      <section className="relative overflow-hidden rounded-3xl border border-ink-800 grid-bg">
        <div className="absolute inset-0 bg-gradient-to-br from-brand-600/20 via-transparent to-cyan-glow/10" />
        <div className="relative grid md:grid-cols-[1.2fr_1fr] gap-8 items-center p-8 md:p-12">
          <div>
            <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}><Badge tone="brand">Phase 1 preview</Badge></motion.div>
            <motion.h1 initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.05 }} className="mt-4 text-4xl md:text-5xl font-semibold tracking-tight leading-[1.05]">
              Weave <span className="text-gradient">agents, tools and guardrails</span> into workflows that ship.
            </motion.h1>
            <motion.p initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }} className="mt-4 text-ink-300 max-w-xl">
              AgentLoom is a studio for building super agents and sub agents, wiring them into flows, and running them safely with any LLM.
            </motion.p>
            <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }} className="mt-7 flex flex-wrap gap-3">
              <Link to="/projects/proj-incident-copilot" data-testid="cta-demo" className="focus-ring inline-flex items-center gap-2 h-11 px-5 rounded-xl bg-brand-500 hover:bg-brand-400 text-white text-sm font-medium shadow-[0_8px_30px_-8px_var(--color-brand-500)]">See the Incident Copilot demo <ArrowRight className="size-4" /></Link>
              <Link to="/chat" data-testid="cta-chat" className="focus-ring inline-flex items-center gap-2 h-11 px-5 rounded-xl border border-ink-700 bg-ink-900/70 hover:bg-ink-800 text-sm">Create an agent from chat</Link>
            </motion.div>
          </div>
          <Orbit />
        </div>
      </section>

      <Stagger className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-6">
        {stats.map((s) => (
          <motion.div key={s.label} variants={itemVariants}>
            <Card className="p-5" data-testid={`stat-${s.label.split(' ')[0].toLowerCase()}`}>
              <div className="text-xs text-ink-400">{s.label}</div>
              <div className="text-3xl font-semibold mt-1 tabular-nums">{s.value}</div>
              <div className="text-xs text-ink-400 mt-1">{s.sub}</div>
            </Card>
          </motion.div>
        ))}
      </Stagger>

      <h2 className="mt-12 mb-4 text-lg font-semibold">Everything in one studio</h2>
      <Stagger className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {FEATURES.map(({ to, icon: Icon, title, body }) => (
          <motion.div key={to} variants={itemVariants} whileHover={{ y: -3 }}>
            <Link to={to} className="focus-ring block h-full rounded-2xl border border-ink-700/70 bg-ink-900/80 p-5 hover:border-brand-500/40 transition-colors" data-testid={`feature-${to.slice(1)}`}>
              <div className="size-9 rounded-xl bg-brand-500/15 border border-brand-500/25 flex items-center justify-center"><Icon className="size-4 text-brand-300" /></div>
              <div className="mt-4 font-medium">{title}</div>
              <p className="mt-1 text-sm text-ink-400 leading-relaxed">{body}</p>
            </Link>
          </motion.div>
        ))}
      </Stagger>

      <div className="grid lg:grid-cols-2 gap-3 mt-12">
        <Card className="p-6">
          <div className="flex items-center justify-between"><h2 className="font-semibold">Projects</h2><Link to="/projects" className="text-sm text-brand-300">All projects</Link></div>
          <ul className="mt-4 divide-y divide-ink-800">{projects.slice(0, 4).map((p) => (
            <li key={p.id}><Link to={`/projects/${p.id}`} className="block py-3 hover:text-white"><div className="text-sm font-medium">{p.name}</div><div className="text-xs text-ink-400 line-clamp-1">{p.problem}</div></Link></li>
          ))}</ul>
        </Card>
        <Card className="p-6">
          <div className="flex items-center justify-between"><h2 className="font-semibold">Recent runs</h2><Link to="/flows" className="text-sm text-brand-300">Flows</Link></div>
          {runs.length === 0 ? <p className="text-sm text-ink-400 mt-4">No runs yet. Open a flow and press Run to see each step live.</p> : (
            <ul className="mt-4 divide-y divide-ink-800">{runs.slice(0, 5).map((r) => (
              <li key={r.id} className="py-3 flex items-center justify-between text-sm"><span>{flows.find((f) => f.id === r.flowId)?.name ?? r.flowId}</span><Badge tone={r.status === 'ok' ? 'green' : r.status === 'blocked' ? 'amber' : 'red'}>{r.status} · {r.steps.length} steps</Badge></li>
            ))}</ul>
          )}
        </Card>
      </div>
    </div>
  );
}
