import { describe, expect, it } from 'vitest';
import type { ToolCategory, ToolDef } from '../../types';
import { TOOLS, TOOL_CATEGORIES, getTool, runTool, validateToolInput } from './index';

const CATEGORIES: ToolCategory[] = ['text', 'data', 'math', 'datetime', 'web', 'code', 'security', 'devops', 'ai', 'productivity', 'finance', 'geo', 'media', 'utility'];

/** Tools whose output is random by design; their examples carry no `output`. */
const NON_DETERMINISTIC = new Set(['utility-uuid', 'utility-random-number', 'security-random-token', 'datetime-now']);

const REQUIRED: [string, ToolDef['risk'], ToolDef['mode']][] = [
  ['text-word-count', 'low', 'local'],
  ['text-extract-keywords', 'low', 'local'],
  ['text-summarize', 'low', 'local'],
  ['text-detect-language', 'low', 'local'],
  ['data-json-validate', 'low', 'local'],
  ['data-csv-to-json', 'low', 'local'],
  ['math-calculate', 'low', 'local'],
  ['datetime-now', 'low', 'local'],
  ['web-http-get', 'medium', 'simulated'],
  ['devops-log-parse', 'low', 'local'],
  ['devops-alert-dedupe', 'low', 'local'],
  ['devops-runbook-lookup', 'low', 'simulated'],
  ['devops-restart-service', 'high', 'simulated'],
  ['devops-k8s-pod-status', 'low', 'simulated'],
  ['productivity-create-ticket', 'medium', 'simulated'],
  ['productivity-send-email', 'high', 'simulated'],
  ['productivity-slack-notify', 'medium', 'simulated'],
  ['security-pii-scan', 'low', 'local'],
  ['security-hash-sha256', 'low', 'local'],
  ['ai-sentiment', 'low', 'local'],
  ['ai-classify', 'low', 'local'],
];

const run = async (id: string, input: Record<string, unknown>) => getTool(id)!.run(input);

describe('catalog shape', () => {
  it('has at least 100 tools', () => {
    expect(TOOLS.length).toBeGreaterThanOrEqual(100);
  });

  it('has unique ids', () => {
    expect(new Set(TOOLS.map((t) => t.id)).size).toBe(TOOLS.length);
  });

  it('covers all 14 categories and TOOL_CATEGORIES counts add up', () => {
    expect(TOOL_CATEGORIES.map((c) => c.id).sort()).toEqual([...CATEGORIES].sort());
    for (const c of TOOL_CATEGORIES) {
      expect(c.count).toBeGreaterThanOrEqual(3);
      expect(c.label.length).toBeGreaterThan(0);
    }
    expect(TOOL_CATEGORIES.reduce((a, c) => a + c.count, 0)).toBe(TOOLS.length);
  });

  it('getTool returns tools by id and undefined for unknown ids', () => {
    expect(getTool('math-calculate')?.name).toBe('Calculator');
    expect(getTool('nope-tool')).toBeUndefined();
  });
});

describe.each(REQUIRED)('required tool %s', (id, risk, mode) => {
  it(`exists with risk ${risk} and mode ${mode}`, () => {
    const t = getTool(id);
    expect(t).toBeDefined();
    expect(t!.risk).toBe(risk);
    expect(t!.mode).toBe(mode);
  });
});

