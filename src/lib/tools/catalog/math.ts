import type { ToolDef } from '../../../types';
import { A, I, N, O, S, fail, numberArray, oneOf, optNumber, reqNumber, reqString, round, own } from '../util';

// ---------- safe expression evaluator (no eval / Function) ----------
type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

const FUNCS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  sqrt: { min: 1, max: 1, fn: (x) => { if (x < 0) fail('sqrt of a negative number'); return Math.sqrt(x); } },
  abs: { min: 1, max: 1, fn: Math.abs },
  min: { min: 1, max: 100, fn: Math.min },
  max: { min: 1, max: 100, fn: Math.max },
  round: { min: 1, max: 2, fn: (x, d = 0) => round(x, d) },
  floor: { min: 1, max: 1, fn: Math.floor },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  log: { min: 1, max: 2, fn: (x, base) => { if (x <= 0) fail('log of a non-positive number'); return base === undefined ? Math.log(x) : Math.log(x) / Math.log(base); } },
  log10: { min: 1, max: 1, fn: (x) => { if (x <= 0) fail('log10 of a non-positive number'); return Math.log10(x); } },
  ln: { min: 1, max: 1, fn: (x) => { if (x <= 0) fail('ln of a non-positive number'); return Math.log(x); } },
  exp: { min: 1, max: 1, fn: Math.exp },
  sin: { min: 1, max: 1, fn: Math.sin },
  cos: { min: 1, max: 1, fn: Math.cos },
  tan: { min: 1, max: 1, fn: Math.tan },
  pow: { min: 2, max: 2, fn: Math.pow },
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };

function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) { toks.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) { toks.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('+-*/%^(),'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    fail(`Unexpected character '${c}' at position ${i}`);
  }
  return toks;
}

