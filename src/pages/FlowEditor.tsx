import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { addEdge, Background, BackgroundVariant, Controls, MiniMap, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState, useReactFlow } from '@xyflow/react';
import type { Connection, Edge } from '@xyflow/react';
import { ArrowLeft, CheckCircle2, CircleAlert, Download, Play, Save, Workflow } from 'lucide-react';
import type { Flow, FlowEdge, FlowNode, FlowNodeType } from '../types';
import { uid, useApp } from '../store';
import { resolveAlias } from '../store/remote';
import { validateFlow } from '../lib/engine';
import { TEMPLATES } from '../content/templates';
import { Button, cx, toast } from '../components/ui';
import { NODE_META, NODE_ORDER, RunStatusContext, defaultNodeData, nodeTypes } from '../components/FlowNodes';
import type { RFData, RFNode, RunStatus } from '../components/FlowNodes';
import { FlowInspector } from '../components/FlowInspector';
import { FlowRunPanel } from '../components/FlowRunPanel';

const DND = 'application/agentloom-node';

const toRFNodes = (f: Flow): RFNode[] => f.nodes.map((n) => ({ id: n.id, type: n.type, position: n.position, data: { ...n.data } as RFData }));
const edgeStyle = (h?: string | null) => (h === 'true' ? { stroke: '#34d399' } : h === 'false' ? { stroke: '#f87171' } : undefined);
const toRFEdges = (f: Flow): Edge[] => f.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, sourceHandle: e.sourceHandle ?? undefined, label: e.label, animated: true, style: edgeStyle(e.sourceHandle) }));

function toFlow(base: Flow, name: string, nodes: RFNode[], edges: Edge[]): Flow {
  const fn: FlowNode[] = nodes.map((n) => {
    const { label, refId, config } = n.data;
    return { id: n.id, type: n.type as FlowNodeType, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: { label, ...(refId ? { refId } : {}), ...(config ? { config } : {}) } };
  });
  const fe: FlowEdge[] = edges.map((e) => ({ id: e.id, source: e.source, target: e.target, ...(e.sourceHandle ? { sourceHandle: e.sourceHandle } : {}), ...(typeof e.label === 'string' && e.label ? { label: e.label } : {}) }));
  return { ...base, name, nodes: fn, edges: fe };
}

const sig = (f: Flow) => JSON.stringify([f.name, f.nodes, f.edges]);

function Palette({ onAdd }: { onAdd: (t: FlowNodeType) => void }) {
  const onDragStart = (e: DragEvent, t: FlowNodeType) => { e.dataTransfer.setData(DND, t); e.dataTransfer.effectAllowed = 'move'; };
  return (
    <aside aria-label="Node palette" className="z-10 flex shrink-0 gap-1.5 overflow-x-auto border-b border-ink-800 bg-ink-900/70 p-2 md:w-56 md:flex-col md:overflow-y-auto md:border-b-0 md:border-r md:p-3">
      <div className="hidden px-1 pb-1 text-[10px] uppercase tracking-[0.18em] text-ink-400 md:block">Nodes · click or drag</div>
      {NODE_ORDER.map((t) => {
        const m = NODE_META[t]; const Icon = m.icon;
        return (
          <motion.button key={t} type="button" draggable onDragStart={(e) => onDragStart(e as unknown as DragEvent, t)} onClick={() => onAdd(t)}
            data-testid={`palette-${t}`} whileHover={{ x: 2 }} whileTap={{ scale: 0.97 }} title={m.blurb}
            className="focus-ring group flex shrink-0 cursor-grab items-center gap-2.5 rounded-xl border border-transparent px-2.5 py-2 text-left text-sm text-ink-300 transition-colors hover:border-ink-700 hover:bg-ink-850 hover:text-ink-100 active:cursor-grabbing">
            <span className="grid size-7 place-items-center rounded-lg border" style={{ color: m.color, borderColor: `${m.color}40`, background: `${m.color}14` }}><Icon className="size-3.5" aria-hidden /></span>
            <span className="min-w-0"><span className="block whitespace-nowrap font-medium">{m.label}</span><span className="hidden truncate text-[11px] text-ink-400 md:block">{m.blurb}</span></span>
          </motion.button>
        );
      })}
    </aside>
  );
}