describe.each(TOOLS.map((t) => [t.id, t] as const))('tool %s', (id, tool) => {
  it('is well-formed', () => {
    expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)+$/);
    expect(id.startsWith(`${tool.category}-`)).toBe(true);
    expect(CATEGORIES).toContain(tool.category);
    expect(['low', 'medium', 'high']).toContain(tool.risk);
    expect(['local', 'simulated']).toContain(tool.mode);
    expect(tool.name.trim().length).toBeGreaterThan(2);
    expect(tool.description.length).toBeGreaterThan(40);
    expect(tool.description.length).toBeLessThan(450);
    expect(typeof tool.run).toBe('function');
  });

  it('has object input/output schemas whose required keys exist as properties', () => {
    expect(tool.input.type).toBe('object');
    expect(tool.input.properties).toBeTypeOf('object');
    expect(Array.isArray(tool.input.required)).toBe(true);
    for (const key of tool.input.required ?? []) expect(Object.keys(tool.input.properties ?? {})).toContain(key);
    for (const prop of Object.values(tool.input.properties ?? {})) expect(prop.description ?? '').not.toBe('');
    expect(tool.output.type).toBe('object');
    expect(Object.keys(tool.output.properties ?? {}).length).toBeGreaterThan(0);
  });

  it('has examples that are valid for its input schema', () => {
    expect(tool.examples.length).toBeGreaterThanOrEqual(1);
    for (const ex of tool.examples) expect(validateToolInput(tool, ex.input)).toEqual([]);
    if (!NON_DETERMINISTIC.has(id)) expect(tool.examples.some((ex) => ex.output !== undefined)).toBe(true);
  });

  it.each(tool.examples.map((ex, i) => [i, ex] as const))('example #%i runs and matches its output', async (_i, ex) => {
    const out = await tool.run(structuredClone(ex.input));
    expect(out).toBeDefined();
    if (ex.output !== undefined) expect(out).toEqual(ex.output);
  });

  it('runs through runTool with its first example', async () => {
    const res = await runTool(id, structuredClone(tool.examples[0].input));
    expect(res.ok).toBe(true);
    expect(res.ms).toBeGreaterThanOrEqual(0);
  });

  it('rejects missing required fields via runTool', async () => {
    const required = tool.input.required ?? [];
    const res = await runTool(id, {});
    if (required.length) {
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toContain(required[0]);
    } else {
      expect(res.ok).toBe(true);
    }
  });
});

describe('runTool', () => {
  it('reports unknown tools', async () => {
    const r = await runTool('does-not-exist', {});
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.error).toMatch(/Unknown tool/);
  });
  it('rejects wrong types and enum values', async () => {
    const a = await runTool('text-word-count', { text: 42 });
    expect(a.ok).toBe(false);
    const b = await runTool('text-case-convert', { text: 'x', to: 'shouting' });
    expect(b.ok).toBe(false);
  });
  it('turns thrown errors into ok:false', async () => {
    const r = await runTool('math-calculate', { expression: '1 / 0' });
    expect(r).toMatchObject({ ok: false, error: 'Division by zero' });
  });
  it('honours an aborted signal', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const r = await runTool('text-word-count', { text: 'a' }, { signal: ctl.signal });
    expect(r.ok).toBe(false);
  });
});

describe('math-calculate', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['2 ^ 3 ^ 2', 512],
    ['-3 ^ 2', -9],
    ['(-3) ^ 2', 9],
    ['2 * -3', -6],
    ['--4', 4],
    ['10 % 4 + 7 / 2', 5.5],
    ['sqrt(81) + abs(-2)', 11],
    ['min(4, 2, 8) * max(1, 3)', 6],
    ['round(3.14159, 3)', 3.142],
    ['round(2.5)', 3],
    ['log(1)', 0],
    ['log(8, 2)', 3],
    ['log10(1000)', 3],
    ['sin(0) + cos(0)', 1],
    ['2 * pi', 6.28318530717959],
    ['1.5e3 / 3', 500],
    ['.5 + .25', 0.75],
    ['((((1))))', 1],
    ['100 - 10 - 10', 80],
    ['64 / 4 / 2', 8],
  ])('%s = %d', async (expression, result) => {
    expect(await run('math-calculate', { expression })).toEqual({ expression, result });
  });

  it.each([
    ['alert(1)', /Unknown function 'alert'/],
    ['constructor', /Unknown identifier/],
    ['process.exit()', /Unexpected character '\.'|Unknown/],
    ['this["x"]', /Unexpected character|Unknown/],
    ['1; fetch("x")', /Unexpected character ';'/],
    ['`1`', /Unexpected character/],
    ['2 +', /end of expression/],
    ['(1 + 2', /Expected '\)'/],
    ['1 2', /Unexpected token/],
    ['sqrt(-1)', /negative/],
    ['5 / 0', /Division by zero/],
    ['5 % 0', /Division by zero/],
    ['', /must not be empty/],
    ['max()', /takes/],
    ['sqrt(1, 2)', /takes 1 argument/],
    ['10 ^ 400', /not a finite number/],
  ])('rejects %s', async (expression, re) => {
    await expect(Promise.resolve().then(() => run('math-calculate', { expression }))).rejects.toThrow(re);
  });
});

