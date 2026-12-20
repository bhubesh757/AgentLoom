import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowLeft, Bot, FolderKanban, Plus, Play, Workflow, Sparkles, Copy, Trash2, AlertTriangle } from 'lucide-react';
import type { AgentSpec, Flow, Project, Template } from '../types';
import { TEMPLATES } from '../content/templates';
import { uid, useApp } from '../store';
import { Badge, Button, Card, Empty, Input, Label, Modal, PageHeader, Stagger, Textarea, itemVariants, toast } from '../components/ui';
import { CatSectionTitle, catLinkBtn } from '../components/CatBits';
import { CatArchDiagram } from '../components/CatArchDiagram';

const now = () => new Date().toISOString();

/** Clone a template's agents and flow with fresh ids so the copy is independent of the seeded one. */
function cloneTemplate(t: Template) {
  const map = new Map<string, string>(); t.agents.forEach((a) => map.set(a.id, uid('agent')));
  const flowId = uid('flow'); const projectId = uid('proj');
  const agents: AgentSpec[] = t.agents.map((a) => ({ ...structuredClone(a), id: map.get(a.id)!, subAgents: a.subAgents.map((s) => map.get(s) ?? s), createdAt: now(), updatedAt: now() }));
  const flow: Flow = { ...structuredClone(t.flow), id: flowId, name: `${t.flow.name} (copy)`, projectId, createdAt: now(), updatedAt: now() };
  flow.nodes = flow.nodes.map((n) => (n.data.refId && map.has(n.data.refId) ? { ...n, data: { ...n.data, refId: map.get(n.data.refId) } } : n));
  const project: Project = { id: projectId, name: `${t.name} (copy)`, description: t.description, problem: t.problem, flowIds: [flowId], agentIds: agents.map((a) => a.id), createdAt: now() };
  return { agents, flow, project };
}

const STORY = [
  { t: '03:02', title: 'Alert fires', body: 'Alertmanager posts HighErrorRate for checkout-api, with 37 duplicate pages behind it.' },
  { t: '03:02', title: 'Shielded and triaged', body: 'A guardrail blocks injected text in the payload; the commander dedupes and the triage agent sets severity.' },
  { t: '03:03', title: 'Diagnosed', body: 'The diagnosis agent reads logs and runbooks: the database pool is exhausted and a pod was OOMKilled.' },
  { t: '03:03', title: 'Human in the loop', body: 'Severity is high, so the restart waits for one click from the on-call engineer.' },
  { t: '03:05', title: 'Resolved and recorded', body: 'Service restarted, ticket opened and #incidents updated with a three-line brief.' },
];

function IncidentHero() {
  return (
    <Card className="relative overflow-hidden p-6 md:p-8 mb-8 border-brand-500/25" data-testid="incident-hero">
      <div className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full bg-brand-500/20 blur-3xl" />
      <Badge tone="brand"><Sparkles className="size-3" />Flagship demo</Badge>
      <h2 className="mt-3 text-xl md:text-2xl font-semibold tracking-tight">From a 3 AM page to a fix in three minutes</h2>
      <p className="mt-2 max-w-2xl text-sm text-ink-400">On-call engineers lose the first twenty minutes of an incident to duplicate alerts, log searches and runbook hunting. Incident Copilot does that work and asks a human only for the decision that matters.</p>
      <ol className="mt-6 grid gap-3 md:grid-cols-5" data-testid="incident-story">
        {STORY.map((s, i) => (
          <motion.li key={s.title} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 + i * 0.08 }} className="relative rounded-xl border border-ink-700 bg-ink-850/70 p-4">
            <div className="flex items-center gap-2 text-xs text-ink-400"><span className="grid size-5 place-items-center rounded-full bg-brand-500/20 text-brand-300 text-[10px] font-semibold">{i + 1}</span><span className="font-mono">{s.t}</span></div>
            <div className="mt-2 text-sm font-medium">{s.title}</div>
            <p className="mt-1 text-xs text-ink-400 leading-relaxed">{s.body}</p>
          </motion.li>
        ))}
      </ol>
    </Card>
  );
}

