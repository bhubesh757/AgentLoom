import type { ToolDef } from '../../../types';
import {
  A, B, I, N, O, S, STOPWORDS, fail, fnv1a, isPlainObject, numberArray, oneOf, optBool, optNumber, reqArray, reqString, round, splitSentences, tokenize, own,
} from '../util';

// ---------- sentiment lexicon (AFINN-style weights) ----------
const LEXICON: Record<string, number> = {
  love: 3, loved: 3, loves: 3, amazing: 4, awesome: 4, excellent: 3, fantastic: 4, great: 3, good: 3, nice: 3, happy: 3, glad: 3,
  like: 2, liked: 2, helpful: 2, fast: 2, quick: 2, easy: 2, smooth: 2, reliable: 2, recommend: 2, thanks: 2, thank: 2, perfect: 3,
  wonderful: 4, best: 3, better: 2, pleased: 3, satisfied: 2, resolved: 2, fixed: 2, works: 1, working: 1, stable: 2, impressive: 3, delighted: 3,
  bad: -3, terrible: -3, awful: -3, horrible: -3, worst: -3, hate: -3, hated: -3, poor: -2, slow: -2, broken: -2, bug: -2, bugs: -2,
  crash: -2, crashes: -2, crashed: -2, error: -2, errors: -2, fail: -2, failed: -2, fails: -2, failure: -2, problem: -2, problems: -2,
  issue: -1, issues: -1, annoying: -2, angry: -3, frustrated: -2, frustrating: -2, disappointed: -2, disappointing: -2, useless: -2,
  expensive: -1, confusing: -2, difficult: -1, down: -1, outage: -3, unacceptable: -3, refund: -1, sad: -2, unhappy: -2, worse: -3, wrong: -2, never: -1,
};
const NEGATORS = new Set(['not', 'no', "isn't", "wasn't", "don't", "doesn't", "didn't", "can't", "couldn't", "won't", "aren't", "weren't", 'never', 'hardly', 'without']);
const INTENSIFIERS: Record<string, number> = { very: 1.5, really: 1.5, extremely: 2, super: 1.5, so: 1.3, totally: 1.5, incredibly: 2, quite: 1.2, slightly: 0.5, somewhat: 0.7 };

function sentiment(text: string) {
  const toks = tokenize(text);
  let sum = 0;
  const positive: string[] = [];
  const negative: string[] = [];
  toks.forEach((w, i) => {
    const base = own(LEXICON, w);
    if (base === undefined) return;
    let v = base;
    const prev = toks[i - 1];
    const boost = prev ? own(INTENSIFIERS, prev) : undefined;
    if (boost) v *= boost;
    const window = toks.slice(Math.max(0, i - 3), i);
    if (window.some((x) => NEGATORS.has(x)) && !(w === 'never' && window.length === 0)) v = -v;
    sum += v;
    (v > 0 ? positive : negative).push(w);
  });
  const score = sum === 0 ? 0 : round(sum / Math.sqrt(sum * sum + 15), 3);
  return { score, label: score >= 0.05 ? 'positive' : score <= -0.05 ? 'negative' : 'neutral', positive, negative };
}

