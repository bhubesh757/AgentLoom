/**
 * Shared helpers for the AgentLoom tool catalog.
 * Browser-safe: no Node APIs.
 */
import type { JSONSchema } from '../../types';

// ---------- schema builders ----------
export const S = (description: string, extra: Partial<JSONSchema> = {}): JSONSchema => ({ type: 'string', description, ...extra });
export const N = (description: string, extra: Partial<JSONSchema> = {}): JSONSchema => ({ type: 'number', description, ...extra });
export const I = (description: string, extra: Partial<JSONSchema> = {}): JSONSchema => ({ type: 'integer', description, ...extra });
export const B = (description: string, extra: Partial<JSONSchema> = {}): JSONSchema => ({ type: 'boolean', description, ...extra });
export const A = (items: JSONSchema, description: string, extra: Partial<JSONSchema> = {}): JSONSchema => ({ type: 'array', items, description, ...extra });
export const O = (properties: Record<string, JSONSchema> = {}, required: string[] = [], description?: string): JSONSchema => {
  const s: JSONSchema = { type: 'object', properties, required };
  if (description) s.description = description;
  return s;
};
/** An "any JSON value" slot. Typed as object; runTool does not type-check object slots. */
export const ANY = (description: string): JSONSchema => ({ type: 'object', description: `Any JSON value. ${description}` });

// ---------- input validation ----------
export function fail(message: string): never {
  throw new Error(message);
}

type In = Record<string, unknown>;

export function reqString(input: In, key: string, opts: { allowEmpty?: boolean; max?: number } = {}): string {
  const v = input[key];
  if (typeof v !== 'string') fail(`"${key}" is required and must be a string`);
  if (!opts.allowEmpty && v.trim() === '') fail(`"${key}" must not be empty`);
  if (opts.max !== undefined && v.length > opts.max) fail(`"${key}" is too long (max ${opts.max} characters)`);
  return v;
}

export function optString(input: In, key: string, def: string): string {
  const v = input[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'string') fail(`"${key}" must be a string`);
  return v;
}

export function reqNumber(input: In, key: string, opts: { min?: number; max?: number; integer?: boolean } = {}): number {
  const v = input[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`"${key}" is required and must be a finite number`);
  return checkNum(key, v, opts);
}

export function optNumber(input: In, key: string, def: number, opts: { min?: number; max?: number; integer?: boolean } = {}): number {
  const v = input[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`"${key}" must be a finite number`);
  return checkNum(key, v, opts);
}

function checkNum(key: string, v: number, opts: { min?: number; max?: number; integer?: boolean }): number {
  if (opts.integer && !Number.isInteger(v)) fail(`"${key}" must be an integer`);
  if (opts.min !== undefined && v < opts.min) fail(`"${key}" must be >= ${opts.min}`);
  if (opts.max !== undefined && v > opts.max) fail(`"${key}" must be <= ${opts.max}`);
  return v;
}

