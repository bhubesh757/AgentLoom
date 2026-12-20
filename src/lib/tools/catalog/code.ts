import type { ToolDef } from '../../../types';
import { A, B, I, N, O, S, base64ToUtf8, fail, isPlainObject, oneOf, optBool, optNumber, optString, reqString, round, utf8ToBase64 } from '../util';

type SemVer = { major: number; minor: number; patch: number; pre: (string | number)[] };

function parseSemver(v: string, key: string): SemVer {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(v.trim());
  if (!m) fail(`"${key}" is not a valid semantic version: ${v}`);
  return {
    major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((x) => (/^\d+$/.test(x) ? Number(x) : x)) : [],
  };
}

function comparePre(a: (string | number)[], b: (string | number)[]): number {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] === b[i]) continue;
    if (typeof a[i] === 'number' && typeof b[i] === 'number') return (a[i] as number) < (b[i] as number) ? -1 : 1;
    if (typeof a[i] === 'number') return -1;
    if (typeof b[i] === 'number') return 1;
    return String(a[i]) < String(b[i]) ? -1 : 1;
  }
  return 0;
}

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (isPlainObject(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeysDeep(v[k])]));
  return v;
}

const LANG_RULES: Record<string, RegExp[]> = {
  python: [/^\s*def \w+\(.*\):/m, /^\s*(?:from \w[\w.]* )?import \w/m, /\bself\b/, /\belif\b/, /^\s*print\(/m, /:\s*$/m, /\bNone\b|\bTrue\b|\bFalse\b/],
  javascript: [/\bconst \w+\s*=/, /\blet \w+\s*=/, /=>/, /\bfunction\s*\w*\s*\(/, /console\.log\(/, /\brequire\(/, /===|!==/],
  typescript: [/\binterface \w+\s*\{/, /:\s*(?:string|number|boolean|unknown|any)\b/, /\bimport type\b/, /\btype \w+\s*=/, /<\w+>\(/, /\bas const\b/],
  java: [/\bpublic (?:static )?(?:class|void|final)\b/, /System\.out\.println/, /\bprivate \w+ \w+;/, /@Override/, /\bnew \w+\(.*\);/],
  go: [/^package \w+/m, /\bfunc (?:\(\w+ \*?\w+\) )?\w+\(/, /:=/, /\bfmt\.\w+\(/, /\berr != nil\b/],
  rust: [/\bfn \w+\(/, /\blet mut\b/, /\bimpl\b/, /println!\(/, /::\w+/, /->\s*\w+/, /\bpub fn\b/],
  sql: [/\bSELECT\b[\s\S]+\bFROM\b/i, /\bINSERT INTO\b/i, /\bUPDATE \w+ SET\b/i, /\bWHERE\b/i, /\bCREATE TABLE\b/i, /\bJOIN\b/i],
  bash: [/^#!\/bin\/(?:ba)?sh/m, /^\s*echo\s/m, /\$\{?\w+\}?/, /\bfi\b/, /\bthen\b/, /^\s*export \w+=/m],
  powershell: [/\b(?:Get|Set|New|Remove|Write|Invoke)-\w+/, /\$_\b/, /\bparam\s*\(/i, /-eq\b|-ne\b|-gt\b/, /Write-Host/],
  html: [/<!DOCTYPE html>/i, /<html\b/i, /<\/?(?:div|span|body|head|p)\b/i],
  css: [/^[\s\w.#:,-]+\{[^}]*:[^}]*;[^}]*\}/m, /\b(?:color|margin|padding|display)\s*:/],
  yaml: [/^\w[\w-]*:\s*\S/m, /^\s+-\s+\w/m, /^---\s*$/m],
};

export const codeTools: ToolDef[] = [
  {
    id: 'code-regex-test',
    name: 'Regex Test',
    description: 'Runs a regular expression against text and returns every match with its index, capture groups and named groups. Use it to test a pattern before using it in code, or to extract values from logs.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ pattern: S('Regex source without slashes'), flags: S('Flags from gimsuy (g is always added)', { default: 'g' }), text: S('Text to search') }, ['pattern', 'text']),
    output: O({ count: I('Number of matches'), matches: A(O({ match: S('Matched text'), index: I('Start index'), captures: A(S('Group'), 'Numbered groups') }), 'Matches (max 1000)') }),
    examples: [
      {
        input: { pattern: '(\\w+)@(\\w+)\\.com', text: 'a@b.com and c@d.com' },
        output: { count: 2, matches: [{ match: 'a@b.com', index: 0, captures: ['a', 'b'], groups: null }, { match: 'c@d.com', index: 12, captures: ['c', 'd'], groups: null }] },
      },
      {
        input: { pattern: '(?<level>ERROR|WARN)', flags: 'i', text: 'warn: x; error: y' },
        output: { count: 2, matches: [{ match: 'warn', index: 0, captures: ['warn'], groups: { level: 'warn' } }, { match: 'error', index: 9, captures: ['error'], groups: { level: 'error' } }] },
      },
    ],
    run: (input) => {
      const pattern = reqString(input, 'pattern', { max: 1000 });
      const text = reqString(input, 'text', { allowEmpty: true, max: 1_000_000 });
      const flags = optString(input, 'flags', 'g');
      if (!/^[gimsuy]*$/.test(flags)) fail('"flags" may only contain g, i, m, s, u, y');
      let re: RegExp;
      try {
        re = new RegExp(pattern, flags.includes('g') ? flags : flags + 'g');
      } catch (e) {
        fail(`Invalid regular expression: ${(e as Error).message}`);
      }
      const matches: { match: string; index: number; captures: (string | null)[]; groups: Record<string, string> | null }[] = [];
      for (const m of text.matchAll(re)) {
        matches.push({ match: m[0], index: m.index ?? 0, captures: m.slice(1).map((c) => c ?? null), groups: m.groups ? { ...m.groups } : null });
        if (matches.length >= 1000) break;
      }
      return { count: matches.length, matches };
    },
  },
  {
    id: 'code-base64-encode',
    name: 'Base64 Encode',
    description: 'Encodes UTF-8 text as Base64 (standard or URL-safe). Use it to build Basic-auth headers, data URIs or payloads that must be ASCII-safe.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ text: S('Text to encode'), urlSafe: B('Use base64url alphabet without padding', { default: false }) }, ['text']),
    output: O({ base64: S('Encoded text') }),
    examples: [
      { input: { text: 'hello world' }, output: { base64: 'aGVsbG8gd29ybGQ=' } },
      { input: { text: 'naïve ₹100?', urlSafe: true }, output: { base64: 'bmHDr3ZlIOKCuTEwMD8' } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: 5_000_000 });
      let b64 = utf8ToBase64(text);
      if (optBool(input, 'urlSafe', false)) b64 = b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return { base64: b64 };
    },
  },
  {
    id: 'code-base64-decode',
    name: 'Base64 Decode',
    description: 'Decodes Base64 or base64url (padding optional) back to UTF-8 text. Use it to read encoded tokens, headers, Kubernetes secrets or email parts.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ data: S('Base64 or base64url text') }, ['data']),
    output: O({ text: S('Decoded UTF-8 text') }),
    examples: [
      { input: { data: 'aGVsbG8gd29ybGQ=' }, output: { text: 'hello world' } },
      { input: { data: 'bmHDr3ZlIOKCuTEwMD8' }, output: { text: 'naïve ₹100?' } },
    ],
    run: (input) => ({ text: base64ToUtf8(reqString(input, 'data', { max: 7_000_000 })) }),
  },
  {
    id: 'code-json-format',
    name: 'JSON Format',
    description: 'Parses a JSON string and returns it pretty-printed and minified, optionally with sorted keys; reports a clear error if invalid. Use it to clean up or validate JSON from APIs, logs or LLM output.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ json: S('JSON text'), indent: I('Spaces of indentation (0-8)', { default: 2 }), sortKeys: B('Sort object keys recursively', { default: false }) }, ['json']),
    output: O({ formatted: S('Pretty JSON'), minified: S('Minified JSON'), type: S('Top-level JSON type') }),
    examples: [
      { input: { json: '{"b":1,"a":[1,2]}', sortKeys: true }, output: { formatted: '{\n  "a": [\n    1,\n    2\n  ],\n  "b": 1\n}', minified: '{"a":[1,2],"b":1}', type: 'object' } },
    ],
    run: (input) => {
      const src = reqString(input, 'json', { max: 5_000_000 });
      const indent = optNumber(input, 'indent', 2, { min: 0, max: 8, integer: true });
      let v: unknown;
      try { v = JSON.parse(src); } catch (e) { fail(`Invalid JSON: ${(e as Error).message}`); }
      if (optBool(input, 'sortKeys', false)) v = sortKeysDeep(v);
      return { formatted: JSON.stringify(v, null, indent), minified: JSON.stringify(v), type: v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v };
    },
  },
  {
    id: 'code-semver-compare',
    name: 'SemVer Compare',
    description: 'Compares two semantic versions (with pre-release precedence) and tells which is newer and what kind of change it is. Use it to check upgrade paths or dependency constraints.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ a: S('First version, e.g. 1.2.3'), b: S('Second version') }, ['a', 'b']),
    output: O({ result: I('-1 if a<b, 0 if equal, 1 if a>b'), relation: S('lt | eq | gt'), diff: S('major | minor | patch | prerelease | none') }),
    examples: [
      { input: { a: '1.2.3', b: '1.10.0' }, output: { result: -1, relation: 'lt', diff: 'minor' } },
      { input: { a: '2.0.0', b: '2.0.0-rc.1' }, output: { result: 1, relation: 'gt', diff: 'prerelease' } },
      { input: { a: 'v3.1.4+build.7', b: '3.1.4' }, output: { result: 0, relation: 'eq', diff: 'none' } },
    ],
    run: (input) => {
      const a = parseSemver(reqString(input, 'a'), 'a');
      const b = parseSemver(reqString(input, 'b'), 'b');
      let result = 0;
      let diff = 'none';
      for (const k of ['major', 'minor', 'patch'] as const) {
        if (a[k] !== b[k]) { result = a[k] < b[k] ? -1 : 1; diff = k; break; }
      }
      if (result === 0) {
        result = comparePre(a.pre, b.pre);
        if (result !== 0) diff = 'prerelease';
      }
      return { result, relation: result < 0 ? 'lt' : result > 0 ? 'gt' : 'eq', diff };
    },
  },
  {
    id: 'code-semver-bump',
    name: 'SemVer Bump',
    description: 'Computes the next semantic version for a major, minor, patch or pre-release bump. Use it when preparing a release or changelog.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ version: S('Current version'), release: S('Bump type', { enum: ['major', 'minor', 'patch', 'prerelease'] }), preid: S('Pre-release id', { default: 'rc' }) }, ['version', 'release']),
    output: O({ version: S('Next version'), previous: S('Input version (normalized)') }),
    examples: [
      { input: { version: '1.2.3', release: 'minor' }, output: { version: '1.3.0', previous: '1.2.3' } },
      { input: { version: '1.2.3', release: 'prerelease' }, output: { version: '1.2.4-rc.0', previous: '1.2.3' } },
      { input: { version: '1.2.4-rc.0', release: 'prerelease' }, output: { version: '1.2.4-rc.1', previous: '1.2.4-rc.0' } },
      { input: { version: '2.0.0-beta.3', release: 'major' }, output: { version: '2.0.0', previous: '2.0.0-beta.3' } },
    ],
    run: (input) => {
      const v = parseSemver(reqString(input, 'version'), 'version');
      const release = oneOf(input, 'release', ['major', 'minor', 'patch', 'prerelease'] as const, 'patch');
      const preid = optString(input, 'preid', 'rc');
      if (!/^[0-9A-Za-z-]+$/.test(preid)) fail('"preid" may only contain letters, digits and hyphens');
      const fmt = (x: SemVer) => `${x.major}.${x.minor}.${x.patch}${x.pre.length ? `-${x.pre.join('.')}` : ''}`;
      const previous = fmt(v);
      const n: SemVer = { ...v, pre: [] };
      const isPre = v.pre.length > 0;
      if (release === 'major') { if (!(isPre && v.minor === 0 && v.patch === 0)) n.major++; n.minor = 0; n.patch = 0; }
      else if (release === 'minor') { if (!(isPre && v.patch === 0)) n.minor++; n.patch = 0; }
      else if (release === 'patch') { if (!isPre) n.patch++; }
      else if (isPre) {
        const pre = [...v.pre];
        const last = pre[pre.length - 1];
        if (typeof last === 'number') pre[pre.length - 1] = last + 1;
        else pre.push(0);
        n.pre = pre;
      } else { n.patch++; n.pre = [preid, 0]; }
      return { version: fmt(n), previous };
    },
  },
  {
    id: 'code-url-encode',
    name: 'URL Encode / Decode',
    description: 'Percent-encodes or decodes text for use in URLs (component or full-URI mode). Use it when placing user input into query strings or reading encoded parameters.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ text: S('Text to process'), mode: S('encode or decode', { enum: ['encode', 'decode'], default: 'encode' }), component: B('Component mode (encodes / ? & =)', { default: true }) }, ['text']),
    output: O({ result: S('Encoded or decoded text') }),
    examples: [
      { input: { text: 'a b&c=d/é' }, output: { result: 'a%20b%26c%3Dd%2F%C3%A9' } },
      { input: { text: 'a%20b%26c', mode: 'decode' }, output: { result: 'a b&c' } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: 1_000_000 });
      const mode = oneOf(input, 'mode', ['encode', 'decode'] as const, 'encode');
      const component = optBool(input, 'component', true);
      try {
        if (mode === 'encode') return { result: component ? encodeURIComponent(text) : encodeURI(text) };
        return { result: component ? decodeURIComponent(text.replace(/\+/g, ' ')) : decodeURI(text) };
      } catch {
        fail(`Cannot ${mode} text: malformed percent-encoding`);
      }
    },
  },
  {
    id: 'code-complexity-estimate',
    name: 'Code Complexity Estimate',
    description: 'Estimates size and cyclomatic complexity of a code snippet (branches, loops, boolean operators) and rates it. Use it in code reviews to flag functions that need splitting or more tests.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ code: S('Source code') }, ['code']),
    output: O({
      lines: I('Total lines'), codeLines: I('Non-blank, non-comment lines'), commentLines: I('Comment lines'), blankLines: I('Blank lines'),
      functions: I('Function definitions found'), cyclomatic: I('Estimated cyclomatic complexity'), rating: S('low | moderate | high | very high'),
    }),
    examples: [
      {
        input: { code: '// check value\nfunction f(x) {\n  if (x > 0 && x < 10) {\n    return 1;\n  }\n\n  for (const i of [1, 2]) { console.log(i); }\n  return x ? 2 : 3;\n}' },
        output: { lines: 9, codeLines: 7, commentLines: 1, blankLines: 1, functions: 1, cyclomatic: 5, rating: 'low' },
      },
    ],
    run: (input) => {
      const code = reqString(input, 'code', { max: 1_000_000 });
      const lines = code.split('\n');
      let blank = 0;
      let comment = 0;
      let inBlock = false;
      for (const l of lines) {
        const t = l.trim();
        if (inBlock) { comment++; if (t.includes('*/')) inBlock = false; continue; }
        if (!t) blank++;
        else if (/^(\/\/|#(?!!)|--|;|')/.test(t)) comment++;
        else if (t.startsWith('/*')) { comment++; if (!t.includes('*/')) inBlock = true; }
      }
      const stripped = code
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '')
        .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
      const count = (re: RegExp) => (stripped.match(re) ?? []).length;
      const decisions = count(/\b(?:if|elif|for|foreach|while|case|catch|except|when)\b/g) + count(/&&|\|\||\band\b|\bor\b/g) + count(/\s\?\s/g);
      const functions = count(/\bfunction\b|\bdef \w+|\bfunc \w+|\bfn \w+|=>/g);
      const cyclomatic = 1 + decisions;
      return {
        lines: lines.length, codeLines: lines.length - blank - comment, commentLines: comment, blankLines: blank, functions, cyclomatic,
        rating: cyclomatic <= 5 ? 'low' : cyclomatic <= 10 ? 'moderate' : cyclomatic <= 20 ? 'high' : 'very high',
      };
    },
  },
  {
    id: 'code-detect-language',
    name: 'Detect Programming Language',
    description: 'Guesses the programming or config language of a snippet (Python, JavaScript, TypeScript, Java, Go, Rust, SQL, Bash, PowerShell, HTML, CSS, YAML, JSON) from syntax cues. Use it to pick a formatter, linter or syntax highlighter.',
    category: 'code', risk: 'low', mode: 'local',
    input: O({ code: S('Code snippet') }, ['code']),
    output: O({ language: S('Best guess or "unknown"'), confidence: N('0..1'), candidates: A(O({ language: S('Language'), score: I('Matched cues') }), 'Top candidates') }),
    examples: [
      {
        input: { code: 'def add(a, b):\n    return a + b\n\nprint(add(1, 2))' },
        output: { language: 'python', confidence: 0.81, candidates: [{ language: 'python', score: 3 }] },
      },
      { input: { code: '{"name": "agentloom", "version": 1}' }, output: { language: 'json', confidence: 1, candidates: [{ language: 'json', score: 10 }] } },
    ],
    run: (input) => {
      const code = reqString(input, 'code', { max: 500_000 });
      const t = code.trim();
      if (/^[[{]/.test(t)) {
        try { JSON.parse(t); return { language: 'json', confidence: 1, candidates: [{ language: 'json', score: 10 }] }; } catch { /* not JSON */ }
      }
      const scores = Object.entries(LANG_RULES)
        .map(([language, rules]) => ({ language, score: rules.filter((r) => r.test(code)).length }))
        .filter((s) => s.score > 0)
        .sort((a, b) => b.score - a.score);
      if (scores.length > 1 && scores[0].language === 'javascript' && scores.some((s) => s.language === 'typescript' && s.score >= 1)) {
        const ts = scores.find((s) => s.language === 'typescript')!;
        ts.score += scores[0].score;
        scores.sort((a, b) => b.score - a.score);
      }
      if (!scores.length) return { language: 'unknown', confidence: 0, candidates: [] };
      const total = scores.reduce((a, s) => a + s.score, 0);
      const best = scores[0];
      const coverage = best.score / LANG_RULES[best.language].length;
      return { language: best.language, confidence: round(Math.min(1, (best.score / total) * 0.5 + coverage * 0.5 + 0.1), 2), candidates: scores.slice(0, 3) };
    },
  },
];