describe('security-pii-scan', () => {
  const scan = (text: string, types?: string[]) => run('security-pii-scan', types ? { text, types } : { text }) as Promise<{
    hasPii: boolean; findings: { type: string; masked: string }[]; counts: Record<string, number>; redacted: string;
  }>;

  it.each([
    ['email', 'contact: dev.ops+alerts@corp.example.co.in today', '[EMAIL]'],
    ['credit_card', 'card 5500-0000-0000-0004 expires', '[CREDIT_CARD]'],
    ['credit_card', 'amex 378282246310005', '[CREDIT_CARD]'],
    ['pan', 'PAN: AAAPZ1234C', '[PAN]'],
    ['aadhaar', 'UID 9876-5432-1098 verified', '[AADHAAR]'],
    ['ip_address', 'from 10.20.30.40:443', '[IP_ADDRESS]'],
    ['phone', 'call (415) 555-2671 now', '[PHONE]'],
    ['phone', 'mobile 9876543210', '[PHONE]'],
  ])('detects %s in "%s"', async (type, text, label) => {
    const r = await scan(text);
    expect(r.hasPii).toBe(true);
    expect(r.findings.map((f) => f.type)).toContain(type);
    expect(r.redacted).toContain(label);
  });

  it('ignores numbers that fail Luhn and invalid IPs', async () => {
    const r = await scan('order 1234 5678 9012 3456 and version 999.1.1.1');
    expect(r.findings.filter((f) => f.type === 'credit_card' || f.type === 'ip_address')).toEqual([]);
  });

  it('does not leak raw values in findings', async () => {
    const r = await scan('asha@example.com 4111111111111111');
    const json = JSON.stringify(r.findings);
    expect(json).not.toContain('asha@example.com');
    expect(json).not.toContain('4111111111111111');
  });

  it('can restrict to selected types', async () => {
    const r = await scan('asha@example.com 192.168.0.1', ['ip_address']);
    expect(r.counts).toEqual({ ip_address: 1 });
    expect(r.redacted).toBe('asha@example.com [IP_ADDRESS]');
  });

  it('returns clean text unchanged', async () => {
    const r = await scan('Deploy finished in 42 seconds.');
    expect(r).toEqual({ hasPii: false, findings: [], counts: {}, redacted: 'Deploy finished in 42 seconds.' });
  });

  it('rejects unknown types', async () => {
    await expect(Promise.resolve().then(() => scan('x', ['ssn']))).rejects.toThrow(/Unknown PII type/);
  });
});

describe('data-json-validate', () => {
  const validate = (value: unknown, schema: Record<string, unknown>) => run('data-json-validate', { value, schema }) as Promise<{ valid: boolean; errors: string[] }>;
  const personSchema = {
    type: 'object',
    properties: {
      name: { type: 'string', minLength: 2 },
      age: { type: 'integer', minimum: 0, maximum: 150 },
      email: { type: 'string', format: 'email' },
      role: { type: 'string', enum: ['admin', 'dev'] },
      tags: { type: 'array', items: { type: 'string' }, uniqueItems: true },
      address: { type: 'object', properties: { pin: { type: 'string', pattern: '^\\d{6}$' } }, required: ['pin'] },
    },
    required: ['name', 'age'],
    additionalProperties: false,
  };

  it('accepts a valid object', async () => {
    expect(await validate({ name: 'Asha', age: 30, email: 'a@b.co', role: 'dev', tags: ['x', 'y'], address: { pin: '600001' } }, personSchema)).toEqual({ valid: true, errors: [] });
  });

  it.each([
    [{ age: 3 }, '$.name: is required'],
    [{ name: 'A', age: 3 }, '$.name: shorter than minLength 2'],
    [{ name: 'Asha', age: 3.5 }, '$.age: expected integer but got number'],
    [{ name: 'Asha', age: -1 }, '$.age: must be >= 0'],
    [{ name: 'Asha', age: 200 }, '$.age: must be <= 150'],
    [{ name: 'Asha', age: 3, email: 'nope' }, '$.email: is not a valid email'],
    [{ name: 'Asha', age: 3, role: 'root' }, '$.role: must be one of "admin", "dev"'],
    [{ name: 'Asha', age: 3, tags: ['a', 1] }, '$.tags[1]: expected string but got integer'],
    [{ name: 'Asha', age: 3, tags: ['a', 'a'] }, '$.tags: items must be unique'],
    [{ name: 'Asha', age: 3, address: {} }, '$.address.pin: is required'],
    [{ name: 'Asha', age: 3, address: { pin: '12' } }, '$.address.pin: does not match pattern ^\\d{6}$'],
    [{ name: 'Asha', age: 3, extra: true }, '$.extra: additional property not allowed'],
  ])('reports errors for %j', async (value, error) => {
    const r = await validate(value, personSchema);
    expect(r.valid).toBe(false);
    expect(r.errors).toContain(error);
  });

  it('validates top-level non-object values', async () => {
    expect(await validate('x', { type: 'number' })).toEqual({ valid: false, errors: ['$: expected number but got string'] });
    expect(await validate(null, { type: ['string', 'null'] })).toEqual({ valid: true, errors: [] });
  });
});

