import { describe, it, expect } from 'vitest';
import { parseCommand, generateAgentSpec, coerceAgentSpec, pickTools } from './index';
import { TOOLS } from '../tools';
describe('parseCommand', () => {
  it.each([
    ['/create agent that summarises logs', 'create-agent'], ['/new summarise logs', 'create-agent'], ['/create-super coordinate incident response', 'create-super'],
    ['create an agent that reviews pull requests', 'create-agent'], ['Make a super agent to run support', 'create-super'], ['/help', 'help'], ['/agents', 'list-agents'],
    ['/tools pdf', 'list-tools'], ['/run Incident Copilot', 'run-flow'], ['hello there', 'message'], ['what is an agent?', 'message'],
  ])('%s -> %s', (i, k) => expect(parseCommand(i).kind).toBe(k));
});
describe('generateAgentSpec', () => {
  const prompts = ['summarise server logs and find errors', 'calculate loan EMI and tax for customers', 'scan text for personal data and redact it', 'convert csv files to json and validate them', 'plan travel distance between cities', 'review code and explain regex', 'triage incidents and restart pods', 'write emails to customers about refunds', 'track crypto prices', 'translate dates across timezones'];
  it.each(prompts)('makes a valid agent for "%s"', (p) => {
    const a = generateAgentSpec(p); const ids = new Set(TOOLS.map((t) => t.id));
    expect(a.name).toMatch(/Agent$/); expect(a.systemPrompt).toContain(p.split(' ')[0]); expect(a.tools.every((t) => ids.has(t))).toBe(true); expect(a.guardrails).toContain('gr-injection');
  });
  it('finds log tools', () => expect(pickTools('parse logs').some((t) => t.includes('log'))).toBe(true));
  it('super role', () => expect(generateAgentSpec('x y z', { role: 'super' }).role).toBe('super'));
  it('coerce drops unknown tools', () => expect(coerceAgentSpec({ name: 'A', tools: ['nope', TOOLS[0].id] }).tools).toEqual([TOOLS[0].id]));
  it('coerce rejects non-object', () => expect(() => coerceAgentSpec('x')).toThrow());
  it('coerce clamps temperature', () => expect(coerceAgentSpec({ temperature: 9 }).temperature).toBe(2));
});