function Editor({ flow }: { flow: Flow }) {
  const upsertFlow = useApp((s) => s.upsertFlow);
  const { screenToFlowPosition } = useReactFlow();
  const [nodes, setNodes, onNodesChange] = useNodesState<RFNode>(toRFNodes(flow));
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(toRFEdges(flow));
  const [name, setName] = useState(flow.name);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[] | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [runStatus, setRunStatus] = useState<Record<string, RunStatus>>({});
  const [saved, setSaved] = useState(true);
  const wrapRef = useRef<HTMLDivElement>(null);
  const lastSaved = useRef(sig(flow));

  const current = useMemo(() => toFlow(flow, name, nodes, edges), [flow, name, nodes, edges]);
  const save = useCallback((manual = false) => {
    const s = sig(current);
    if (s !== lastSaved.current) { upsertFlow(current); lastSaved.current = s; }
    setSaved(true);
    if (manual) toast('Flow saved');
  }, [current, upsertFlow]);

  // Debounced autosave
  useEffect(() => {
    if (sig(current) === lastSaved.current) return;
    setSaved(false);
    const t = setTimeout(() => save(), 700);
    return () => clearTimeout(t);
  }, [current, save]);
  // Save on unmount if dirty
  const saveRef = useRef(save); saveRef.current = save;
  useEffect(() => () => saveRef.current(), []);

  // Keyboard: Cmd/Ctrl+S
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveRef.current(true); } };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, []);

  const addNode = useCallback((type: FlowNodeType, pos?: { x: number; y: number }) => {
    let position = pos;
    if (!position) {
      const r = wrapRef.current?.getBoundingClientRect();
      const c = r ? screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 }) : { x: 200, y: 200 };
      position = { x: c.x - 110 + (Math.random() * 60 - 30), y: c.y - 35 + (Math.random() * 60 - 30) };
    }
    const id = uid(type);
    const node: RFNode = { id, type, position, data: defaultNodeData(type) as RFData, selected: true };
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), node]);
    setSelectedId(id);
  }, [screenToFlowPosition, setNodes]);

  const onDrop = useCallback((e: DragEvent) => {
    e.preventDefault();
    const t = e.dataTransfer.getData(DND) as FlowNodeType;
    if (!t || !NODE_META[t]) return;
    const p = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    addNode(t, { x: p.x - 110, y: p.y - 35 });
  }, [addNode, screenToFlowPosition]);

  const onConnect = useCallback((c: Connection) => {
    setEdges((es) => addEdge({ ...c, id: `e-${c.source}-${c.target}${c.sourceHandle ? `-${c.sourceHandle}` : ''}-${Math.random().toString(36).slice(2, 5)}`, animated: true, label: c.sourceHandle ?? undefined, style: edgeStyle(c.sourceHandle) }, es));
  }, [setEdges]);

  const selected = nodes.find((n) => n.id === selectedId);
  const updateData = (d: RFData) => setNodes((ns) => ns.map((n) => (n.id === selectedId ? { ...n, data: d } : n)));
  const deleteSelected = () => {
    if (!selectedId) return;
    setNodes((ns) => ns.filter((n) => n.id !== selectedId));
    setEdges((es) => es.filter((e) => e.source !== selectedId && e.target !== selectedId));
    setSelectedId(null);
  };

  const validate = () => {
    const errs = validateFlow(current); setErrors(errs);
    if (!errs.length) toast('Flow looks good: no problems found');
  };
  const exportJson = () => {
    const blob = new Blob([JSON.stringify(current, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
    a.download = `${(name || 'flow').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'flow'}.json`;
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const openRun = () => { save(); setSelectedId(null); setRunOpen(true); };

  const tpl = TEMPLATES.find((t) => t.flow.id === flow.id || t.id === (flow as Flow & { templateId?: string }).templateId);

  return (
    <div data-testid="page-floweditor" className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-ink-800 bg-ink-900/60 px-3 py-2 md:px-4">
        <Link to="/flows" className="focus-ring inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-ink-400 hover:bg-ink-800 hover:text-ink-100" data-testid="back-to-flows"><ArrowLeft className="size-4" />Flows</Link>
        <span className="hidden h-5 w-px bg-ink-700 sm:block" aria-hidden />
        <input aria-label="Flow name" data-testid="flow-name" value={name} onChange={(e) => setName(e.target.value)}
          className="focus-ring min-w-0 flex-1 basis-40 rounded-lg border border-transparent bg-transparent px-2 py-1 text-base font-semibold tracking-tight hover:border-ink-700 focus:border-brand-500/60 sm:max-w-sm" />
        <span className={cx('hidden text-xs sm:inline', saved ? 'text-ink-400' : 'text-amber-300')} data-testid="save-state">{saved ? 'All changes saved' : 'Saving…'}</span>
        <div className="ml-auto flex flex-wrap gap-1.5">
          <Button size="sm" variant="ghost" onClick={validate} data-testid="validate-flow" icon={<CheckCircle2 className="size-3.5" />}>Validate</Button>
          <Button size="sm" variant="ghost" onClick={exportJson} data-testid="export-flow" icon={<Download className="size-3.5" />}><span className="hidden sm:inline">Export JSON</span><span className="sm:hidden">Export</span></Button>
          <Button size="sm" onClick={() => save(true)} data-testid="save-flow" icon={<Save className="size-3.5" />}>Save</Button>
          <Button size="sm" variant="primary" onClick={openRun} data-testid="run-flow" icon={<Play className="size-3.5" />}>Run</Button>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <Palette onAdd={(t) => addNode(t)} />
        <div ref={wrapRef} className="relative min-h-0 flex-1" onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }} onDrop={onDrop} data-testid="flow-canvas">
          <RunStatusContext.Provider value={runStatus}>
            <ReactFlow<RFNode, Edge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
              onNodeClick={(_, n) => { setSelectedId(n.id); setRunOpen(false); }} onPaneClick={() => setSelectedId(null)}
              onNodesDelete={(ds) => { if (ds.some((d) => d.id === selectedId)) setSelectedId(null); }}
              defaultEdgeOptions={{ animated: true }} fitView fitViewOptions={{ padding: 0.2, maxZoom: 1.1 }} minZoom={0.2} proOptions={{ hideAttribution: true }}>
              <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="#2f364a" />
              <MiniMap pannable zoomable className="!hidden md:!block !rounded-xl !border !border-ink-700 overflow-hidden" nodeColor={(n) => NODE_META[n.type as FlowNodeType]?.color ?? '#7d869c'} maskColor="rgba(7,8,12,.7)" />
              <Controls className="!rounded-xl overflow-hidden !border !border-ink-700 !shadow-none" />
            </ReactFlow>
          </RunStatusContext.Provider>

          <AnimatePresence>
            {errors && errors.length > 0 && (
              <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} role="alert" data-testid="validation-errors"
                className="absolute left-3 top-3 z-20 max-w-sm rounded-xl border border-red-500/40 bg-ink-900/95 p-3.5 shadow-xl backdrop-blur">
                <div className="flex items-center gap-2 text-sm font-medium text-red-300"><CircleAlert className="size-4" aria-hidden />{errors.length} problem{errors.length > 1 ? 's' : ''} found
                  <button className="focus-ring ml-auto rounded px-1.5 text-xs text-ink-400 hover:text-ink-100" onClick={() => setErrors(null)}>Dismiss</button></div>
                <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-ink-300">{errors.map((e) => <li key={e}>{e}</li>)}</ul>
              </motion.div>
            )}
          </AnimatePresence>

          {nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center text-center">
              <div><Workflow className="mx-auto size-8 text-ink-600" aria-hidden /><p className="mt-2 text-sm text-ink-400">Empty canvas. Add a trigger from the palette to begin.</p></div>
            </div>
          )}

          <AnimatePresence>
            {selected && !runOpen && <FlowInspector key={selected.id} node={selected} onChange={updateData} onDelete={deleteSelected} onClose={() => setSelectedId(null)} />}
            {runOpen && <FlowRunPanel key="run" flow={current} initialInput={tpl?.sampleInput ?? 'Hello'} onStatus={setRunStatus} onClose={() => setRunOpen(false)} />}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}