describe('text-summarize', () => {
  const text = 'Kubernetes schedules containers across a cluster of nodes. The scheduler places pods on nodes based on resources. My cat likes tuna. Nodes report their resources to the cluster control plane, which the scheduler uses for pods. Weather was sunny.';
  it('keeps the requested number of sentences in original order', async () => {
    const r = (await run('text-summarize', { text, sentences: 2 })) as { sentences: string[]; indices: number[]; originalSentenceCount: number };
    expect(r.sentences).toHaveLength(2);
    expect(r.originalSentenceCount).toBe(5);
    expect([...r.indices].sort((a, b) => a - b)).toEqual(r.indices);
    expect(r.sentences.join(' ')).not.toContain('cat');
    expect(r.sentences.join(' ')).not.toContain('Weather');
  });
  it('returns all sentences when text is short', async () => {
    const r = (await run('text-summarize', { text: 'One. Two.', sentences: 5 })) as { summary: string; compressionRatio: number };
    expect(r.summary).toBe('One. Two.');
    expect(r.compressionRatio).toBe(1);
  });
  it('rejects empty text and bad counts', async () => {
    await expect(Promise.resolve().then(() => run('text-summarize', { text: '  ' }))).rejects.toThrow();
    await expect(Promise.resolve().then(() => run('text-summarize', { text, sentences: 0 }))).rejects.toThrow(/>= 1/);
  });
});

describe('devops-alert-dedupe', () => {
  type Out = { groups: { name: string; severity: string; count: number; fingerprint: string; firstSeen: string | null; lastSeen: string | null }[]; totalAlerts: number; uniqueAlerts: number; duplicatesRemoved: number };
  const dedupe = (alerts: unknown[], extra: Record<string, unknown> = {}) => run('devops-alert-dedupe', { alerts, ...extra }) as Promise<Out>;

  it('groups identical alerts and counts duplicates', async () => {
    const r = await dedupe([{ name: 'A' }, { name: 'A' }, { name: 'B' }, { name: 'A' }]);
    expect(r.totalAlerts).toBe(4);
    expect(r.uniqueAlerts).toBe(2);
    expect(r.duplicatesRemoved).toBe(2);
    expect(r.groups.map((g) => [g.name, g.count])).toEqual([['A', 3], ['B', 1]]);
  });

  it('treats different labels as different alerts unless ignored', async () => {
    const alerts = [{ name: 'CPU', labels: { pod: 'p1' } }, { name: 'CPU', labels: { pod: 'p2' } }];
    expect((await dedupe(alerts)).uniqueAlerts).toBe(2);
    expect((await dedupe(alerts, { ignoreLabels: ['pod'] })).uniqueAlerts).toBe(1);
  });

  it('honours explicit fingerprints', async () => {
    const r = await dedupe([{ name: 'X', fingerprint: 'fp1' }, { name: 'Y', fingerprint: 'fp1' }]);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].fingerprint).toBe('fp1');
  });

  it('keeps the highest severity and the time range, sorted by severity', async () => {
    const r = await dedupe([
      { name: 'Lat', severity: 'info', timestamp: '2026-01-01T00:05:00Z' },
      { name: 'Disk', severity: 'warning' },
      { name: 'Lat', severity: 'critical', timestamp: '2026-01-01T00:01:00Z' },
      { name: 'Lat', severity: 'warning', timestamp: '2026-01-01T00:09:00Z' },
    ]);
    expect(r.groups[0]).toMatchObject({ name: 'Lat', severity: 'critical', count: 3, firstSeen: '2026-01-01T00:01:00Z', lastSeen: '2026-01-01T00:09:00Z' });
    expect(r.groups[1]).toMatchObject({ name: 'Disk', severity: 'warning', count: 1, firstSeen: null });
  });

  it('rejects alerts without a name', async () => {
    await expect(Promise.resolve().then(() => dedupe([{ service: 'x' }]))).rejects.toThrow(/name is required/);
  });
});