function ProjectDetail({ p }: { p: Project }) {
  const agents = useApp((s) => s.agents).filter((a) => p.agentIds.includes(a.id));
  const flows = useApp((s) => s.flows).filter((f) => p.flowIds.includes(f.id));
  const deleteProject = useApp((s) => s.deleteProject); const nav = useNavigate();
  const main = flows[0];
  return (
    <div data-testid="page-projects">
      <Link to="/projects" className="focus-ring inline-flex items-center gap-1.5 rounded-lg text-sm text-ink-400 hover:text-ink-100 mb-4" data-testid="projects-back"><ArrowLeft className="size-4" />All projects</Link>
      <PageHeader eyebrow="Project" title={p.name} subtitle={p.description}
        actions={<>
          {main && <Link to={`/flows/${main.id}`} data-testid="run-demo" className={catLinkBtn(true)}><Play className="size-4" />Run demo</Link>}
          <Button variant="ghost" aria-label="Delete project" data-testid="project-delete" icon={<Trash2 className="size-4" />} onClick={() => { deleteProject(p.id); toast(`Deleted ${p.name}`); nav('/projects'); }}>Delete</Button>
        </>} />
      {p.id === 'proj-incident-copilot' && <IncidentHero />}
      {p.problem && (
        <div className="mb-8 flex gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-5" data-testid="problem-callout">
          <AlertTriangle className="size-5 shrink-0 text-amber-300" />
          <div><div className="text-xs uppercase tracking-[0.18em] text-amber-300 mb-1">The problem</div><p className="text-sm text-ink-100 leading-relaxed">{p.problem}</p></div>
        </div>
      )}
      {main && (
        <section className="mb-10">
          <CatSectionTitle title="Architecture" sub={`How ${main.name} moves work from trigger to output`} />
          <Card className="p-5 overflow-x-auto"><div className="min-w-[640px]"><CatArchDiagram flow={main} /></div></Card>
        </section>
      )}
      <div className="grid gap-6 lg:grid-cols-2">
        <section>
          <CatSectionTitle title="Agents" sub={`${agents.length} in this project`} />
          {agents.length === 0 ? <Empty title="No agents yet" body="Agents created for this project appear here." /> : (
            <Stagger className="grid gap-2">{agents.map((a) => (
              <motion.div key={a.id} variants={itemVariants}>
                <Link to={`/agents/${a.id}`} data-testid={`project-agent-${a.id}`} className="focus-ring flex items-center gap-3 rounded-xl border border-ink-700/70 bg-ink-900/80 p-3 hover:border-brand-500/40 transition-colors">
                  <span className="grid size-8 place-items-center rounded-lg bg-brand-500/15 text-brand-300"><Bot className="size-4" /></span>
                  <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{a.name}</div><div className="text-xs text-ink-400 truncate">{a.description}</div></div>
                  <Badge tone={a.role === 'super' ? 'brand' : 'neutral'}>{a.role}</Badge>
                </Link>
              </motion.div>
            ))}</Stagger>
          )}
        </section>
        <section>
          <CatSectionTitle title="Flows" sub={`${flows.length} in this project`} />
          {flows.length === 0 ? <Empty title="No flows yet" body="Flows linked to this project appear here." /> : (
            <div className="grid gap-2">{flows.map((f) => (
              <Link key={f.id} to={`/flows/${f.id}`} data-testid={`project-flow-${f.id}`} className="focus-ring flex items-center gap-3 rounded-xl border border-ink-700/70 bg-ink-900/80 p-3 hover:border-brand-500/40 transition-colors">
                <span className="grid size-8 place-items-center rounded-lg bg-cyan-500/10 text-cyan-300"><Workflow className="size-4" /></span>
                <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{f.name}</div><div className="text-xs text-ink-400 truncate">{f.nodes.length} nodes · {f.description}</div></div>
              </Link>
            ))}</div>
          )}
        </section>
      </div>
    </div>
  );
}

function NewProject({ open, onClose }: { open: boolean; onClose: () => void }) {
  const upsertProject = useApp((s) => s.upsertProject); const nav = useNavigate();
  const [name, setName] = useState(''); const [description, setDescription] = useState(''); const [problem, setProblem] = useState('');
  return (
    <Modal open={open} onClose={onClose} title="New project">
      <form data-testid="new-project-form" className="space-y-4" onSubmit={(e) => {
        e.preventDefault(); if (!name.trim()) return;
        const p: Project = { id: uid('proj'), name: name.trim(), description: description.trim(), problem: problem.trim(), flowIds: [], agentIds: [], createdAt: now() };
        upsertProject(p); toast(`Created ${p.name}`); setName(''); setDescription(''); setProblem(''); onClose(); nav(`/projects/${p.id}`);
      }}>
        <div><Label htmlFor="proj-name">Name</Label><Input id="proj-name" data-testid="project-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Support triage" autoFocus required /></div>
        <div><Label htmlFor="proj-desc">Description</Label><Input id="proj-desc" data-testid="project-description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What the agents do" /></div>
        <div><Label htmlFor="proj-problem" hint="the real-world pain">Problem</Label><Textarea id="proj-problem" data-testid="project-problem" rows={3} value={problem} onChange={(e) => setProblem(e.target.value)} placeholder="Who struggles today, and why?" /></div>
        <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" data-testid="project-create" disabled={!name.trim()}>Create project</Button></div>
      </form>
    </Modal>
  );
}

