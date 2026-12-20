import type { ToolDef } from '../../../types';
import {
  A, ANY, B, I, O, S, fail, isPlainObject, oneOf, optBool, optString, reqArray, reqString, rowsOf, round, stableStringify,
} from '../util';

// ---------- JSON schema (subset) validator ----------
type Schema = Record<string, unknown>;

function typeOfValue(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case 'object': return isPlainObject(v);
    case 'array': return Array.isArray(v);
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'null': return v === null;
    default: return true;
  }
}

export function validateAgainstSchema(value: unknown, schema: Schema, path = '$', errors: string[] = []): string[] {
  if (errors.length >= 100) return errors;
  if (!isPlainObject(schema)) return errors;
  const t = schema.type;
  if (t !== undefined) {
    const types = Array.isArray(t) ? (t as string[]) : [t as string];
    if (!types.some((x) => matchesType(value, x))) {
      errors.push(`${path}: expected ${types.join(' | ')} but got ${typeOfValue(value)}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => stableStringify(e) === stableStringify(value))) {
    errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if ('const' in schema && stableStringify(schema.const) !== stableStringify(value)) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    if (typeof schema.pattern === 'string') {
      let re: RegExp | null = null;
      try { re = new RegExp(schema.pattern); } catch { errors.push(`${path}: schema has an invalid pattern`); }
      if (re && !re.test(value)) errors.push(`${path}: does not match pattern ${schema.pattern}`);
    }
    if (schema.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) errors.push(`${path}: is not a valid email`);
    if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) errors.push(`${path}: is not a valid date-time`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) errors.push(`${path}: must have at least ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errors.push(`${path}: must have at most ${schema.maxItems} items`);
    if (schema.uniqueItems === true && new Set(value.map(stableStringify)).size !== value.length) errors.push(`${path}: items must be unique`);
    if (isPlainObject(schema.items)) value.forEach((item, i) => validateAgainstSchema(item, schema.items as Schema, `${path}[${i}]`, errors));
  }
  if (isPlainObject(value)) {
    const props = isPlainObject(schema.properties) ? (schema.properties as Record<string, Schema>) : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required as string[]) {
        if (!(key in value) || value[key] === undefined) errors.push(`${path}.${key}: is required`);
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value && value[key] !== undefined) validateAgainstSchema(value[key], sub, `${path}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in props)) errors.push(`${path}.${key}: additional property not allowed`);
    }
  }
  return errors;
}

// ---------- CSV ----------
function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { inQuotes = true; i++; continue; }
    if (c === delimiter) { row.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
      if (c === '\r' && text[i + 1] === '\n') i++;
      i++; continue;
    }
    field += c; i++;
  }
  if (inQuotes) fail('Malformed CSV: unterminated quoted field');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function inferValue(v: string): unknown {
  const t = v.trim();
  if (t === '') return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(t) && t.length < 16) return Number(t);
  if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
  return v;
}

function csvEscape(v: unknown, delimiter: string): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// ---------- JSON helpers ----------
type Change = { path: string; type: 'added' | 'removed' | 'changed'; from?: unknown; to?: unknown };

function diffValues(a: unknown, b: unknown, path: string, out: Change[]): void {
  if (out.length >= 1000) return;
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const k of Object.keys(a)) {
      if (!(k in b)) out.push({ path: `${path}.${k}`, type: 'removed', from: a[k] });
      else diffValues(a[k], b[k], `${path}.${k}`, out);
    }
    for (const k of Object.keys(b)) if (!(k in a)) out.push({ path: `${path}.${k}`, type: 'added', to: b[k] });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      if (i >= a.length) out.push({ path: `${path}[${i}]`, type: 'added', to: b[i] });
      else if (i >= b.length) out.push({ path: `${path}[${i}]`, type: 'removed', from: a[i] });
      else diffValues(a[i], b[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (stableStringify(a) !== stableStringify(b)) out.push({ path, type: 'changed', from: a, to: b });
}

function parsePath(path: string): (string | number)[] {
  const p = path.trim().replace(/^\$\.?/, '');
  if (!p) return [];
  const parts: (string | number)[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]|\["([^"]*)"\]|\['([^']*)'\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(p))) {
    if (m[1] !== undefined) parts.push(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]);
    else if (m[2] !== undefined) parts.push(Number(m[2]));
    else parts.push(m[3] ?? m[4]);
  }
  return parts;
}

function flatten(v: unknown, prefix: string, sep: string, out: Record<string, unknown>): void {
  if (isPlainObject(v) && Object.keys(v).length) {
    for (const [k, x] of Object.entries(v)) flatten(x, prefix ? `${prefix}${sep}${k}` : k, sep, out);
  } else if (Array.isArray(v) && v.length) {
    v.forEach((x, i) => flatten(x, prefix ? `${prefix}${sep}${i}` : String(i), sep, out));
  } else {
    out[prefix] = v;
  }
}

function compareValues(a: unknown, b: unknown): number {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an || bn) return an && bn ? 0 : an ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

const FILTER_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'startsWith', 'in', 'exists'] as const;

export const dataTools: ToolDef[] = [
  {
    id: 'data-json-validate',
    name: 'JSON Schema Validate',
    description: 'Validates a JSON value against a JSON Schema subset (type, properties, required, items, enum, const, min/max, minLength/maxLength, pattern, additionalProperties). Use it to check LLM or API output before passing it downstream.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ value: ANY('The value to validate'), schema: O({}, [], 'JSON Schema (subset)') }, ['value', 'schema']),
    output: O({ valid: B('True when there are no errors'), errors: A(S('Error message with JSON path'), 'Validation errors') }),
    examples: [
      {
        input: {
          value: { name: 'Asha', age: 'x' },
          schema: { type: 'object', properties: { name: { type: 'string' }, age: { type: 'integer' } }, required: ['name', 'email'] },
        },
        output: { valid: false, errors: ['$.email: is required', '$.age: expected integer but got string'] },
      },
      {
        input: { value: [1, 2, 3], schema: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 5 } },
        output: { valid: true, errors: [] },
      },
    ],
    run: (input) => {
      if (!('value' in input)) fail('"value" is required');
      if (!isPlainObject(input.schema)) fail('"schema" is required and must be an object');
      const errors = validateAgainstSchema(input.value, input.schema);
      return { valid: errors.length === 0, errors };
    },
  },
  {
    id: 'data-csv-to-json',
    name: 'CSV to JSON',
    description: 'Parses CSV text (quoted fields, escaped quotes, CRLF) into an array of row objects, inferring numbers, booleans and empty values. Use it to load spreadsheet exports or report data for analysis.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({
      csv: S('CSV text'), delimiter: S('Field delimiter (single character)', { default: ',' }),
      header: B('First row is a header row', { default: true }), inferTypes: B('Convert numbers/booleans/empty cells', { default: true }),
    }, ['csv']),
    output: O({ columns: A(S('Column'), 'Column names'), rows: A(O(), 'Row objects'), rowCount: I('Number of rows') }),
    examples: [
      {
        input: { csv: 'name,age,active\nAsha,30,true\n"Ravi, K",25,false' },
        output: { columns: ['name', 'age', 'active'], rows: [{ name: 'Asha', age: 30, active: true }, { name: 'Ravi, K', age: 25, active: false }], rowCount: 2 },
      },
      {
        input: { csv: 'a;b\n1;"say ""hi"""', delimiter: ';', inferTypes: false },
        output: { columns: ['a', 'b'], rows: [{ a: '1', b: 'say "hi"' }], rowCount: 1 },
      },
    ],
    run: (input) => {
      const csv = reqString(input, 'csv', { max: 5_000_000 });
      const delimiter = optString(input, 'delimiter', ',');
      if (delimiter.length !== 1 || delimiter === '"') fail('"delimiter" must be a single character other than a quote');
      const header = optBool(input, 'header', true);
      const infer = optBool(input, 'inferTypes', true);
      const table = parseCsv(csv, delimiter);
      if (!table.length) return { columns: [], rows: [], rowCount: 0 };
      const width = Math.max(...table.map((r) => r.length));
      const columns = header
        ? table[0].map((c, i) => c.trim() || `col${i + 1}`)
        : Array.from({ length: width }, (_, i) => `col${i + 1}`);
      const body = header ? table.slice(1) : table;
      const rows = body.map((r) => {
        const o: Record<string, unknown> = {};
        columns.forEach((c, i) => {
          const raw = r[i] ?? '';
          o[c] = infer ? inferValue(raw) : raw;
        });
        return o;
      });
      return { columns, rows, rowCount: rows.length };
    },
  },
  {
    id: 'data-json-to-csv',
    name: 'JSON to CSV',
    description: 'Converts an array of objects into CSV text with proper quoting; columns are the union of keys unless given. Use it to export tool results to spreadsheets or email attachments.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ rows: A(O(), 'Array of objects'), columns: A(S('Column'), 'Optional column order'), delimiter: S('Delimiter', { default: ',' }) }, ['rows']),
    output: O({ csv: S('CSV text'), rowCount: I('Data rows written') }),
    examples: [
      { input: { rows: [{ a: 1, b: 'x,y' }, { a: 2, c: true }] }, output: { csv: 'a,b,c\n1,"x,y",\n2,,true', rowCount: 2 } },
    ],
    run: (input) => {
      const rows = rowsOf(input, 'rows');
      const delimiter = optString(input, 'delimiter', ',');
      if (delimiter.length !== 1) fail('"delimiter" must be a single character');
      let columns: string[];
      if (input.columns !== undefined) {
        columns = reqArray<string>(input, 'columns', { min: 1 });
        if (columns.some((c) => typeof c !== 'string')) fail('"columns" must be an array of strings');
      } else {
        columns = [];
        for (const r of rows) for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
      }
      const lines = [columns.map((c) => csvEscape(c, delimiter)).join(delimiter)];
      for (const r of rows) lines.push(columns.map((c) => csvEscape(r[c], delimiter)).join(delimiter));
      return { csv: lines.join('\n'), rowCount: rows.length };
    },
  },
  {
    id: 'data-json-diff',
    name: 'JSON Diff',
    description: 'Deep-compares two JSON values and lists added, removed and changed paths. Use it to see what changed between two API responses, configs or agent states.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ a: ANY('Original value'), b: ANY('New value') }, ['a', 'b']),
    output: O({ equal: B('True when values are deeply equal'), changes: A(O({ path: S('JSON path'), type: S('added | removed | changed') }), 'Changes') }),
    examples: [
      {
        input: { a: { name: 'a', tags: ['x'], n: 1 }, b: { name: 'b', tags: ['x', 'y'], m: 2 } },
        output: {
          equal: false,
          changes: [
            { path: '$.name', type: 'changed', from: 'a', to: 'b' },
            { path: '$.tags[1]', type: 'added', to: 'y' },
            { path: '$.n', type: 'removed', from: 1 },
            { path: '$.m', type: 'added', to: 2 },
          ],
        },
      },
      { input: { a: { x: [1, { y: 2 }] }, b: { x: [1, { y: 2 }] } }, output: { equal: true, changes: [] } },
    ],
    run: (input) => {
      if (!('a' in input) || !('b' in input)) fail('"a" and "b" are required');
      const changes: Change[] = [];
      diffValues(input.a, input.b, '$', changes);
      return { equal: changes.length === 0, changes };
    },
  },
  {
    id: 'data-json-path-get',
    name: 'JSON Path Get',
    description: 'Reads a value from nested JSON using a dot/bracket path such as "user.roles[1]" or "$.items[0].id". Use it to pull one field out of a large API or tool response.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ data: ANY('JSON to read from'), path: S('Path like a.b[0].c or $.a.b') }, ['data', 'path']),
    output: O({ found: B('Whether the path exists'), value: ANY('Value at the path (null when not found)') }),
    examples: [
      { input: { data: { user: { roles: ['admin', 'dev'] } }, path: 'user.roles[1]' }, output: { found: true, value: 'dev' } },
      { input: { data: { a: 1 }, path: '$.b.c' }, output: { found: false, value: null } },
    ],
    run: (input) => {
      if (!('data' in input)) fail('"data" is required');
      const path = reqString(input, 'path', { max: 1000 });
      let cur: unknown = input.data;
      for (const part of parsePath(path)) {
        if (typeof part === 'number' && Array.isArray(cur) && part < cur.length) cur = cur[part];
        else if (isPlainObject(cur) && String(part) in cur) cur = cur[String(part)];
        else return { found: false, value: null };
      }
      return { found: true, value: cur === undefined ? null : cur };
    },
  },
  {
    id: 'data-flatten-json',
    name: 'Flatten JSON',
    description: 'Flattens nested objects and arrays into a single-level object with dotted keys (a.b.0.c). Use it before writing JSON to CSV, logs or key-value stores.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ data: ANY('Nested object or array'), separator: S('Key separator', { default: '.' }) }, ['data']),
    output: O({ flat: O({}, [], 'Flattened object'), keyCount: I('Number of keys') }),
    examples: [
      { input: { data: { a: { b: 1, c: [2, 3] }, d: null } }, output: { flat: { 'a.b': 1, 'a.c.0': 2, 'a.c.1': 3, d: null }, keyCount: 4 } },
    ],
    run: (input) => {
      if (!('data' in input)) fail('"data" is required');
      if (!isPlainObject(input.data) && !Array.isArray(input.data)) fail('"data" must be an object or array');
      const sep = optString(input, 'separator', '.');
      const flat: Record<string, unknown> = {};
      flatten(input.data, '', sep, flat);
      return { flat, keyCount: Object.keys(flat).length };
    },
  },
  {
    id: 'data-group-by',
    name: 'Group By',
    description: 'Groups rows by a field and returns counts, plus sum and average of an optional numeric field. Use it to aggregate incidents per team, costs per service or orders per status.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ rows: A(O(), 'Rows to group'), key: S('Field to group by'), sumField: S('Optional numeric field to sum/average') }, ['rows', 'key']),
    output: O({ groups: A(O({ key: S('Group value'), count: I('Rows in group') }), 'Groups in first-seen order'), groupCount: I('Number of groups') }),
    examples: [
      {
        input: { rows: [{ team: 'sre', h: 2 }, { team: 'dev', h: 3 }, { team: 'sre', h: 4 }], key: 'team', sumField: 'h' },
        output: { groups: [{ key: 'sre', count: 2, sum: 6, avg: 3 }, { key: 'dev', count: 1, sum: 3, avg: 3 }], groupCount: 2 },
      },
    ],
    run: (input) => {
      const rows = rowsOf(input, 'rows');
      const key = reqString(input, 'key');
      const sumField = input.sumField === undefined ? undefined : reqString(input, 'sumField');
      const groups = new Map<string, { key: string; count: number; sum: number }>();
      for (const r of rows) {
        const raw = r[key];
        const k = raw === undefined || raw === null ? '(none)' : typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
        const g = groups.get(k) ?? { key: k, count: 0, sum: 0 };
        g.count++;
        if (sumField) {
          const v = r[sumField];
          if (typeof v === 'number' && Number.isFinite(v)) g.sum += v;
        }
        groups.set(k, g);
      }
      const out = [...groups.values()].map((g) =>
        sumField ? { key: g.key, count: g.count, sum: round(g.sum, 6), avg: round(g.sum / g.count, 4) } : { key: g.key, count: g.count },
      );
      return { groups: out, groupCount: out.length };
    },
  },
  {
    id: 'data-sort-rows',
    name: 'Sort Rows',
    description: 'Stable-sorts an array of objects by a field (numbers numerically, strings naturally, nulls last). Use it to rank results, e.g. incidents by severity or services by latency.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ rows: A(O(), 'Rows to sort'), by: S('Field to sort by'), order: S('Sort order', { enum: ['asc', 'desc'], default: 'asc' }) }, ['rows', 'by']),
    output: O({ rows: A(O(), 'Sorted rows') }),
    examples: [
      {
        input: { rows: [{ s: 'api', p99: 320 }, { s: 'db', p99: 45 }, { s: 'web', p99: null }, { s: 'auth', p99: 120 }], by: 'p99', order: 'desc' },
        output: { rows: [{ s: 'api', p99: 320 }, { s: 'auth', p99: 120 }, { s: 'db', p99: 45 }, { s: 'web', p99: null }] },
      },
    ],
    run: (input) => {
      const rows = rowsOf(input, 'rows');
      const by = reqString(input, 'by');
      const desc = oneOf(input, 'order', ['asc', 'desc'] as const, 'asc') === 'desc';
      const sorted = rows
        .map((r, i) => ({ r, i }))
        .sort((x, y) => {
          const a = x.r[by];
          const b = y.r[by];
          const an = a === null || a === undefined;
          const bn = b === null || b === undefined;
          if (an || bn) return an && bn ? x.i - y.i : an ? 1 : -1; // nulls always last
          const c = compareValues(a, b);
          return (desc ? -c : c) || x.i - y.i;
        })
        .map((x) => x.r);
      return { rows: sorted };
    },
  },
  {
    id: 'data-dedupe',
    name: 'Deduplicate',
    description: 'Removes duplicate items from an array, comparing whole values or one key of each object, keeping the first occurrence. Use it to clean lists of emails, hosts, alerts or search results.',
    category: 'data', risk: 'low', mode: 'local',
    input: O({ items: A(O(), 'Items (any JSON values)'), key: S('Optional object key to compare on') }, ['items']),
    output: O({ items: A(O(), 'Unique items'), removed: I('How many duplicates were removed') }),
    examples: [
      { input: { items: [1, 2, 2, 3, 1] }, output: { items: [1, 2, 3], removed: 2 } },
      { input: { items: [{ id: 1, v: 'a' }, { id: 1, v: 'b' }, { id: 2, v: 'c' }], key: 'id' }, output: { items: [{ id: 1, v: 'a' }, { id: 2, v: 'c' }], removed: 1 } },
    ],
    run: (input) => {
      const items = reqArray(input, 'items');
      const key = input.key === undefined ? undefined : reqString(input, 'key');
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const it of items) {
        const sig = key ? stableStringify(isPlainObject(it) ? it[key] : undefined) : stableStringify(it);
        if (seen.has(sig)) continue;
        seen.add(sig);
        out.push(it);
      }
      return { items: out, removed: items.length - out.length };
    },
  },
  {
    id: 'data-filter-rows',
    name: 'Filter Rows',
    description: 'Filters an array of objects with a simple condition (eq, ne, gt, gte, lt, lte, contains, startsWith, in, exists). Use it to keep only matching records, e.g. alerts with severity "critical".',
    category: 'data', risk: 'low', mode: 'local',
    input: O({
      rows: A(O(), 'Rows to filter'), field: S('Field name (dot path allowed)'),
      op: S('Operator', { enum: [...FILTER_OPS] }), value: ANY('Value to compare against (array for "in")'),
    }, ['rows', 'field', 'op']),
    output: O({ rows: A(O(), 'Matching rows'), count: I('Matching row count') }),
    examples: [
      {
        input: { rows: [{ sev: 'critical', svc: 'api' }, { sev: 'low', svc: 'db' }, { sev: 'critical', svc: 'web' }], field: 'sev', op: 'eq', value: 'critical' },
        output: { rows: [{ sev: 'critical', svc: 'api' }, { sev: 'critical', svc: 'web' }], count: 2 },
      },
      { input: { rows: [{ m: { cpu: 91 } }, { m: { cpu: 40 } }], field: 'm.cpu', op: 'gte', value: 90 }, output: { rows: [{ m: { cpu: 91 } }], count: 1 } },
    ],
    run: (input) => {
      const rows = rowsOf(input, 'rows');
      const field = reqString(input, 'field');
      const op = oneOf(input, 'op', FILTER_OPS, 'eq');
      const value = input.value;
      if (op !== 'exists' && value === undefined) fail('"value" is required for this operator');
      if (op === 'in' && !Array.isArray(value)) fail('"value" must be an array for the "in" operator');
      const get = (r: Record<string, unknown>) => field.split('.').reduce<unknown>((acc, k) => (isPlainObject(acc) ? acc[k] : undefined), r);
      const test = (v: unknown): boolean => {
        switch (op) {
          case 'eq': return stableStringify(v) === stableStringify(value);
          case 'ne': return stableStringify(v) !== stableStringify(value);
          case 'gt': return v !== undefined && v !== null && compareValues(v, value) > 0;
          case 'gte': return v !== undefined && v !== null && compareValues(v, value) >= 0;
          case 'lt': return v !== undefined && v !== null && compareValues(v, value) < 0;
          case 'lte': return v !== undefined && v !== null && compareValues(v, value) <= 0;
          case 'contains': return Array.isArray(v) ? v.some((x) => stableStringify(x) === stableStringify(value)) : String(v ?? '').toLowerCase().includes(String(value).toLowerCase());
          case 'startsWith': return String(v ?? '').toLowerCase().startsWith(String(value).toLowerCase());
          case 'in': return (value as unknown[]).some((x) => stableStringify(x) === stableStringify(v));
          default: return v !== undefined && v !== null;
        }
      };
      const out = rows.filter((r) => test(get(r)));
      return { rows: out, count: out.length };
    },
  },
];