describe('other targeted behaviour', () => {
  it('devops-runbook-lookup matches every documented keyword', async () => {
    for (const [alert, id] of [
      ['HighCPUUsage on api', 'RB-CPU'], ['Container OOM killed', 'RB-MEMORY'], ['Disk usage 95%', 'RB-DISK'],
      ['5xx spike on checkout', 'RB-HTTP-5XX'], ['p99 latency above SLO', 'RB-LATENCY'], ['pod crashloop in prod', 'RB-K8S-CRASHLOOP'],
    ]) {
      const r = (await run('devops-runbook-lookup', { alert })) as { found: boolean; runbook: { id: string; steps: string[] } };
      expect(r.found).toBe(true);
      expect(r.runbook.id).toBe(id);
      expect(r.runbook.steps.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('productivity-create-ticket ids are deterministic INC numbers', async () => {
    const a = (await run('productivity-create-ticket', { title: 'Disk full on db-1' })) as { ticketId: string };
    const b = (await run('productivity-create-ticket', { title: 'Disk full on db-1' })) as { ticketId: string };
    const c = (await run('productivity-create-ticket', { title: 'Something else' })) as { ticketId: string };
    expect(a.ticketId).toMatch(/^INC\d{7}$/);
    expect(a.ticketId).toBe(b.ticketId);
    expect(a.ticketId).not.toBe(c.ticketId);
  });

  it('productivity-send-email validates addresses', async () => {
    await expect(Promise.resolve().then(() => run('productivity-send-email', { to: ['not-an-email'], subject: 's', body: 'b' }))).rejects.toThrow(/Invalid email/);
  });

  it('datetime-now uses the real clock without a fixed now', async () => {
    const before = Date.now();
    const r = (await run('datetime-now', {})) as { epochMs: number; timezone: string };
    expect(r.timezone).toBe('UTC');
    expect(r.epochMs).toBeGreaterThanOrEqual(before);
  });

  it('random tools produce well-formed values', async () => {
    const u = (await run('utility-uuid', { count: 3 })) as { uuids: string[] };
    expect(u.uuids).toHaveLength(3);
    for (const id of u.uuids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const t = (await run('security-random-token', { length: 40, alphabet: 'hex' })) as { token: string };
    expect(t.token).toMatch(/^[0-9a-f]{40}$/);
    const n = (await run('utility-random-number', { min: 1, max: 6 })) as { value: number };
    expect(n.value).toBeGreaterThanOrEqual(1);
    expect(n.value).toBeLessThanOrEqual(6);
  });

  it('code-base64 round-trips unicode', async () => {
    const text = 'வணக்கம் ✓ 𝛑';
    const enc = (await run('code-base64-encode', { text })) as { base64: string };
    expect(await run('code-base64-decode', { data: enc.base64 })).toEqual({ text });
  });

  it('data csv/json round-trips', async () => {
    const rows = [{ a: 1, b: 'x, "y"' }, { a: 2, b: 'line\nbreak' }];
    const { csv } = (await run('data-json-to-csv', { rows })) as { csv: string };
    const back = (await run('data-csv-to-json', { csv })) as { rows: unknown[] };
    expect(back.rows).toEqual(rows);
  });
});