export function evaluateExpression(src: string): number {
  const toks = lex(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === 'op' && peek().v === v;
  const expect = (v: string) => {
    if (!isOp(v)) fail(`Expected '${v}'${peek() ? ` but found '${peek().v}'` : ' at end of expression'}`);
    p++;
  };

  function expr(): number {
    let v = term();
    while (isOp('+') || isOp('-')) {
      const op = toks[p++].v;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }
  function term(): number {
    let v = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = toks[p++].v;
      const r = unary();
      if ((op === '/' || op === '%') && r === 0) fail('Division by zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  }
  function unary(): number {
    if (isOp('-')) { p++; return -unary(); }
    if (isOp('+')) { p++; return unary(); }
    return power();
  }
  function power(): number {
    const base = primary();
    if (isOp('^')) { p++; return Math.pow(base, unary()); }
    return base;
  }
  function primary(): number {
    const tok = peek();
    if (!tok) fail('Unexpected end of expression');
    if (tok.t === 'num') { p++; return tok.v; }
    if (tok.t === 'op' && tok.v === '(') { p++; const v = expr(); expect(')'); return v; }
    if (tok.t === 'id') {
      p++;
      const name = tok.v.toLowerCase();
      if (isOp('(')) {
        const f = own(FUNCS, name);
        if (!f) fail(`Unknown function '${tok.v}'`);
        p++;
        const args: number[] = [];
        if (!isOp(')')) {
          args.push(expr());
          while (isOp(',')) { p++; args.push(expr()); }
        }
        expect(')');
        if (args.length < f.min || args.length > f.max) fail(`${name}() takes ${f.min === f.max ? f.min : `${f.min}-${f.max}`} argument(s)`);
        return f.fn(...args);
      }
      const c = own(CONSTS, name);
      if (c !== undefined) return c;
      fail(`Unknown identifier '${tok.v}'`);
    }
    fail(`Unexpected token '${tok.v}'`);
  }

  if (!toks.length) fail('Expression is empty');
  const v = expr();
  if (p < toks.length) fail(`Unexpected token '${toks[p].v}'`);
  if (!Number.isFinite(v)) fail('Result is not a finite number');
  return v;
}

// ---------- units ----------
const UNITS: Record<string, { cat: string; f: number }> = {
  // length (m)
  mm: { cat: 'length', f: 0.001 }, cm: { cat: 'length', f: 0.01 }, m: { cat: 'length', f: 1 }, km: { cat: 'length', f: 1000 },
  in: { cat: 'length', f: 0.0254 }, ft: { cat: 'length', f: 0.3048 }, yd: { cat: 'length', f: 0.9144 }, mi: { cat: 'length', f: 1609.344 }, nmi: { cat: 'length', f: 1852 },
  // mass (kg)
  mg: { cat: 'mass', f: 1e-6 }, g: { cat: 'mass', f: 0.001 }, kg: { cat: 'mass', f: 1 }, t: { cat: 'mass', f: 1000 },
  oz: { cat: 'mass', f: 0.028349523125 }, lb: { cat: 'mass', f: 0.45359237 },
  // time (s)
  ms: { cat: 'time', f: 0.001 }, s: { cat: 'time', f: 1 }, min: { cat: 'time', f: 60 }, h: { cat: 'time', f: 3600 }, d: { cat: 'time', f: 86400 }, wk: { cat: 'time', f: 604800 },
  // data (bytes)
  bit: { cat: 'data', f: 0.125 }, b: { cat: 'data', f: 1 }, kb: { cat: 'data', f: 1e3 }, mb: { cat: 'data', f: 1e6 }, gb: { cat: 'data', f: 1e9 }, tb: { cat: 'data', f: 1e12 },
  kib: { cat: 'data', f: 1024 }, mib: { cat: 'data', f: 1024 ** 2 }, gib: { cat: 'data', f: 1024 ** 3 }, tib: { cat: 'data', f: 1024 ** 4 },
  // volume (litre)
  ml: { cat: 'volume', f: 0.001 }, l: { cat: 'volume', f: 1 }, gal: { cat: 'volume', f: 3.785411784 }, floz: { cat: 'volume', f: 0.0295735295625 },
  // speed (m/s)
  'm/s': { cat: 'speed', f: 1 }, 'km/h': { cat: 'speed', f: 1 / 3.6 }, mph: { cat: 'speed', f: 0.44704 }, kn: { cat: 'speed', f: 0.514444 },
  // temperature (handled specially)
  c: { cat: 'temperature', f: 1 }, f: { cat: 'temperature', f: 1 }, k: { cat: 'temperature', f: 1 },
};

function toCelsius(v: number, u: string): number {
  return u === 'c' ? v : u === 'f' ? ((v - 32) * 5) / 9 : v - 273.15;
}
function fromCelsius(v: number, u: string): number {
  return u === 'c' ? v : u === 'f' ? (v * 9) / 5 + 32 : v + 273.15;
}

function gcd(a: number, b: number): number {
  a = Math.abs(a); b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';

export const mathTools: ToolDef[] = [
  {
    id: 'math-calculate',
    name: 'Calculator',
    description: 'Safely evaluates an arithmetic expression with + - * / % ^, parentheses, unary minus, constants pi/e and functions sqrt, abs, min, max, round, floor, ceil, log (natural, or log(x, base)), log10, exp, sin, cos, tan, pow. Use it whenever an answer needs exact arithmetic instead of mental math.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ expression: S('Expression, e.g. "(2 + 3) * 4 ^ 2"') }, ['expression']),
    output: O({ expression: S('Expression as given'), result: N('Numeric result (rounded to 15 significant digits)') }),
    examples: [
      { input: { expression: '2 + 3 * 4' }, output: { expression: '2 + 3 * 4', result: 14 } },
      { input: { expression: '(2 + 3) * 4 ^ 2' }, output: { expression: '(2 + 3) * 4 ^ 2', result: 80 } },
      { input: { expression: '-2 ^ 2 + sqrt(16) + max(1, 7, 3)' }, output: { expression: '-2 ^ 2 + sqrt(16) + max(1, 7, 3)', result: 7 } },
      { input: { expression: '0.1 + 0.2' }, output: { expression: '0.1 + 0.2', result: 0.3 } },
      { input: { expression: 'round(10 / 3, 2) + 17 % 5' }, output: { expression: 'round(10 / 3, 2) + 17 % 5', result: 5.33 } },
    ],
    run: (input) => {
      const expression = reqString(input, 'expression', { max: 1000 });
      const v = evaluateExpression(expression);
      return { expression, result: Number.parseFloat(v.toPrecision(15)) };
    },
  },
  {
    id: 'math-stats',
    name: 'Descriptive Statistics',
    description: 'Computes count, sum, mean, median, mode, min, max, range, variance and standard deviation for a list of numbers. Use it to summarize metrics such as latencies, costs or scores.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ values: A(N('Value'), 'Numbers to summarize') }, ['values']),
    output: O({
      count: I('Count'), sum: N('Sum'), mean: N('Mean'), median: N('Median'), mode: A(N('Value'), 'Most frequent value(s)'),
      min: N('Min'), max: N('Max'), range: N('Range'), variance: N('Population variance'), stdDev: N('Population std dev'), sampleStdDev: N('Sample std dev'),
    }),
    examples: [
      {
        input: { values: [2, 4, 4, 4, 5, 5, 7, 9] },
        output: { count: 8, sum: 40, mean: 5, median: 4.5, mode: [4], min: 2, max: 9, range: 7, variance: 4, stdDev: 2, sampleStdDev: 2.1381 },
      },
    ],
    run: (input) => {
      const values = numberArray(input, 'values', { min: 1, max: 1_000_000 });
      const n = values.length;
      const sorted = [...values].sort((a, b) => a - b);
      const sum = values.reduce((a, b) => a + b, 0);
      const mean = sum / n;
      const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
      const freq = new Map<number, number>();
      for (const v of values) freq.set(v, (freq.get(v) ?? 0) + 1);
      const maxF = Math.max(...freq.values());
      const mode = maxF > 1 ? [...freq.entries()].filter(([, f]) => f === maxF).map(([v]) => v).sort((a, b) => a - b) : [];
      const sq = values.reduce((a, v) => a + (v - mean) ** 2, 0);
      return {
        count: n, sum: round(sum, 6), mean: round(mean, 4), median: round(median, 4), mode,
        min: sorted[0], max: sorted[n - 1], range: round(sorted[n - 1] - sorted[0], 6),
        variance: round(sq / n, 4), stdDev: round(Math.sqrt(sq / n), 4), sampleStdDev: n > 1 ? round(Math.sqrt(sq / (n - 1)), 4) : 0,
      };
    },
  },
  {
    id: 'math-percentile',
    name: 'Percentiles',
    description: 'Calculates percentiles (default p50, p90, p95, p99) with linear interpolation. Use it for latency SLOs, response-time reports or score cut-offs.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ values: A(N('Value'), 'Numbers'), percentiles: A(N('Percentile 0..100'), 'Percentiles to compute', { default: [50, 90, 95, 99] }) }, ['values']),
    output: O({ percentiles: O({}, [], 'Map like { p50: 12, p99: 80 }'), count: I('Number of values') }),
    examples: [
      { input: { values: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], percentiles: [50, 90] }, output: { percentiles: { p50: 5.5, p90: 9.1 }, count: 10 } },
      { input: { values: [120, 80, 95, 300, 110] }, output: { percentiles: { p50: 110, p90: 228, p95: 264, p99: 292.8 }, count: 5 } },
    ],
    run: (input) => {
      const values = numberArray(input, 'values', { min: 1, max: 1_000_000 });
      const ps = input.percentiles === undefined ? [50, 90, 95, 99] : numberArray(input, 'percentiles', { min: 1, max: 50 });
      const sorted = [...values].sort((a, b) => a - b);
      const out: Record<string, number> = {};
      for (const p of ps) {
        if (p < 0 || p > 100) fail('percentiles must be between 0 and 100');
        out[`p${p}`] = round(percentile(sorted, p), 4);
      }
      return { percentiles: out, count: values.length };
    },
  },
  {
    id: 'math-unit-convert',
    name: 'Unit Converter',
    description: 'Converts between units of length, mass, time, data size (kb/kib...), volume, speed and temperature (c/f/k). Use it whenever a value must be expressed in different units.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ value: N('Value to convert'), from: S('Source unit, e.g. km, lb, gib, f'), to: S('Target unit') }, ['value', 'from', 'to']),
    output: O({ value: N('Converted value (6 decimals)'), from: S('Source unit'), to: S('Target unit'), category: S('Unit category') }),
    examples: [
      { input: { value: 10, from: 'km', to: 'mi' }, output: { value: 6.213712, from: 'km', to: 'mi', category: 'length' } },
      { input: { value: 100, from: 'C', to: 'F' }, output: { value: 212, from: 'c', to: 'f', category: 'temperature' } },
      { input: { value: 2, from: 'GiB', to: 'MB' }, output: { value: 2147.483648, from: 'gib', to: 'mb', category: 'data' } },
    ],
    run: (input) => {
      const value = reqNumber(input, 'value');
      const from = reqString(input, 'from').trim().toLowerCase();
      const to = reqString(input, 'to').trim().toLowerCase();
      const a = own(UNITS, from);
      const b = own(UNITS, to);
      if (!a) fail(`Unknown unit "${from}". Known: ${Object.keys(UNITS).join(', ')}`);
      if (!b) fail(`Unknown unit "${to}". Known: ${Object.keys(UNITS).join(', ')}`);
      if (a.cat !== b.cat) fail(`Cannot convert ${a.cat} (${from}) to ${b.cat} (${to})`);
      const out = a.cat === 'temperature' ? fromCelsius(toCelsius(value, from), to) : (value * a.f) / b.f;
      return { value: round(out, 6), from, to, category: a.cat };
    },
  },
  {
    id: 'math-percent-change',
    name: 'Percent Change',
    description: 'Computes absolute and percentage change between two values. Use it for week-over-week metrics, price changes or growth rates.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ from: N('Old value'), to: N('New value') }, ['from', 'to']),
    output: O({ change: N('to - from'), percentChange: N('Percent change'), direction: S('up | down | flat') }),
    examples: [
      { input: { from: 80, to: 100 }, output: { change: 20, percentChange: 25, direction: 'up' } },
      { input: { from: 250, to: 200 }, output: { change: -50, percentChange: -20, direction: 'down' } },
    ],
    run: (input) => {
      const from = reqNumber(input, 'from');
      const to = reqNumber(input, 'to');
      if (from === 0) fail('"from" must not be 0 (percent change is undefined)');
      const change = to - from;
      return { change: round(change, 6), percentChange: round((change / Math.abs(from)) * 100, 4), direction: change > 0 ? 'up' : change < 0 ? 'down' : 'flat' };
    },
  },
  {
    id: 'math-round',
    name: 'Round Number',
    description: 'Rounds a number to N decimals using round-half-up, floor, ceil or banker\'s rounding, without float artefacts. Use it before presenting money or measurements.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ value: N('Number'), decimals: I('Decimal places (0-12)', { default: 0 }), mode: S('Rounding mode', { enum: ['round', 'floor', 'ceil', 'bankers'], default: 'round' }) }, ['value']),
    output: O({ result: N('Rounded number') }),
    examples: [
      { input: { value: 2.345, decimals: 2 }, output: { result: 2.35 } },
      { input: { value: 2.5, mode: 'bankers' }, output: { result: 2 } },
      { input: { value: 3.5, mode: 'bankers' }, output: { result: 4 } },
      { input: { value: 1.239, decimals: 2, mode: 'floor' }, output: { result: 1.23 } },
    ],
    run: (input) => {
      const value = reqNumber(input, 'value');
      const d = optNumber(input, 'decimals', 0, { min: 0, max: 12, integer: true });
      const mode = oneOf(input, 'mode', ['round', 'floor', 'ceil', 'bankers'] as const, 'round');
      const scaled = Number.parseFloat((value * 10 ** d).toPrecision(15));
      let r: number;
      if (mode === 'round') return { result: round(value, d) };
      if (mode === 'floor') r = Math.floor(scaled);
      else if (mode === 'ceil') r = Math.ceil(scaled);
      else {
        const fl = Math.floor(scaled);
        const diff = scaled - fl;
        r = diff > 0.5 ? fl + 1 : diff < 0.5 ? fl : fl % 2 === 0 ? fl : fl + 1;
      }
      return { result: Number.parseFloat((r / 10 ** d).toPrecision(15)) };
    },
  },
  {
    id: 'math-gcd-lcm',
    name: 'GCD & LCM',
    description: 'Finds the greatest common divisor and least common multiple of a list of integers. Use it for scheduling cycles, ratio simplification or batch sizing.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ numbers: A(I('Integer'), 'At least two integers') }, ['numbers']),
    output: O({ gcd: I('Greatest common divisor'), lcm: I('Least common multiple') }),
    examples: [{ input: { numbers: [12, 18, 24] }, output: { gcd: 6, lcm: 72 } }],
    run: (input) => {
      const nums = numberArray(input, 'numbers', { min: 2, max: 1000 });
      if (nums.some((n) => !Number.isInteger(n))) fail('"numbers" must all be integers');
      const g = nums.reduce((a, b) => gcd(a, b));
      const l = nums.reduce((a, b) => (a === 0 || b === 0 ? 0 : Math.abs(a * b) / gcd(a, b)));
      if (!Number.isSafeInteger(l)) fail('LCM exceeds the safe integer range');
      return { gcd: g, lcm: l };
    },
  },
  {
    id: 'math-base-convert',
    name: 'Number Base Convert',
    description: 'Converts an integer between bases 2–36 (binary, octal, decimal, hex, ...) using arbitrary precision. Use it for bit masks, permissions, hex IDs or color values.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ value: S('Number as a string, e.g. "ff"'), fromBase: I('Source base 2-36'), toBase: I('Target base 2-36') }, ['value', 'fromBase', 'toBase']),
    output: O({ value: S('Converted value'), decimal: S('Decimal value as a string') }),
    examples: [
      { input: { value: 'ff', fromBase: 16, toBase: 2 }, output: { value: '11111111', decimal: '255' } },
      { input: { value: '755', fromBase: 8, toBase: 10 }, output: { value: '493', decimal: '493' } },
      { input: { value: '-42', fromBase: 10, toBase: 16 }, output: { value: '-2a', decimal: '-42' } },
    ],
    run: (input) => {
      const raw = reqString(input, 'value', { max: 1000 }).trim().toLowerCase();
      const fromBase = reqNumber(input, 'fromBase', { min: 2, max: 36, integer: true });
      const toBase = reqNumber(input, 'toBase', { min: 2, max: 36, integer: true });
      const neg = raw.startsWith('-');
      const digits = (neg ? raw.slice(1) : raw).replace(/^0[xbo]/, '');
      if (!digits) fail('"value" has no digits');
      let n = 0n;
      for (const ch of digits) {
        const d = DIGITS.indexOf(ch);
        if (d < 0 || d >= fromBase) fail(`Invalid digit '${ch}' for base ${fromBase}`);
        n = n * BigInt(fromBase) + BigInt(d);
      }
      const sign = neg && n !== 0n ? '-' : '';
      return { value: sign + n.toString(toBase), decimal: sign + n.toString(10) };
    },
  },
  {
    id: 'math-prime-factors',
    name: 'Prime Factorization',
    description: 'Checks whether an integer is prime and returns its prime factors. Use it for number-theory questions, hashing table sizes or validating puzzle answers.',
    category: 'math', risk: 'low', mode: 'local',
    input: O({ n: I('Integer from 2 to 1e12') }, ['n']),
    output: O({ n: I('Input'), isPrime: { type: 'boolean', description: 'True if prime' }, factors: A(I('Prime'), 'Prime factors in ascending order') }),
    examples: [
      { input: { n: 360 }, output: { n: 360, isPrime: false, factors: [2, 2, 2, 3, 3, 5] } },
      { input: { n: 97 }, output: { n: 97, isPrime: true, factors: [97] } },
    ],
    run: (input) => {
      const n = reqNumber(input, 'n', { min: 2, max: 1e12, integer: true });
      const factors: number[] = [];
      let m = n;
      for (let p = 2; p * p <= m; p += p === 2 ? 1 : 2) {
        while (m % p === 0) { factors.push(p); m /= p; }
      }
      if (m > 1) factors.push(m);
      return { n, isPrime: factors.length === 1, factors };
    },
  },
];
