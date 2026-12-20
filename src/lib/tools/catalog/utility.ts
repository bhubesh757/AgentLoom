import type { ToolDef } from '../../../types';
import { A, B, I, N, O, S, fail, oneOf, optBool, optNumber, optString, reqNumber, reqString, seededRandom } from '../util';

function uuidV4(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function below1000(n: number): string {
  const parts: string[] = [];
  if (n >= 100) { parts.push(`${ONES[Math.floor(n / 100)]} hundred`); n %= 100; }
  if (n >= 20) parts.push(TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : ''));
  else if (n > 0) parts.push(ONES[n]);
  return parts.join(' ');
}

function numberToWords(n: number, system: 'international' | 'indian'): string {
  if (n === 0) return 'zero';
  const neg = n < 0;
  n = Math.abs(n);
  const parts: string[] = [];
  if (system === 'indian') {
    const crore = Math.floor(n / 1e7);
    let rest = n % 1e7;
    if (crore) parts.push(`${crore >= 1000 ? numberToWords(crore, 'indian') : below1000(crore)} crore`);
    const lakh = Math.floor(rest / 1e5); rest %= 1e5;
    if (lakh) parts.push(`${below1000(lakh)} lakh`);
    const thousand = Math.floor(rest / 1e3); rest %= 1e3;
    if (thousand) parts.push(`${below1000(thousand)} thousand`);
    if (rest) parts.push(below1000(rest));
  } else {
    const scales: [number, string][] = [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];
    let rest = n;
    for (const [v, name] of scales) {
      const q = Math.floor(rest / v);
      if (q) { parts.push(`${below1000(q)} ${name}`); rest %= v; }
    }
    if (rest) parts.push(below1000(rest));
  }
  return (neg ? 'minus ' : '') + parts.join(' ');
}

const ROMAN: [number, string][] = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

function toRoman(n: number): string {
  let out = '';
  for (const [v, s] of ROMAN) while (n >= v) { out += s; n -= v; }
  return out;
}

