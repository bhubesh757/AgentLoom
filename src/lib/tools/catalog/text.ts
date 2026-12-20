import type { ToolDef } from '../../../types';
import {
  A, B, I, O, S, fail, isPlainObject, oneOf, optBool, optNumber, optString, reqObject, reqString, round,
  splitSentences, STOPWORDS, tokenize,
} from '../util';

const MAX_TEXT = 200_000;

function contentTokens(text: string): string[] {
  return tokenize(text).filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
}

// ---------- language detection data ----------
const LANG_STOPWORDS: Record<string, { name: string; words: string[] }> = {
  en: { name: 'English', words: 'the and is are was were of to in that it for on with as this be have has not you he she they we at by from or but'.split(' ') },
  es: { name: 'Spanish', words: 'el la los las de que y en un una es por con para no se del al lo como más pero su sus está son'.split(' ') },
  fr: { name: 'French', words: 'le la les de des et est un une que qui dans pour pas sur au aux ce cette avec il elle sont nous vous du'.split(' ') },
  de: { name: 'German', words: 'der die das und ist nicht ein eine zu den mit von sich des auf für im dem auch es sind wir ich'.split(' ') },
  it: { name: 'Italian', words: 'il lo la gli le di che e è un una per non sono con del della nel alla ma come anche questo'.split(' ') },
  pt: { name: 'Portuguese', words: 'o a os as de que e é um uma do da em para não com por se no na mais como são'.split(' ') },
  nl: { name: 'Dutch', words: 'de het een en is van dat niet op te zijn voor met die er ook maar wij ik aan bij'.split(' ') },
};

const SCRIPTS: { code: string; name: string; script: string; re: RegExp }[] = [
  { code: 'hi', name: 'Hindi', script: 'Devanagari', re: /\p{Script=Devanagari}/u },
  { code: 'ta', name: 'Tamil', script: 'Tamil', re: /\p{Script=Tamil}/u },
  { code: 'te', name: 'Telugu', script: 'Telugu', re: /\p{Script=Telugu}/u },
  { code: 'kn', name: 'Kannada', script: 'Kannada', re: /\p{Script=Kannada}/u },
  { code: 'ml', name: 'Malayalam', script: 'Malayalam', re: /\p{Script=Malayalam}/u },
  { code: 'bn', name: 'Bengali', script: 'Bengali', re: /\p{Script=Bengali}/u },
  { code: 'ja', name: 'Japanese', script: 'Kana', re: /[\p{Script=Hiragana}\p{Script=Katakana}]/u },
  { code: 'zh', name: 'Chinese', script: 'Han', re: /\p{Script=Han}/u },
  { code: 'ko', name: 'Korean', script: 'Hangul', re: /\p{Script=Hangul}/u },
  { code: 'ru', name: 'Russian', script: 'Cyrillic', re: /\p{Script=Cyrillic}/u },
  { code: 'ar', name: 'Arabic', script: 'Arabic', re: /\p{Script=Arabic}/u },
  { code: 'el', name: 'Greek', script: 'Greek', re: /\p{Script=Greek}/u },
  { code: 'he', name: 'Hebrew', script: 'Hebrew', re: /\p{Script=Hebrew}/u },
  { code: 'th', name: 'Thai', script: 'Thai', re: /\p{Script=Thai}/u },
];

function detectLanguage(text: string) {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length === 0) return { language: 'und', name: 'Undetermined', script: 'none', confidence: 0 };
  // Japanese text mixes Han and Kana: check kana before Han.
  for (const s of SCRIPTS) {
    const count = letters.filter((c) => s.re.test(c)).length;
    const share = count / letters.length;
    if ((s.code === 'ja' && share > 0.1) || share > 0.3) {
      return { language: s.code, name: s.name, script: s.script, confidence: round(Math.min(1, 0.5 + share / 2), 2) };
    }
  }
  const tokens = tokenize(text);
  const scores: Record<string, number> = {};
  for (const [code, { words }] of Object.entries(LANG_STOPWORDS)) {
    const set = new Set(words);
    scores[code] = tokens.filter((t) => set.has(t)).length;
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0];
  const second = ranked[1][1];
  if (bestScore === 0) return { language: 'und', name: 'Undetermined', script: 'Latin', confidence: 0 };
  const coverage = bestScore / Math.max(1, tokens.length);
  const margin = (bestScore - second) / bestScore;
  return {
    language: best,
    name: LANG_STOPWORDS[best].name,
    script: 'Latin',
    confidence: round(Math.min(1, 0.4 + coverage + margin * 0.3), 2),
  };
}

function splitWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (!isPlainObject(cur) || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export const textTools: ToolDef[] = [
  {
    id: 'text-word-count',
    name: 'Word Count',
    description: 'Counts words, characters, sentences and paragraphs and estimates reading time. Use it to check text length limits or size a document before summarizing.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ text: S('Text to analyse') }, ['text']),
    output: O({
      words: I('Word count'), characters: I('Characters incl. spaces'), charactersNoSpaces: I('Characters excl. whitespace'),
      sentences: I('Sentence count'), paragraphs: I('Paragraph count'), readingTimeMinutes: I('Minutes at 200 wpm (min 1)'),
    }),
    examples: [
      { input: { text: 'Hello world. This is AgentLoom.' }, output: { words: 5, characters: 31, charactersNoSpaces: 27, sentences: 2, paragraphs: 1, readingTimeMinutes: 1 } },
      { input: { text: 'One para.\n\nSecond para here!' }, output: { words: 5, characters: 28, charactersNoSpaces: 23, sentences: 2, paragraphs: 2, readingTimeMinutes: 1 } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: MAX_TEXT });
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      return {
        words,
        characters: text.length,
        charactersNoSpaces: text.replace(/\s/g, '').length,
        sentences: splitSentences(text).length,
        paragraphs: text.split(/\n\s*\n/).filter((p) => p.trim()).length,
        readingTimeMinutes: words === 0 ? 0 : Math.max(1, Math.ceil(words / 200)),
      };
    },
  },
  {
    id: 'text-extract-keywords',
    name: 'Extract Keywords',
    description: 'Extracts the most frequent meaningful words (stopwords removed) from text. Use it to tag documents, build search queries or find the main topics of a ticket.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ text: S('Text to analyse'), topN: I('How many keywords to return', { default: 10 }) }, ['text']),
    output: O({ keywords: A(O({ word: S('Keyword'), count: I('Occurrences') }), 'Keywords, most frequent first') }),
    examples: [
      {
        input: { text: 'Kubernetes pods crash. Kubernetes restarts pods automatically. Monitor pods.', topN: 3 },
        output: { keywords: [{ word: 'pods', count: 3 }, { word: 'kubernetes', count: 2 }, { word: 'crash', count: 1 }] },
      },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: MAX_TEXT });
      const topN = optNumber(input, 'topN', 10, { min: 1, max: 100, integer: true });
      const counts = new Map<string, { count: number; first: number }>();
      contentTokens(text).forEach((w, i) => {
        const e = counts.get(w);
        if (e) e.count++;
        else counts.set(w, { count: 1, first: i });
      });
      const keywords = [...counts.entries()]
        .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
        .slice(0, topN)
        .map(([word, { count }]) => ({ word, count }));
      return { keywords };
    },
  },
  {
    id: 'text-summarize',
    name: 'Summarize (Extractive)',
    description: 'Builds an extractive summary by picking the top-N most informative sentences (word-frequency scoring) in their original order. Use it to shorten long tickets, logs or articles without an LLM call.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ text: S('Text to summarize'), sentences: I('Number of sentences to keep', { default: 3 }) }, ['text']),
    output: O({
      summary: S('Summary text'), sentences: A(S('Sentence'), 'Selected sentences'), indices: A(I('Index'), 'Indices of selected sentences'),
      originalSentenceCount: I('Sentences in the input'), compressionRatio: { type: 'number', description: 'summary length / original length' },
    }),
    examples: [
      {
        input: {
          text: 'The database cluster failed at 2 AM. Engineers restarted the database cluster and restored service. Lunch was served at noon. The root cause was a full disk on the database primary.',
          sentences: 2,
        },
        output: {
          summary: 'The database cluster failed at 2 AM. Engineers restarted the database cluster and restored service.',
          sentences: ['The database cluster failed at 2 AM.', 'Engineers restarted the database cluster and restored service.'],
          indices: [0, 1],
          originalSentenceCount: 4,
          compressionRatio: 0.55,
        },
      },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: MAX_TEXT });
      const n = optNumber(input, 'sentences', 3, { min: 1, max: 50, integer: true });
      const sentences = splitSentences(text);
      let indices: number[];
      if (sentences.length <= n) {
        indices = sentences.map((_, i) => i);
      } else {
        const freq = new Map<string, number>();
        for (const w of contentTokens(text)) freq.set(w, (freq.get(w) ?? 0) + 1);
        const maxF = Math.max(1, ...freq.values());
        const scored = sentences.map((s, i) => {
          const toks = contentTokens(s);
          const sum = toks.reduce((acc, w) => acc + (freq.get(w) ?? 0) / maxF, 0);
          const positionBonus = i === 0 ? 0.1 : 0;
          return { i, score: toks.length ? sum / Math.sqrt(toks.length) + positionBonus : 0 };
        });
        indices = scored
          .sort((a, b) => b.score - a.score || a.i - b.i)
          .slice(0, n)
          .map((s) => s.i)
          .sort((a, b) => a - b);
      }
      const picked = indices.map((i) => sentences[i]);
      const summary = picked.join(' ');
      const flatLen = sentences.join(' ').length;
      return {
        summary,
        sentences: picked,
        indices,
        originalSentenceCount: sentences.length,
        compressionRatio: flatLen ? round(summary.length / flatLen, 2) : 0,
      };
    },
  },
  {
    id: 'text-detect-language',
    name: 'Detect Language',
    description: 'Guesses the language of a text using Unicode scripts (Hindi, Tamil, Chinese, Russian, ...) and stopword overlap for Latin-script languages. Use it to route messages or pick a translation step.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ text: S('Text to identify') }, ['text']),
    output: O({ language: S('ISO 639-1 code or "und"'), name: S('Language name'), script: S('Writing system'), confidence: { type: 'number', description: '0..1 heuristic confidence' } }),
    examples: [
      { input: { text: 'The service is down and the users are not able to log in.' }, output: { language: 'en', name: 'English', script: 'Latin', confidence: 1 } },
      { input: { text: 'El servicio no está disponible para los usuarios de la empresa.' }, output: { language: 'es', name: 'Spanish', script: 'Latin', confidence: 1 } },
      { input: { text: 'வணக்கம் உலகம்' }, output: { language: 'ta', name: 'Tamil', script: 'Tamil', confidence: 1 } },
    ],
    run: (input) => detectLanguage(reqString(input, 'text', { max: MAX_TEXT })),
  },
  {
    id: 'text-slugify',
    name: 'Slugify',
    description: 'Turns a title into a URL-safe lowercase slug (accents removed, words joined by a separator). Use it to create file names, branch names or URL paths.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ text: S('Text to slugify'), separator: S('Word separator', { default: '-' }), maxLength: I('Optional maximum length') }, ['text']),
    output: O({ slug: S('The slug') }),
    examples: [
      { input: { text: 'Hello, World! Café Ünïcode 2026' }, output: { slug: 'hello-world-cafe-unicode-2026' } },
      { input: { text: 'Fix: DB pool exhausted', separator: '_' }, output: { slug: 'fix_db_pool_exhausted' } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: 10_000 });
      const sep = optString(input, 'separator', '-');
      if (sep.length > 3) fail('"separator" must be at most 3 characters');
      const maxLength = optNumber(input, 'maxLength', 0, { min: 0, integer: true });
      let slug = text
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .join(sep);
      if (maxLength > 0 && slug.length > maxLength) {
        slug = slug.slice(0, maxLength);
        while (sep && slug.endsWith(sep)) slug = slug.slice(0, -sep.length);
      }
      return { slug };
    },
  },
  {
    id: 'text-case-convert',
    name: 'Case Converter',
    description: 'Converts text between camelCase, PascalCase, snake_case, kebab-case, CONSTANT_CASE, Title Case, upper and lower case. Use it when generating identifiers, config keys or headings.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({
      text: S('Text to convert'),
      to: S('Target case', { enum: ['camel', 'pascal', 'snake', 'kebab', 'constant', 'title', 'sentence', 'upper', 'lower'] }),
    }, ['text', 'to']),
    output: O({ result: S('Converted text') }),
    examples: [
      { input: { text: 'hello world-fooBar', to: 'camel' }, output: { result: 'helloWorldFooBar' } },
      { input: { text: 'userIDToken', to: 'snake' }, output: { result: 'user_id_token' } },
      { input: { text: 'max retry count', to: 'constant' }, output: { result: 'MAX_RETRY_COUNT' } },
      { input: { text: 'the quick brown fox', to: 'title' }, output: { result: 'The Quick Brown Fox' } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: 50_000 });
      const to = oneOf(input, 'to', ['camel', 'pascal', 'snake', 'kebab', 'constant', 'title', 'sentence', 'upper', 'lower'] as const, 'camel');
      const words = splitWords(text).map((w) => w.toLowerCase());
      const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
      let result: string;
      switch (to) {
        case 'camel': result = words.map((w, i) => (i === 0 ? w : cap(w))).join(''); break;
        case 'pascal': result = words.map(cap).join(''); break;
        case 'snake': result = words.join('_'); break;
        case 'kebab': result = words.join('-'); break;
        case 'constant': result = words.join('_').toUpperCase(); break;
        case 'title': result = words.map(cap).join(' '); break;
        case 'sentence': result = cap(words.join(' ')); break;
        case 'upper': result = text.toUpperCase(); break;
        default: result = text.toLowerCase();
      }
      return { result };
    },
  },
  {
    id: 'text-markdown-to-text',
    name: 'Markdown to Plain Text',
    description: 'Strips Markdown syntax (headings, emphasis, links, images, code fences, lists, quotes) and returns readable plain text. Use it before sending Markdown to SMS, email subjects or text-only systems.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ markdown: S('Markdown source') }, ['markdown']),
    output: O({ text: S('Plain text') }),
    examples: [
      {
        input: { markdown: '# Title\n\nSome **bold** and [link](https://x.y).\n- item one\n- item two' },
        output: { text: 'Title\n\nSome bold and link.\nitem one\nitem two' },
      },
      { input: { markdown: '> quoted `code`\n\n```js\nconst a = 1;\n```' }, output: { text: 'quoted code\n\nconst a = 1;' } },
    ],
    run: (input) => {
      const md = reqString(input, 'markdown', { allowEmpty: true, max: MAX_TEXT });
      const text = md
        .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s+/gm, '')
        .replace(/^\s{0,3}>\s?/gm, '')
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
        .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '')
        .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-*:?\s*$/gm, '')
        .replace(/\|/g, ' ')
        .replace(/(\*\*|__)(.+?)\1/g, '$2')
        .replace(/\*(.+?)\*/g, '$1')
        .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/gm, '$1$2')
        .replace(/~~(.+?)~~/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      return { text };
    },
  },
  {
    id: 'text-truncate',
    name: 'Truncate Text',
    description: 'Shortens text to a maximum length, optionally on a word boundary, adding an ellipsis. Use it to fit text into notification, title or column limits.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({
      text: S('Text to truncate'), maxLength: I('Maximum length including the ellipsis'),
      ellipsis: S('Suffix to add when truncated', { default: '…' }), wordBoundary: B('Cut at the last whole word', { default: true }),
    }, ['text', 'maxLength']),
    output: O({ text: S('Result'), truncated: B('Whether text was cut'), originalLength: I('Original length') }),
    examples: [
      { input: { text: 'The quick brown fox jumps', maxLength: 15 }, output: { text: 'The quick…', truncated: true, originalLength: 25 } },
      { input: { text: 'Short', maxLength: 15 }, output: { text: 'Short', truncated: false, originalLength: 5 } },
      { input: { text: 'abcdefghij', maxLength: 6, ellipsis: '...', wordBoundary: false }, output: { text: 'abc...', truncated: true, originalLength: 10 } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: MAX_TEXT });
      const maxLength = reqNumber0(input);
      const ellipsis = optString(input, 'ellipsis', '…');
      const wordBoundary = optBool(input, 'wordBoundary', true);
      if (text.length <= maxLength) return { text, truncated: false, originalLength: text.length };
      const budget = Math.max(0, maxLength - ellipsis.length);
      let cut = text.slice(0, budget);
      if (wordBoundary && text[budget] !== ' ') {
        const sp = cut.lastIndexOf(' ');
        if (sp > 0) cut = cut.slice(0, sp);
      }
      return { text: cut.trimEnd() + ellipsis, truncated: true, originalLength: text.length };
    },
  },
  {
    id: 'text-diff-lines',
    name: 'Line Diff',
    description: 'Compares two texts line by line (LCS) and lists added, removed and unchanged lines. Use it to show what changed between two config files, prompts or document versions.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ a: S('Original text'), b: S('New text') }, ['a', 'b']),
    output: O({
      diff: A(S('Line prefixed with "+ ", "- " or "  "'), 'Unified-style diff lines'),
      added: A(S('Line'), 'Added lines'), removed: A(S('Line'), 'Removed lines'), unchanged: I('Unchanged line count'),
    }),
    examples: [
      { input: { a: 'a\nb\nc', b: 'a\nc\nd' }, output: { diff: ['  a', '- b', '  c', '+ d'], added: ['d'], removed: ['b'], unchanged: 2 } },
    ],
    run: (input) => {
      const a = reqString(input, 'a', { allowEmpty: true, max: 100_000 }).split('\n');
      const b = reqString(input, 'b', { allowEmpty: true, max: 100_000 }).split('\n');
      if (a.length * b.length > 4_000_000) fail('Texts are too large to diff (max ~2000x2000 lines)');
      const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
      for (let i = a.length - 1; i >= 0; i--) {
        for (let j = b.length - 1; j >= 0; j--) {
          dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      const diff: string[] = [];
      const added: string[] = [];
      const removed: string[] = [];
      let unchanged = 0;
      let i = 0;
      let j = 0;
      while (i < a.length && j < b.length) {
        if (a[i] === b[j]) { diff.push('  ' + a[i]); unchanged++; i++; j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) { diff.push('- ' + a[i]); removed.push(a[i]); i++; }
        else { diff.push('+ ' + b[j]); added.push(b[j]); j++; }
      }
      while (i < a.length) { diff.push('- ' + a[i]); removed.push(a[i]); i++; }
      while (j < b.length) { diff.push('+ ' + b[j]); added.push(b[j]); j++; }
      return { diff, added, removed, unchanged };
    },
  },
  {
    id: 'text-find-replace',
    name: 'Find & Replace',
    description: 'Replaces literal text or a regular expression in a string and reports how many replacements were made. Use it for bulk edits, masking values or normalizing text.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({
      text: S('Source text'), find: S('Text or regex pattern to find'), replace: S('Replacement ($1 allowed in regex mode)'),
      regex: B('Treat "find" as a regular expression', { default: false }), caseSensitive: B('Case-sensitive match', { default: true }),
    }, ['text', 'find', 'replace']),
    output: O({ text: S('Resulting text'), replacements: I('Number of replacements') }),
    examples: [
      { input: { text: 'foo bar foo', find: 'foo', replace: 'baz' }, output: { text: 'baz bar baz', replacements: 2 } },
      { input: { text: 'id=42, id=7', find: 'id=(\\d+)', replace: 'ID[$1]', regex: true }, output: { text: 'ID[42], ID[7]', replacements: 2 } },
      { input: { text: 'Error error ERROR', find: 'error', replace: 'E', caseSensitive: false }, output: { text: 'E E E', replacements: 3 } },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { allowEmpty: true, max: MAX_TEXT });
      const find = reqString(input, 'find', { max: 1000 });
      const replace = reqString(input, 'replace', { allowEmpty: true, max: 10_000 });
      const regex = optBool(input, 'regex', false);
      const flags = 'g' + (optBool(input, 'caseSensitive', true) ? '' : 'i');
      let re: RegExp;
      try {
        re = new RegExp(regex ? find : escapeRegExp(find), flags);
      } catch (e) {
        fail(`Invalid regular expression: ${(e as Error).message}`);
      }
      const replacements = [...text.matchAll(re)].length;
      const out = regex ? text.replace(re, replace) : text.replace(re, () => replace);
      return { text: out, replacements };
    },
  },
  {
    id: 'text-template-fill',
    name: 'Template Fill',
    description: 'Fills {{placeholders}} (dot paths allowed, e.g. {{ticket.id}}) in a template from a values object and lists any missing keys. Use it to build messages, prompts or emails from structured data.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({
      template: S('Template with {{key}} placeholders'), values: O({}, [], 'Values object'),
      strict: B('Throw when a placeholder has no value', { default: false }),
    }, ['template', 'values']),
    output: O({ text: S('Filled text'), missing: A(S('Key'), 'Placeholders with no value (left as is)') }),
    examples: [
      {
        input: { template: 'Hi {{name}}, ticket {{ ticket.id }} is {{status}}', values: { name: 'Asha', ticket: { id: 'INC1' } } },
        output: { text: 'Hi Asha, ticket INC1 is {{status}}', missing: ['status'] },
      },
    ],
    run: (input) => {
      const template = reqString(input, 'template', { allowEmpty: true, max: MAX_TEXT });
      const values = reqObject(input, 'values');
      const strict = optBool(input, 'strict', false);
      const missing: string[] = [];
      const text = template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (m, key: string) => {
        const v = getPath(values, key);
        if (v === undefined || v === null) {
          if (!missing.includes(key)) missing.push(key);
          return m;
        }
        return typeof v === 'object' ? JSON.stringify(v) : String(v);
      });
      if (strict && missing.length) fail(`Missing values for: ${missing.join(', ')}`);
      return { text, missing };
    },
  },
  {
    id: 'text-similarity',
    name: 'Text Similarity',
    description: 'Measures how similar two strings are with Levenshtein edit distance and word-set Jaccard similarity. Use it for fuzzy matching, duplicate detection or comparing names.',
    category: 'text', risk: 'low', mode: 'local',
    input: O({ a: S('First text'), b: S('Second text'), ignoreCase: B('Compare case-insensitively', { default: true }) }, ['a', 'b']),
    output: O({ levenshtein: I('Edit distance'), similarity: { type: 'number', description: '1 - distance / max length (0..1)' }, jaccard: { type: 'number', description: 'Word-set Jaccard index (0..1)' } }),
    examples: [
      { input: { a: 'kitten', b: 'sitting' }, output: { levenshtein: 3, similarity: 0.571, jaccard: 0 } },
      { input: { a: 'Disk full on db-1', b: 'disk full on db-2' }, output: { levenshtein: 1, similarity: 0.941, jaccard: 0.667 } },
    ],
    run: (input) => {
      let a = reqString(input, 'a', { allowEmpty: true, max: 5000 });
      let b = reqString(input, 'b', { allowEmpty: true, max: 5000 });
      if (optBool(input, 'ignoreCase', true)) { a = a.toLowerCase(); b = b.toLowerCase(); }
      const d = levenshtein(a, b);
      const maxLen = Math.max(a.length, b.length);
      const sa = new Set(tokenize(a));
      const sb = new Set(tokenize(b));
      const inter = [...sa].filter((w) => sb.has(w)).length;
      const union = new Set([...sa, ...sb]).size;
      return { levenshtein: d, similarity: maxLen ? round(1 - d / maxLen, 3) : 1, jaccard: union ? round(inter / union, 3) : 1 };
    },
  },
];

function reqNumber0(input: Record<string, unknown>): number {
  const v = input.maxLength;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) fail('"maxLength" is required and must be a positive integer');
  return v;
}