// ---------- classification keyword bank ----------
const LABEL_KEYWORDS: Record<string, string[]> = {
  billing: ['invoice', 'bill', 'billing', 'charge', 'charged', 'payment', 'refund', 'price', 'subscription', 'card', 'paid', 'overcharged'],
  refund: ['refund', 'money back', 'return', 'chargeback', 'reimburse'],
  technical: ['error', 'bug', 'crash', 'not working', 'broken', 'failed', 'exception', 'timeout', 'login', 'api', 'install', '500', 'slow'],
  bug: ['bug', 'error', 'crash', 'broken', 'exception', 'regression', 'stack trace', 'unexpected'],
  feature: ['feature', 'add', 'would be nice', 'request', 'suggest', 'could you', 'support for', 'wish', 'enhancement'],
  'feature request': ['feature', 'would be nice', 'request', 'suggest', 'support for', 'wish', 'enhancement', 'please add'],
  account: ['account', 'password', 'login', 'sign in', 'username', 'profile', 'locked', 'reset', '2fa', 'email change'],
  shipping: ['shipping', 'delivery', 'shipped', 'tracking', 'courier', 'package', 'parcel', 'arrive', 'delayed'],
  security: ['hack', 'breach', 'phishing', 'vulnerability', 'suspicious', 'unauthorized', 'fraud', 'leak', 'malware'],
  outage: ['down', 'outage', 'unavailable', 'not loading', 'cannot access', '503', 'offline', 'degraded'],
  incident: ['down', 'outage', 'alert', 'sev1', 'p1', 'error rate', 'latency', 'failing', 'degraded'],
  sales: ['pricing', 'quote', 'demo', 'buy', 'purchase', 'plan', 'enterprise', 'trial', 'discount', 'license'],
  complaint: ['unacceptable', 'terrible', 'worst', 'angry', 'disappointed', 'complaint', 'frustrated', 'awful'],
  praise: ['thank', 'thanks', 'great', 'love', 'awesome', 'excellent', 'amazing', 'helpful'],
  question: ['how', 'what', 'why', 'when', 'where', 'can i', 'is it possible', '?'],
  urgent: ['urgent', 'asap', 'immediately', 'critical', 'emergency', 'right now', 'blocker'],
  spam: ['winner', 'free money', 'click here', 'lottery', 'crypto giveaway', 'unsubscribe', 'limited offer'],
  hr: ['leave', 'payroll', 'salary', 'holiday', 'benefits', 'onboarding', 'appraisal', 'resignation'],
  legal: ['contract', 'gdpr', 'lawsuit', 'compliance', 'terms', 'nda', 'liability', 'privacy'],
};

function countOccurrences(text: string, phrase: string): number {
  const p = phrase.toLowerCase();
  if (!/[\p{L}\p{N}]/u.test(p)) return text.split(p).length - 1;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu');
  return (text.match(re) ?? []).length;
}

const MODEL_TIERS: Record<string, { input: number; output: number }> = {
  small: { input: 0.15, output: 0.6 }, medium: { input: 3, output: 15 }, large: { input: 15, output: 75 }, local: { input: 0, output: 0 },
};