function ProjectList() {
  const projects = useApp((s) => s.projects); const flows = useApp((s) => s.flows);
  const [adding, setAdding] = useState(false); const nav = useNavigate();
  const fromTemplate = (t: Template) => {
    const { agents, flow, project } = cloneTemplate(t); const s = useApp.getState();
    agents.forEach((a) => s.upsertAgent(a)); s.upsertFlow(flow); s.upsertProject(project);
    toast(`Created ${project.name}`); nav(`/projects/${project.id}`);
  };
  return (
    <div data-testid="page-projects">
      <PageHeader eyebrow="Workspace" title="Projects" subtitle="Each project ties a real-world problem to the agents and flows that solve it."
        actions={<Button variant="primary" data-testid="new-project" onClick={() => setAdding(true)} icon={<Plus className="size-4" />}>New project</Button>} />
      {projects.length === 0 ? <Empty icon={<FolderKanban className="size-6" />} title="No projects yet" body="Start from a template below or create an empty project." /> : (
        <Stagger className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {projects.map((p) => {
            const flagship = p.id === 'proj-incident-copilot';
            const nodes = flows.filter((f) => p.flowIds.includes(f.id)).reduce((n, f) => n + f.nodes.length, 0);
            return (
              <motion.div key={p.id} variants={itemVariants} whileHover={{ y: -3 }}>
                <Link to={`/projects/${p.id}`} data-testid={`project-card-${p.id}`} className={`focus-ring flex h-full flex-col rounded-2xl border bg-ink-900/80 p-5 transition-colors hover:border-brand-500/40 ${flagship ? 'border-brand-500/30' : 'border-ink-700/70'}`}>
                  <div className="flex items-center justify-between gap-2"><span className="grid size-9 place-items-center rounded-xl bg-brand-500/15 text-brand-300"><FolderKanban className="size-4" /></span>{flagship && <Badge tone="brand">Flagship</Badge>}</div>
                  <h2 className="mt-3 font-semibold tracking-tight">{p.name}</h2>
                  <p className="mt-1.5 text-sm text-ink-400 line-clamp-3">{p.problem || p.description || 'No description yet.'}</p>
                  <div className="mt-auto pt-4 flex flex-wrap gap-1.5"><Badge>{p.agentIds.length} agents</Badge><Badge>{p.flowIds.length} flows</Badge>{nodes > 0 && <Badge>{nodes} nodes</Badge>}</div>
                </Link>
              </motion.div>
            );
          })}
        </Stagger>
      )}
      <section className="mt-12" data-testid="templates">
        <CatSectionTitle title="Templates" sub="Working projects you can copy and change. Copies get new ids, so the originals stay intact." />
        <div className="grid gap-4 md:grid-cols-3">
          {TEMPLATES.map((t) => (
            <Card key={t.id} className="p-5 flex flex-col" data-testid={`template-${t.id}`}>
              <div className="font-medium">{t.name}</div>
              <p className="mt-1.5 text-sm text-ink-400 line-clamp-3">{t.problem}</p>
              <div className="mt-3 flex flex-wrap gap-1.5"><Badge>{t.agents.length} agents</Badge><Badge>{t.flow.nodes.length} nodes</Badge></div>
              <div className="mt-auto pt-4"><Button size="sm" data-testid={`from-template-${t.id}`} onClick={() => fromTemplate(t)} icon={<Copy className="size-3.5" />}>Create project from template</Button></div>
            </Card>
          ))}
        </div>
      </section>
      <NewProject open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

export default function Projects() {
  const { id } = useParams(); const projects = useApp((s) => s.projects);
  if (!id) return <ProjectList />;
  const p = projects.find((x) => x.id === id);
  if (!p) return <div data-testid="page-projects"><Empty icon={<FolderKanban className="size-6" />} title="Project not found" action={<Link to="/projects" className={catLinkBtn()}>Back to projects</Link>} /></div>;
  return <ProjectDetail p={p} />;
}
