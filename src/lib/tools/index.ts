/**
 * AgentLoom tool catalog: every built-in tool, lookup helpers and a validated runner.
 */
import type { JSONSchema, ToolCategory, ToolContext, ToolDef } from '../../types';
import { aiTools } from './catalog/ai';
import { codeTools } from './catalog/code';
import { dataTools } from './catalog/data';
import { datetimeTools } from './catalog/datetime';
import { devopsTools } from './catalog/devops';
import { financeTools } from './catalog/finance';
import { geoTools } from './catalog/geo';
import { mathTools } from './catalog/math';
import { mediaTools } from './catalog/media';
import { productivityTools } from './catalog/productivity';
import { securityTools } from './catalog/security';
import { textTools } from './catalog/text';
import { utilityTools } from './catalog/utility';
import { webTools } from './catalog/web';

export const TOOLS: ToolDef[] = [
  ...textTools,
  ...dataTools,
  ...mathTools,
  ...datetimeTools,
  ...webTools,
  ...codeTools,
  ...securityTools,
  ...devopsTools,
  ...aiTools,
  ...productivityTools,
  ...financeTools,
  ...geoTools,
  ...mediaTools,
  ...utilityTools,
];

const BY_ID = new Map(TOOLS.map((t) => [t.id, t]));

export function getTool(id: string): ToolDef | undefined {
  return BY_ID.get(id);
}

const CATEGORY_LABELS: Record<ToolCategory, string> = {
  text: 'Text',
  data: 'Data & JSON',
  math: 'Math',
  datetime: 'Date & Time',
  web: 'Web & HTTP',
  code: 'Code & Dev',
  security: 'Security',
  devops: 'DevOps & SRE',
  ai: 'AI & NLP',
  productivity: 'Productivity',
  finance: 'Finance',
  geo: 'Geo',
  media: 'Media',
  utility: 'Utility',
};

export const TOOL_CATEGORIES: { id: ToolCategory; label: string; count: number }[] = (
  Object.keys(CATEGORY_LABELS) as ToolCategory[]
).map((id) => ({ id, label: CATEGORY_LABELS[id], count: TOOLS.filter((t) => t.category === id).length }));

function typeMatches(v: unknown, schema: JSONSchema): boolean {
  switch (schema.type) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'array': return Array.isArray(v);
    // 'object' slots may hold any JSON value (see util.ANY); the tool validates them itself.
    default: return true;
  }
}

/** Validates `input` against a tool's input schema: required fields, top-level types and enums. Returns error messages. */
export function validateToolInput(tool: ToolDef, input: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return ['Input must be an object'];
  for (const key of tool.input.required ?? []) {
    const v = input[key];
    if (v === undefined || v === null) errors.push(`Missing required field "${key}"`);
  }
  for (const [key, schema] of Object.entries(tool.input.properties ?? {})) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (!typeMatches(v, schema)) {
      errors.push(`Field "${key}" must be of type ${schema.type}`);
      continue;
    }
    if (schema.enum && (typeof v === 'string' || typeof v === 'number') && !schema.enum.includes(v)) {
      errors.push(`Field "${key}" must be one of: ${schema.enum.join(', ')}`);
    }
  }
  return errors;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export type ToolRunResult = { ok: true; output: unknown; ms: number } | { ok: false; error: string; ms: number };

/** Looks up a tool, validates the input against its schema, runs it and times it. Never throws. */
export async function runTool(id: string, input: Record<string, unknown>, ctx?: ToolContext): Promise<ToolRunResult> {
  const start = now();
  const elapsed = () => Math.round((now() - start) * 100) / 100;
  const tool = getTool(id);
  if (!tool) return { ok: false, error: `Unknown tool "${id}"`, ms: elapsed() };
  const errors = validateToolInput(tool, input ?? {});
  if (errors.length) return { ok: false, error: `Invalid input for ${id}: ${errors.join('; ')}`, ms: elapsed() };
  if (ctx?.signal?.aborted) return { ok: false, error: 'Aborted', ms: elapsed() };
  try {
    const output = await tool.run(input, ctx);
    return { ok: true, output, ms: elapsed() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), ms: elapsed() };
  }
}

export { validateAgainstSchema } from './catalog/data';
export { scanPii } from './catalog/security';
export { evaluateExpression } from './catalog/math';