export function optBool(input: In, key: string, def: boolean): boolean {
  const v = input[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') fail(`"${key}" must be a boolean`);
  return v;
}

export function reqArray<T = unknown>(input: In, key: string, opts: { min?: number; max?: number } = {}): T[] {
  const v = input[key];
  if (!Array.isArray(v)) fail(`"${key}" is required and must be an array`);
  if (opts.min !== undefined && v.length < opts.min) fail(`"${key}" must contain at least ${opts.min} item(s)`);
  if (opts.max !== undefined && v.length > opts.max) fail(`"${key}" must contain at most ${opts.max} items`);
  return v as T[];
}

export function numberArray(input: In, key: string, opts: { min?: number; max?: number } = {}): number[] {
  const arr = reqArray(input, key, opts);
  arr.forEach((x, i) => {
    if (typeof x !== 'number' || !Number.isFinite(x)) fail(`"${key}[${i}]" must be a finite number`);
  });
  return arr as number[];
}

export function oneOf<T extends string>(input: In, key: string, allowed: readonly T[], def: T): T {
  const v = input[key];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    fail(`"${key}" must be one of: ${allowed.join(', ')}`);
  }
  return v as T;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function reqObject(input: In, key: string): Record<string, unknown> {
  const v = input[key];
  if (!isPlainObject(v)) fail(`"${key}" is required and must be an object`);
  return v;
}

export function rowsOf(input: In, key: string): Record<string, unknown>[] {
  const rows = reqArray(input, key);
  rows.forEach((r, i) => {
    if (!isPlainObject(r)) fail(`"${key}[${i}]" must be an object`);
  });
  return rows as Record<string, unknown>[];
}

// ---------- numbers ----------
/** Round half away from zero to `d` decimals, robust against binary float artefacts (1.005 -> 1.01). */
export function round(n: number, d = 2): number {
  if (!Number.isFinite(n)) return n;
  const s = String(n);
  if (s.includes('e')) return Math.round(n * 10 ** d) / 10 ** d;
  const sign = n < 0 ? -1 : 1;
  const r = Number(Math.round(Number(`${Math.abs(n)}e${d}`)) + `e-${d}`);
  return sign * r === 0 ? 0 : sign * r;
}

// ---------- deterministic hashing ----------
/** 32-bit FNV-1a hash of a string (unsigned). */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function hashHex(str: string, len = 8): string {
  let out = '';
  let seed = str;
  while (out.length < len) {
    const h = fnv1a(seed);
    out += h.toString(16).padStart(8, '0');
    seed = seed + '#' + h;
  }
  return out.slice(0, len);
}

/** Small seeded PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededRandom(seed: string): () => number {
  return mulberry32(fnv1a(seed));
}

// ---------- text ----------
export const STOPWORDS = new Set(
  (
    'a about above after again against all am an and any are as at be because been before being below between both but by ' +
    'can could did do does doing down during each few for from further had has have having he her here hers herself him ' +
    'himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other ' +
    'our ours ourselves out over own same she should so some such than that the their theirs them themselves then there ' +
    'these they this those through to too under until up very was we were what when where which while who whom why will ' +
    'with would you your yours yourself yourselves also may might must shall us via per etc yet within without upon'
  ).split(' '),
);

/** Lower-cased word tokens (unicode letters/digits, inner apostrophes allowed). */
export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) ?? []).map((w) => w.replace(/’/g, "'"));
}

/** Split text into sentences (simple punctuation heuristic). */
export function splitSentences(text: string): string[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return [];
  const parts = flat.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) ?? [flat];
  return parts.map((s) => s.trim()).filter(Boolean);
}

export function isEmail(s: string): boolean {
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s);
}

export function parseDate(value: unknown, key: string): Date {
  if (typeof value !== 'string' && typeof value !== 'number') fail(`"${key}" is required and must be an ISO date string`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) fail(`"${key}" is not a valid date: ${String(value)}`);
  return d;
}

export function parseHttpUrl(value: unknown, key = 'url'): URL {
  if (typeof value !== 'string' || !value.trim()) fail(`"${key}" is required and must be a URL string`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    fail(`"${key}" is not a valid URL: ${value}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail(`"${key}" must use http or https`);
  return u;
}

/** Stable JSON stringify with sorted object keys. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (isPlainObject(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export function pad(n: number, len = 2): string {
  return String(n).padStart(len, '0');
}

/** UTF-8 string -> base64 (browser-safe). */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** base64 or base64url -> UTF-8 string. */
export function base64ToUtf8(data: string): string {
  let s = data.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) fail('Input is not valid base64');
  while (s.length % 4 !== 0) s += '=';
  let bin: string;
  try {
    bin = atob(s);
  } catch {
    fail('Input is not valid base64');
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function gcdInt(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Own-property lookup: never returns inherited members like "constructor" or "__proto__". */
export function own<T>(obj: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}
