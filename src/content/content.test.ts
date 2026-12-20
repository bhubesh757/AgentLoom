import { describe, expect, it } from 'vitest';
import { TOOLS } from '../lib/tools';
import { TEMPLATES } from './templates';
import { TUTORIALS } from './tutorials';

const toolIds = new Set(TOOLS.map((t) => t.id));
const guardrailIds = new Set(['gr-pii', 'gr-injection', 'gr-toxicity', 'gr-approval', 'gr-length', 'gr-secret', 'gr-cost', 'gr-allowlist']);

describe('tutorials', () => {
  it('has 12 tutorials with unique ids and non-empty bodies', () => {
    expect(TUTORIALS).toHaveLength(12);
    expect(new Set(TUTORIALS.map((t) => t.id)).size).toBe(12);
    for (const t of TUTORIALS) {
      expect(t.title.length).toBeGreaterThan(0);
      expect(t.body.trim().length).toBeGreaterThan(0);
      expect(t.minutes).toBeGreaterThan(0);
    }
  });

  it('bodies are 300-600 words', () => {
    for (const t of TUTORIALS) {
      const words = t.body.split(/\s+/).filter(Boolean).length;
      expect(words, t.id).toBeGreaterThanOrEqual(300);
      expect(words, t.id).toBeLessThanOrEqual(600);
    }
  });
});

describe('templates', () => {
  it('has 3 templates, flagship first', () => {
    expect(TEMPLATES).toHaveLength(3);
    expect(TEMPLATES[0].id).toBe('incident-copilot');
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(3);
  });

  for (const tpl of TEMPLATES) {
    describe(tpl.name, () => {
      const agentIds = new Set(tpl.agents.map((a) => a.id));
      const nodeIds = new Set(tpl.flow.nodes.map((n) => n.id));

      it('agents use real tools, guardrails and sub-agents', () => {
        for (const a of tpl.agents) {
          for (const tool of a.tools) expect(toolIds.has(tool), `${a.id}: ${tool}`).toBe(true);
          for (const g of a.guardrails) expect(guardrailIds.has(g), `${a.id}: ${g}`).toBe(true);
          for (const s of a.subAgents) expect(agentIds.has(s), `${a.id}: ${s}`).toBe(true);
          if (a.role === 'super') expect(a.subAgents.length).toBeGreaterThan(0);
        }
      });

      it('node refs resolve', () => {
        for (const n of tpl.flow.nodes) {
          if (n.type === 'tool') expect(toolIds.has(n.data.refId ?? ''), n.id).toBe(true);
          if (n.type === 'agent' || n.type === 'superAgent') expect(agentIds.has(n.data.refId ?? ''), n.id).toBe(true);
          if (n.type === 'guardrail') expect(guardrailIds.has(n.data.refId ?? ''), n.id).toBe(true);
          if (n.type === 'condition') expect(typeof n.data.config?.expression).toBe('string');
        }
      });

      it('node ids are unique and edges reference existing nodes', () => {
        expect(nodeIds.size).toBe(tpl.flow.nodes.length);
        expect(new Set(tpl.flow.edges.map((e) => e.id)).size).toBe(tpl.flow.edges.length);
        for (const e of tpl.flow.edges) {
          expect(nodeIds.has(e.source), e.id).toBe(true);
          expect(nodeIds.has(e.target), e.id).toBe(true);
        }
      });

      it('has exactly one trigger and at least one output', () => {
        expect(tpl.flow.nodes.filter((n) => n.type === 'trigger')).toHaveLength(1);
        expect(tpl.flow.nodes.filter((n) => n.type === 'output').length).toBeGreaterThanOrEqual(1);
      });

      it('has no orphan nodes', () => {
        const connected = new Set(tpl.flow.edges.flatMap((e) => [e.source, e.target]));
        for (const n of tpl.flow.nodes) expect(connected.has(n.id), n.id).toBe(true);
      });

      it('condition edges use true/false handles', () => {
        const conds = new Set(tpl.flow.nodes.filter((n) => n.type === 'condition').map((n) => n.id));
        for (const e of tpl.flow.edges) {
          if (conds.has(e.source)) expect(['true', 'false']).toContain(e.sourceHandle);
        }
      });

      it('has a sample input', () => {
        expect(tpl.sampleInput.length).toBeGreaterThan(20);
      });
    });
  }
});