export default function FlowEditor() {
  const { id } = useParams();
  const flow = useApp((s) => s.flows.find((f) => f.id === id));
  const alias = resolveAlias(id);
  const moved = !flow && !!alias && alias !== id;
  // Snapshot the flow once per id so store writes from autosave don't reset the canvas.
  const [snap, setSnap] = useState<{ id?: string; flow?: Flow }>({ id, flow });
  if (snap.id !== id || (!snap.flow && flow)) setSnap({ id, flow });
  // Backend mode: the temp id of a new flow was swapped for its server id.
  if (moved) return <Navigate to={`/flows/${alias}`} replace />;
  if (!snap.flow) {
    return (
      <div data-testid="page-floweditor" className="grid h-full place-items-center p-6">
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="max-w-sm text-center" data-testid="flow-not-found">
          <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-ink-700 bg-ink-850"><Workflow className="size-5 text-brand-300" aria-hidden /></div>
          <h1 className="mt-4 text-lg font-semibold">Flow not found</h1>
          <p className="mt-1 text-sm text-ink-400">It may have been deleted, or the link is wrong. Your other flows are still there.</p>
          <Link to="/flows" className="focus-ring mt-5 inline-flex items-center gap-1.5 rounded-xl border border-ink-700 bg-ink-850 px-4 py-2 text-sm hover:bg-ink-800"><ArrowLeft className="size-4" />Back to flows</Link>
        </motion.div>
      </div>
    );
  }
  return <ReactFlowProvider key={snap.id}><Editor flow={snap.flow} /></ReactFlowProvider>;
}