export const aiTools: ToolDef[] = [
  {
    id: 'ai-sentiment',
    name: 'Sentiment Analysis',
    description: 'Scores text sentiment from -1 (negative) to 1 (positive) with a lexicon that handles negation ("not good") and intensifiers ("very slow"), and returns a label. Use it to triage feedback, tickets or chat messages without an LLM call.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({ text: S('Text to score') }, ['text']),
    output: O({ score: N('-1..1 compound score'), label: S('positive | negative | neutral'), positive: A(S('Word'), 'Positive words found'), negative: A(S('Word'), 'Negative words found') }),
    examples: [
      { input: { text: 'I love this product, it is amazing!' }, output: { score: 0.875, label: 'positive', positive: ['love', 'amazing'], negative: [] } },
      { input: { text: 'The service was not good and very slow' }, output: { score: -0.84, label: 'negative', positive: [], negative: ['good', 'slow'] } },
      { input: { text: 'The meeting is at 3 PM.' }, output: { score: 0, label: 'neutral', positive: [], negative: [] } },
    ],
    run: (input) => sentiment(reqString(input, 'text', { allowEmpty: true, max: 1_000_000 })),
  },
  {
    id: 'ai-classify',
    name: 'Keyword Classifier',
    description: 'Classifies text into one of the given labels by keyword matching (built-in keyword sets for common labels like billing, technical, outage, security, plus your own keywords). Use it for fast, explainable routing of tickets or messages; returns the first label with confidence 0 when nothing matches.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({
      text: S('Text to classify'), labels: A(S('Label'), 'Candidate labels (2 or more)'),
      keywords: O({}, [], 'Optional map label -> extra keywords'),
    }, ['text', 'labels']),
    output: O({ label: S('Best label'), confidence: N('0..1 share of keyword hits'), matched: B('Whether any keyword matched'), scores: O({}, [], 'Hits per label'), hits: O({}, [], 'Matched keywords per label') }),
    examples: [
      {
        input: { text: 'I was charged twice on my invoice, please refund the payment', labels: ['billing', 'technical', 'account'] },
        output: { label: 'billing', confidence: 1, matched: true, scores: { billing: 4, technical: 0, account: 0 }, hits: { billing: ['invoice', 'charged', 'payment', 'refund'], technical: [], account: [] } },
      },
      {
        input: { text: 'The API returns a 500 error after login', labels: ['billing', 'technical', 'account'] },
        output: { label: 'technical', confidence: 0.8, matched: true, scores: { billing: 0, technical: 4, account: 1 }, hits: { billing: [], technical: ['error', 'login', 'api', '500'], account: ['login'] } },
      },
      {
        input: { text: 'Kafka consumer lag is growing', labels: ['streaming', 'database'], keywords: { streaming: ['kafka', 'consumer lag'], database: ['postgres', 'query'] } },
        output: { label: 'streaming', confidence: 1, matched: true, scores: { streaming: 2, database: 0 }, hits: { streaming: ['kafka', 'consumer lag'], database: [] } },
      },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: 500_000 }).toLowerCase();
      const labels = reqArray<string>(input, 'labels', { min: 2, max: 100 });
      if (labels.some((l) => typeof l !== 'string' || !l.trim())) fail('"labels" must be non-empty strings');
      if (input.keywords !== undefined && !isPlainObject(input.keywords)) fail('"keywords" must be an object of label -> string[]');
      const custom = (input.keywords ?? {}) as Record<string, unknown>;
      const scores: Record<string, number> = {};
      const hits: Record<string, string[]> = {};
      for (const label of labels) {
        const key = label.toLowerCase().trim();
        const customKw = own(custom, label);
        const extra = Array.isArray(customKw) ? (customKw as unknown[]).filter((x): x is string => typeof x === 'string') : [];
        const kws = [...new Set([...(own(LABEL_KEYWORDS, key) ?? []), ...extra.map((x) => x.toLowerCase()), key])];
        let s = 0;
        hits[label] = [];
        for (const k of kws) {
          const c = countOccurrences(text, k);
          if (c > 0) { s += c; hits[label].push(k); }
        }
        scores[label] = s;
      }
      const total = Object.values(scores).reduce((a, b) => a + b, 0);
      if (total === 0) {
        const fallback = labels.find((l) => /^(other|unknown|general|misc)$/i.test(l)) ?? labels[0];
        return { label: fallback, confidence: 0, matched: false, scores, hits };
      }
      const best = labels.reduce((b, l) => (scores[l] > scores[b] ? l : b), labels[0]);
      return { label: best, confidence: round(scores[best] / total, 2), matched: true, scores, hits };
    },
  },
  {
    id: 'ai-token-estimate',
    name: 'Token Estimate',
    description: 'Estimates how many LLM tokens a text uses (heuristic: average of chars/4 and words×1.33) and whether it fits a context budget. Use it before sending long context to a model or when choosing a chunk size.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({ text: S('Text to measure'), contextLimit: I('Optional context window to check against') }, ['text']),
    output: O({ tokens: I('Estimated tokens'), characters: I('Characters'), words: I('Words'), fits: B('Fits the context limit (when given)') }),
    examples: [
      { input: { text: 'Hello world, this is a test.' }, output: { tokens: 8, characters: 28, words: 6 } },
      { input: { text: 'Hello world, this is a test.', contextLimit: 5 }, output: { tokens: 8, characters: 28, words: 6, fits: false } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: 50_000_000 });
      const characters = text.length;
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const tokens = characters === 0 ? 0 : Math.ceil((characters / 4 + words * 1.33) / 2);
      const out: Record<string, unknown> = { tokens, characters, words };
      if (input.contextLimit !== undefined) out.fits = tokens <= optNumber(input, 'contextLimit', 0, { min: 1, integer: true });
      return out;
    },
  },
  {
    id: 'ai-chunk-text',
    name: 'Chunk Text',
    description: 'Splits long text into overlapping chunks by words or characters for embedding, RAG indexing or map-reduce summarization. Use it when a document is larger than a model\'s context.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({
      text: S('Text to split'), chunkSize: I('Chunk size in units', { default: 200 }), overlap: I('Overlap in units', { default: 20 }),
      unit: S('words or chars', { enum: ['words', 'chars'], default: 'words' }),
    }, ['text']),
    output: O({ chunks: A(O({ index: I('Chunk index'), text: S('Chunk text'), start: I('Start unit offset'), end: I('End unit offset (exclusive)') }), 'Chunks'), count: I('Chunk count') }),
    examples: [
      {
        input: { text: 'a b c d e f g', chunkSize: 3, overlap: 1 },
        output: { chunks: [{ index: 0, text: 'a b c', start: 0, end: 3 }, { index: 1, text: 'c d e', start: 2, end: 5 }, { index: 2, text: 'e f g', start: 4, end: 7 }], count: 3 },
      },
      { input: { text: 'abcdefghij', chunkSize: 4, overlap: 0, unit: 'chars' }, output: { chunks: [{ index: 0, text: 'abcd', start: 0, end: 4 }, { index: 1, text: 'efgh', start: 4, end: 8 }, { index: 2, text: 'ij', start: 8, end: 10 }], count: 3 } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: 50_000_000 });
      const size = optNumber(input, 'chunkSize', 200, { min: 1, max: 1_000_000, integer: true });
      const overlap = optNumber(input, 'overlap', 20, { min: 0, integer: true });
      if (overlap >= size) fail('"overlap" must be smaller than "chunkSize"');
      const unit = oneOf(input, 'unit', ['words', 'chars'] as const, 'words');
      const units = unit === 'words' ? text.trim().split(/\s+/) : [...text];
      const join = unit === 'words' ? ' ' : '';
      const chunks: { index: number; text: string; start: number; end: number }[] = [];
      for (let start = 0; start < units.length; start += size - overlap) {
        const end = Math.min(units.length, start + size);
        chunks.push({ index: chunks.length, text: units.slice(start, end).join(join), start, end });
        if (end === units.length || chunks.length >= 100_000) break;
      }
      return { chunks, count: chunks.length };
    },
  },
  {
    id: 'ai-cosine-similarity',
    name: 'Cosine Similarity',
    description: 'Computes cosine similarity (and dot product, magnitudes) between two equal-length vectors. Use it to compare embeddings for semantic search, deduplication or clustering.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({ a: A(N('Component'), 'First vector'), b: A(N('Component'), 'Second vector') }, ['a', 'b']),
    output: O({ similarity: N('-1..1'), dotProduct: N('Dot product'), magnitudeA: N('|a|'), magnitudeB: N('|b|') }),
    examples: [
      { input: { a: [1, 2, 3], b: [2, 4, 6] }, output: { similarity: 1, dotProduct: 28, magnitudeA: 3.741657, magnitudeB: 7.483315 } },
      { input: { a: [1, 0], b: [0, 1] }, output: { similarity: 0, dotProduct: 0, magnitudeA: 1, magnitudeB: 1 } },
    ],
    run: (input) => {
      const a = numberArray(input, 'a', { min: 1, max: 100_000 });
      const b = numberArray(input, 'b', { min: 1, max: 100_000 });
      if (a.length !== b.length) fail(`Vectors must have equal length (got ${a.length} and ${b.length})`);
      let dot = 0;
      let ma = 0;
      let mb = 0;
      for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; ma += a[i] * a[i]; mb += b[i] * b[i]; }
      if (ma === 0 || mb === 0) fail('Cosine similarity is undefined for a zero vector');
      const sim = dot / (Math.sqrt(ma) * Math.sqrt(mb));
      return { similarity: round(Math.max(-1, Math.min(1, sim)), 6), dotProduct: round(dot, 6), magnitudeA: round(Math.sqrt(ma), 6), magnitudeB: round(Math.sqrt(mb), 6) };
    },
  },
  {
    id: 'ai-hash-embedding',
    name: 'Hash Embedding',
    description: 'Creates a deterministic, L2-normalized bag-of-words embedding with the hashing trick (no model needed). Use it for lightweight similarity search, demos or offline tests where a real embedding model is unavailable.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({ text: S('Text to embed'), dimensions: I('Vector size (4-1024)', { default: 64 }), removeStopwords: B('Ignore stopwords', { default: true }) }, ['text']),
    output: O({ vector: A(N('Component'), 'Unit-length vector'), dimensions: I('Size'), tokens: I('Tokens hashed') }),
    examples: [
      { input: { text: 'Disk full on the database server', dimensions: 8 }, output: { vector: [0.408248, 0, 0.408248, 0, 0.816497, 0, 0, 0], dimensions: 8, tokens: 4 } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: 5_000_000 });
      const dims = optNumber(input, 'dimensions', 64, { min: 4, max: 1024, integer: true });
      const rm = optBool(input, 'removeStopwords', true);
      const toks = tokenize(text).filter((t) => !rm || !STOPWORDS.has(t));
      const v = new Array<number>(dims).fill(0);
      for (const t of toks) {
        const h = fnv1a(t);
        v[h % dims] += fnv1a(`${t}#sign`) & 1 ? -1 : 1;
      }
      const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0));
      return { vector: v.map((x) => (norm ? round(x / norm, 6) : 0)), dimensions: dims, tokens: toks.length };
    },
  },
  {
    id: 'ai-extract-entities',
    name: 'Extract Entities',
    description: 'Extracts structured entities from text with patterns: emails, URLs, dates, money amounts (₹, $, €, £, INR, USD), @mentions, #hashtags and ticket IDs (INC123, ABC-42). Use it to pull fields out of emails, chats or incident notes.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({ text: S('Text to scan') }, ['text']),
    output: O({
      emails: A(S('Email'), 'Emails'), urls: A(S('URL'), 'URLs'), dates: A(S('Date text'), 'Dates'), money: A(S('Amount'), 'Money amounts'),
      mentions: A(S('@handle'), 'Mentions'), hashtags: A(S('#tag'), 'Hashtags'), ticketIds: A(S('Ticket id'), 'Ticket ids'),
    }),
    examples: [
      {
        input: { text: 'Hi @ravi, INC0012345 and OPS-42 are due 2026-12-24 (or 24/12/2026). Budget ₹1,50,000 or $1,999.99. Docs: https://wiki.example.com/runbook?id=7. Mail ops@example.com #sre' },
        output: {
          emails: ['ops@example.com'], urls: ['https://wiki.example.com/runbook?id=7'], dates: ['2026-12-24', '24/12/2026'],
          money: ['₹1,50,000', '$1,999.99'], mentions: ['@ravi'], hashtags: ['#sre'], ticketIds: ['INC0012345', 'OPS-42'],
        },
      },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: 2_000_000 });
      const uniq = (re: RegExp, map: (m: RegExpMatchArray) => string = (m) => m[0]) => [...new Set([...text.matchAll(re)].map(map))].slice(0, 500);
      const urls = uniq(/\bhttps?:\/\/[^\s<>"')\]]+/g, (m) => m[0].replace(/[.,;:!?]+$/, ''));
      return {
        emails: uniq(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g),
        urls,
        dates: uniq(/\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]* \d{1,2}(?:st|nd|rd|th)?,? \d{4}|\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]* \d{4})\b/g),
        money: uniq(/(?:[₹$€£]\s?\d[\d,]*(?:\.\d+)?|\b(?:INR|USD|EUR|GBP|Rs\.?)\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:INR|USD|EUR|GBP|rupees|dollars)\b)/g),
        mentions: uniq(/(?<![\w.@])@[A-Za-z0-9_]{2,}\b/g),
        hashtags: uniq(/(?<![\w&/#])#[A-Za-z][\w-]*/g).filter((h) => !urls.some((u) => u.includes(h))),
        ticketIds: uniq(/\b(?:(?:INC|CHG|PRB|REQ|RITM|TASK)\d{5,}|[A-Z][A-Z0-9]{1,9}-\d+)\b/g),
      };
    },
  },
  {
    id: 'ai-cost-estimate',
    name: 'LLM Cost Estimate',
    description: 'Estimates LLM call cost from input/output token counts using a model tier (small, medium, large, local; illustrative USD per-million rates) or custom per-million prices. Use it to budget agent runs or compare designs.',
    category: 'ai', risk: 'low', mode: 'local',
    input: O({
      inputTokens: I('Prompt tokens'), outputTokens: I('Completion tokens'), tier: S('Price tier', { enum: Object.keys(MODEL_TIERS), default: 'medium' }),
      inputPricePerMillion: N('Custom USD per 1M input tokens (overrides tier)'), outputPricePerMillion: N('Custom USD per 1M output tokens (overrides tier)'),
      calls: I('Number of calls', { default: 1 }),
    }, ['inputTokens', 'outputTokens']),
    output: O({ inputCost: N('USD'), outputCost: N('USD'), totalCost: N('USD for all calls'), currency: S('USD'), rates: O({}, [], 'Rates used') }),
    examples: [
      {
        input: { inputTokens: 12000, outputTokens: 800, tier: 'medium', calls: 10 },
        output: { inputCost: 0.36, outputCost: 0.12, totalCost: 0.48, currency: 'USD', rates: { inputPerMillion: 3, outputPerMillion: 15 } },
      },
    ],
    run: (input) => {
      const inTok = reqNumberInt(input, 'inputTokens');
      const outTok = reqNumberInt(input, 'outputTokens');
      const tier = oneOf(input, 'tier', Object.keys(MODEL_TIERS) as string[], 'medium');
      const calls = optNumber(input, 'calls', 1, { min: 1, max: 1e9, integer: true });
      const inRate = optNumber(input, 'inputPricePerMillion', MODEL_TIERS[tier].input, { min: 0 });
      const outRate = optNumber(input, 'outputPricePerMillion', MODEL_TIERS[tier].output, { min: 0 });
      const inputCost = round((inTok * inRate * calls) / 1e6, 6);
      const outputCost = round((outTok * outRate * calls) / 1e6, 6);
      return { inputCost, outputCost, totalCost: round(inputCost + outputCost, 6), currency: 'USD', rates: { inputPerMillion: inRate, outputPerMillion: outRate } };
    },
  },
  {
    id: 'ai-llm-complete',
    name: 'LLM Complete (mock)',
    description: 'Returns a completion for a prompt from a deterministic mock model (simulated; no provider call). Use it to dry-run flows and tests before wiring a real LLM provider.',
    category: 'ai', risk: 'low', mode: 'simulated',
    input: O({ prompt: S('Prompt text'), maxWords: I('Maximum words in the reply', { default: 40 }) }, ['prompt']),
    output: O({ text: S('Completion'), model: S('Model id'), usage: O({ input: I('Input tokens'), output: I('Output tokens') }), simulated: B('Always true') }),
    examples: [
      {
        input: { prompt: 'Summarize: The payments API failed because the database disk was full. We cleaned logs and restored service.' },
        output: {
          text: 'Mock answer: The payments API failed because the database disk was full. Key topics: payments, api, failed, database, disk.',
          model: 'mock-llm-1', usage: { input: 25, output: 29 }, simulated: true,
        },
      },
    ],
    run: (input) => {
      const prompt = reqString(input, 'prompt', { max: 1_000_000 });
      const maxWords = optNumber(input, 'maxWords', 40, { min: 1, max: 2000, integer: true });
      const body = prompt.replace(/^\s*[\w ]{1,30}:\s*/, '');
      const first = splitSentences(body)[0] ?? body.slice(0, 200);
      const topics = [...new Set(tokenize(body).filter((w) => w.length > 2 && !STOPWORDS.has(w)))].slice(0, 5);
      const words = `Mock answer: ${first}${topics.length ? ` Key topics: ${topics.join(', ')}.` : ''}`.split(/\s+/);
      const text = words.length > maxWords ? words.slice(0, maxWords).join(' ') + '…' : words.join(' ');
      const est = (s: string) => Math.ceil((s.length / 4 + s.split(/\s+/).length * 1.33) / 2);
      return { text, model: 'mock-llm-1', usage: { input: est(prompt), output: est(text) }, simulated: true };
    },
  },
];

function reqNumberInt(input: Record<string, unknown>, key: string): number {
  const v = input[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) fail(`"${key}" is required and must be a non-negative integer`);
  return v;
}