const LOREM = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum'.split(' ');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export const utilityTools: ToolDef[] = [
  {
    id: 'utility-uuid',
    name: 'UUID Generator',
    description: 'Generates one or more random RFC 4122 version-4 UUIDs (output differs every call). Use it for correlation IDs, idempotency keys or new record identifiers.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ count: I('How many UUIDs (1-100)', { default: 1 }), uppercase: B('Upper-case hex', { default: false }) }, []),
    output: O({ uuids: A(S('UUID'), 'Generated UUIDs') }),
    examples: [{ input: { count: 2 } }],
    run: (input) => {
      const count = optNumber(input, 'count', 1, { min: 1, max: 100, integer: true });
      const upper = optBool(input, 'uppercase', false);
      return { uuids: Array.from({ length: count }, () => (upper ? uuidV4().toUpperCase() : uuidV4())) };
    },
  },
  {
    id: 'utility-random-number',
    name: 'Random Number',
    description: 'Returns a random number in a range, integer or decimal; with a `seed` the result is reproducible. Use it for sampling, A/B bucketing or picking a random item index.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ min: N('Minimum (inclusive)'), max: N('Maximum (inclusive for integers)'), integer: B('Return an integer', { default: true }), seed: S('Optional seed for reproducible output') }, ['min', 'max']),
    output: O({ value: N('Random value'), seeded: B('Whether a seed was used') }),
    examples: [
      { input: { min: 1, max: 100, seed: 'agentloom' }, output: { value: 34, seeded: true } },
      { input: { min: 1, max: 6 } },
    ],
    run: (input) => {
      const min = reqNumber(input, 'min');
      const max = reqNumber(input, 'max');
      if (max < min) fail('"max" must be >= "min"');
      const integer = optBool(input, 'integer', true);
      const seed = optString(input, 'seed', '');
      const rnd = seed ? seededRandom(seed)() : crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
      if (integer) {
        const lo = Math.ceil(min);
        const hi = Math.floor(max);
        if (hi < lo) fail('No integer exists in the range');
        return { value: lo + Math.floor(rnd * (hi - lo + 1)), seeded: !!seed };
      }
      return { value: min + rnd * (max - min), seeded: !!seed };
    },
  },
  {
    id: 'utility-byte-format',
    name: 'Format Bytes',
    description: 'Formats a byte count as a human-readable size in decimal (kB, MB) or binary (KiB, MiB) units. Use it for disk usage, upload limits or log sizes in reports.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ bytes: N('Byte count'), binary: B('Use 1024-based units', { default: false }), decimals: I('Decimal places (0-6)', { default: 2 }) }, ['bytes']),
    output: O({ formatted: S('Human-readable size'), value: N('Numeric part'), unit: S('Unit') }),
    examples: [
      { input: { bytes: 1536, binary: true }, output: { formatted: '1.5 KiB', value: 1.5, unit: 'KiB' } },
      { input: { bytes: 1500000 }, output: { formatted: '1.5 MB', value: 1.5, unit: 'MB' } },
      { input: { bytes: 512 }, output: { formatted: '512 B', value: 512, unit: 'B' } },
    ],
    run: (input) => {
      const bytes = reqNumber(input, 'bytes', { min: 0 });
      const binary = optBool(input, 'binary', false);
      const decimals = optNumber(input, 'decimals', 2, { min: 0, max: 6, integer: true });
      const base = binary ? 1024 : 1000;
      const units = binary ? ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'] : ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB'];
      let i = 0;
      let v = bytes;
      while (v >= base && i < units.length - 1) { v /= base; i++; }
      const value = Number(v.toFixed(decimals));
      return { formatted: `${value} ${units[i]}`, value, unit: units[i] };
    },
  },
  {
    id: 'utility-number-to-words',
    name: 'Number to Words',
    description: 'Spells out an integer in English words using the international (million/billion) or Indian (lakh/crore) system. Use it for cheques, invoices, legal text or voice output.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ number: I('Integer (|n| < 1e15)'), system: S('Numbering system', { enum: ['international', 'indian'], default: 'international' }) }, ['number']),
    output: O({ words: S('Number in words') }),
    examples: [
      { input: { number: 123456 }, output: { words: 'one hundred twenty-three thousand four hundred fifty-six' } },
      { input: { number: 1500000, system: 'indian' }, output: { words: 'fifteen lakh' } },
      { input: { number: -2025 }, output: { words: 'minus two thousand twenty-five' } },
    ],
    run: (input) => {
      const n = reqNumber(input, 'number', { integer: true, min: -1e15 + 1, max: 1e15 - 1 });
      return { words: numberToWords(n, oneOf(input, 'system', ['international', 'indian'] as const, 'international')) };
    },
  },
  {
    id: 'utility-roman-numeral',
    name: 'Roman Numerals',
    description: 'Converts between Arabic numbers (1-3999) and Roman numerals in either direction. Use it for document numbering, dates on certificates or puzzle answers.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ value: S('A number like "2026" or a numeral like "MMXXVI"') }, ['value']),
    output: O({ arabic: I('Number'), roman: S('Roman numeral') }),
    examples: [
      { input: { value: '2026' }, output: { arabic: 2026, roman: 'MMXXVI' } },
      { input: { value: 'mcmxciv' }, output: { arabic: 1994, roman: 'MCMXCIV' } },
    ],
    run: (input) => {
      const raw = input.value;
      const v = typeof raw === 'number' ? String(raw) : reqString(input, 'value', { max: 20 }).trim();
      if (/^\d+$/.test(v)) {
        const n = Number(v);
        if (n < 1 || n > 3999) fail('Number must be between 1 and 3999');
        return { arabic: n, roman: toRoman(n) };
      }
      const s = v.toUpperCase();
      if (!/^[MDCLXVI]+$/.test(s)) fail('Value must be a number or a Roman numeral');
      const map: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
      let total = 0;
      for (let i = 0; i < s.length; i++) {
        const cur = map[s[i]];
        const next = map[s[i + 1]] ?? 0;
        total += cur < next ? -cur : cur;
      }
      if (total < 1 || total > 3999 || toRoman(total) !== s) fail(`"${v}" is not a valid (canonical) Roman numeral`);
      return { arabic: total, roman: s };
    },
  },
  {
    id: 'utility-lorem-ipsum',
    name: 'Lorem Ipsum',
    description: 'Generates deterministic placeholder text (lorem ipsum) with a given number of sentences and an optional seed. Use it to fill mock-ups, test fixtures or demo documents.',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ sentences: I('Number of sentences (1-50)', { default: 3 }), seed: S('Seed for variation', { default: 'lorem' }) }, []),
    output: O({ text: S('Placeholder text'), words: I('Word count') }),
    examples: [{ input: { sentences: 2, seed: 'demo' }, output: { text: 'Lorem ipsum ullamco ut culpa sit laborum sed non ex commodo cillum officia. Ipsum quis cillum nostrud cupidatat veniam anim labore.', words: 21 } }],
    run: (input) => {
      const n = optNumber(input, 'sentences', 3, { min: 1, max: 50, integer: true });
      const rnd = seededRandom(optString(input, 'seed', 'lorem'));
      const sentences: string[] = [];
      let words = 0;
      for (let i = 0; i < n; i++) {
        const len = 6 + Math.floor(rnd() * 9);
        const w = Array.from({ length: len }, () => LOREM[Math.floor(rnd() * LOREM.length)]);
        if (i === 0) { w[0] = 'lorem'; if (len > 1) w[1] = 'ipsum'; }
        words += len;
        const s = w.join(' ');
        sentences.push(s.charAt(0).toUpperCase() + s.slice(1) + '.');
      }
      return { text: sentences.join(' '), words };
    },
  },
  {
    id: 'utility-crc32',
    name: 'CRC32 Checksum',
    description: 'Computes the CRC-32 checksum of UTF-8 text as hex and decimal. Use it for quick integrity checks, cache keys or comparing payloads (not for security).',
    category: 'utility', risk: 'low', mode: 'local',
    input: O({ text: S('Text to checksum') }, ['text']),
    output: O({ hex: S('8-digit hex'), decimal: I('Unsigned 32-bit value') }),
    examples: [
      { input: { text: 'hello world' }, output: { hex: '0d4a1185', decimal: 222957957 } },
      { input: { text: '' }, output: { hex: '00000000', decimal: 0 } },
    ],
    run: (input) => {
      const bytes = new TextEncoder().encode(reqString(input, 'text', { allowEmpty: true, max: 50_000_000 }));
      let c = 0xffffffff;
      for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
      const v = (c ^ 0xffffffff) >>> 0;
      return { hex: v.toString(16).padStart(8, '0'), decimal: v };
    },
  },
];
