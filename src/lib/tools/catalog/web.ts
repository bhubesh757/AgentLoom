import type { ToolDef } from '../../../types';
import { A, B, I, O, S, fail, fnv1a, hashHex, isPlainObject, optNumber, optString, parseHttpUrl, reqNumber, reqString, own } from '../util';

const STATUS: Record<number, [string, string, boolean]> = {
  100: ['Continue', 'The server received the request headers; the client should send the body.', false],
  101: ['Switching Protocols', 'The server is switching protocols as requested (e.g. to WebSocket).', false],
  200: ['OK', 'The request succeeded.', false],
  201: ['Created', 'The request succeeded and a new resource was created.', false],
  202: ['Accepted', 'The request was accepted for processing, which has not completed yet.', false],
  204: ['No Content', 'The request succeeded and there is no body to return.', false],
  206: ['Partial Content', 'The server is returning part of the resource (range request).', false],
  301: ['Moved Permanently', 'The resource moved permanently; use the Location header from now on.', false],
  302: ['Found', 'The resource is temporarily at another URL given in Location.', false],
  304: ['Not Modified', 'The cached version is still valid; no body is sent.', false],
  307: ['Temporary Redirect', 'Repeat the request at the Location URL with the same method.', false],
  308: ['Permanent Redirect', 'The resource moved permanently; repeat with the same method.', false],
  400: ['Bad Request', 'The server could not understand the request (malformed syntax or invalid parameters).', false],
  401: ['Unauthorized', 'Authentication is missing or invalid; supply valid credentials.', false],
  403: ['Forbidden', 'The credentials are valid but lack permission for this resource.', false],
  404: ['Not Found', 'The resource does not exist at this URL.', false],
  405: ['Method Not Allowed', 'The HTTP method is not supported for this resource.', false],
  408: ['Request Timeout', 'The server timed out waiting for the request.', true],
  409: ['Conflict', 'The request conflicts with the current state of the resource (e.g. version clash).', false],
  410: ['Gone', 'The resource was removed permanently.', false],
  413: ['Payload Too Large', 'The request body is larger than the server accepts.', false],
  415: ['Unsupported Media Type', 'The Content-Type of the body is not supported.', false],
  422: ['Unprocessable Content', 'The body is well-formed but fails validation.', false],
  425: ['Too Early', 'The server will not process a request that might be replayed.', true],
  429: ['Too Many Requests', 'Rate limit exceeded; wait (see Retry-After) and retry with backoff.', true],
  500: ['Internal Server Error', 'The server hit an unexpected error.', true],
  501: ['Not Implemented', 'The server does not support the functionality required.', false],
  502: ['Bad Gateway', 'A gateway or proxy got an invalid response from the upstream server.', true],
  503: ['Service Unavailable', 'The server is overloaded or down for maintenance; retry later.', true],
  504: ['Gateway Timeout', 'A gateway or proxy timed out waiting for the upstream server.', true],
};

const CATEGORY: Record<number, string> = { 1: 'informational', 2: 'success', 3: 'redirection', 4: 'client error', 5: 'server error' };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return own(ENTITIES, e.toLowerCase()) ?? m;
  });
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|noscript|template|head)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<\/(p|div|section|article|header|footer|h[1-6]|ul|ol|tr|table|blockquote|pre)>/gi, '\n')
      .replace(/<(p|div|h[1-6]|tr|table|ul|ol)\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const webTools: ToolDef[] = [
  {
    id: 'web-http-get',
    name: 'HTTP GET',
    description: 'Fetches a URL with HTTP GET and returns status, headers and body (simulated: deterministic mock response, no network call). Use it to read an API or web page; prefer it over guessing remote content.',
    category: 'web', risk: 'medium', mode: 'simulated',
    input: O({ url: S('http(s) URL'), headers: O({}, [], 'Optional request headers') }, ['url']),
    output: O({
      url: S('Final URL'), status: I('HTTP status'), ok: B('2xx status'), headers: O({}, [], 'Response headers'),
      body: S('Response body (string or JSON)'), latencyMs: I('Simulated latency'), simulated: B('Always true until a backend exists'),
    }),
    examples: [
      {
        input: { url: 'https://api.example.com/v1/status' },
        output: {
          url: 'https://api.example.com/v1/status', status: 200, ok: true,
          headers: { 'content-type': 'application/json', etag: '"13ed1dfa"', 'x-simulated': 'true' },
          body: { status: 'ok', path: '/v1/status', host: 'api.example.com', requestId: '13ed1dfa', items: [{ id: 1, name: 'item-1' }, { id: 2, name: 'item-2' }] },
          latencyMs: 150, simulated: true,
        },
      },
      {
        input: { url: 'https://example.com/missing-404' },
        output: {
          url: 'https://example.com/missing-404', status: 404, ok: false,
          headers: { 'content-type': 'text/html; charset=utf-8', etag: '"3de4a019"', 'x-simulated': 'true' },
          body: '<html><head><title>404 Not Found</title></head><body><h1>Not Found</h1><p>No resource at /missing-404 on example.com.</p></body></html>',
          latencyMs: 209, simulated: true,
        },
      },
    ],
    run: (input) => {
      const u = parseHttpUrl(input.url);
      if (input.headers !== undefined && !isPlainObject(input.headers)) fail('"headers" must be an object');
      const key = u.toString();
      const h = fnv1a(key);
      const tag = hashHex(key, 8);
      const path = u.pathname.toLowerCase();
      const status = /404|not-?found|missing/.test(path) ? 404 : /500|error|fail/.test(path) ? 500 : /401|unauthori[sz]ed|private/.test(path) ? 401 : 200;
      const isJson = /^api\.|\.api\./.test(u.hostname) || path.startsWith('/api') || path.endsWith('.json');
      let body: unknown;
      if (status !== 200) {
        const name = STATUS[status][0];
        body = isJson
          ? { error: name, status, path: u.pathname }
          : `<html><head><title>${status} ${name}</title></head><body><h1>${name}</h1><p>No resource at ${u.pathname} on ${u.hostname}.</p></body></html>`;
      } else if (isJson) {
        const n = (h % 3) + 1;
        body = { status: 'ok', path: u.pathname, host: u.hostname, requestId: tag, items: Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `item-${i + 1}` })) };
      } else {
        body = `<html><head><title>${u.hostname}</title></head><body><h1>${u.hostname}</h1><p>Simulated content for ${u.pathname}.</p><a href="/about">About</a></body></html>`;
      }
      return {
        url: key, status, ok: status >= 200 && status < 300,
        headers: { 'content-type': isJson ? 'application/json' : 'text/html; charset=utf-8', etag: `"${tag}"`, 'x-simulated': 'true' },
        body, latencyMs: 40 + (h % 260), simulated: true,
      };
    },
  },
  {
    id: 'web-url-parse',
    name: 'URL Parse',
    description: 'Splits a URL into protocol, host, port, path, query parameters (as an object) and fragment. Use it to read IDs or tokens out of links, or to check which domain a link points to.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ url: S('Absolute URL') }, ['url']),
    output: O({
      href: S('Normalized URL'), protocol: S('Scheme without colon'), hostname: S('Host name'), port: S('Port or ""'),
      origin: S('Origin'), pathname: S('Path'), query: O({}, [], 'Query parameters (repeated keys become arrays)'), hash: S('Fragment without #'),
    }),
    examples: [
      {
        input: { url: 'https://user@shop.example.com:8443/orders/42?tab=items&tag=a&tag=b#top' },
        output: {
          href: 'https://user@shop.example.com:8443/orders/42?tab=items&tag=a&tag=b#top', protocol: 'https', hostname: 'shop.example.com', port: '8443',
          origin: 'https://shop.example.com:8443', pathname: '/orders/42', query: { tab: 'items', tag: ['a', 'b'] }, hash: 'top',
        },
      },
    ],
    run: (input) => {
      const raw = reqString(input, 'url', { max: 8000 });
      let u: URL;
      try { u = new URL(raw); } catch { fail(`Not a valid absolute URL: ${raw}`); }
      const query: Record<string, string | string[]> = {};
      for (const [k, v] of u.searchParams) {
        const cur = query[k];
        query[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
      }
      return {
        href: u.href, protocol: u.protocol.replace(/:$/, ''), hostname: u.hostname, port: u.port,
        origin: u.origin, pathname: u.pathname, query, hash: u.hash.replace(/^#/, ''),
      };
    },
  },
  {
    id: 'web-url-build',
    name: 'URL Build',
    description: 'Builds a URL from a base, an optional path and query parameters, encoding everything correctly. Use it to construct API request URLs instead of concatenating strings.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ base: S('Base URL'), path: S('Path to append'), query: O({}, [], 'Query parameters (arrays repeat the key)') }, ['base']),
    output: O({ url: S('Built URL') }),
    examples: [
      { input: { base: 'https://api.example.com/v1', path: 'users/42', query: { expand: 'roles', page: 2 } }, output: { url: 'https://api.example.com/v1/users/42?expand=roles&page=2' } },
      { input: { base: 'https://example.com/', path: '/search', query: { q: 'disk full & slow', tag: ['a', 'b'] } }, output: { url: 'https://example.com/search?q=disk+full+%26+slow&tag=a&tag=b' } },
    ],
    run: (input) => {
      const base = parseHttpUrl(input.base, 'base');
      const path = optString(input, 'path', '');
      if (path) base.pathname = `${base.pathname.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
      if (input.query !== undefined) {
        if (!isPlainObject(input.query)) fail('"query" must be an object');
        for (const [k, v] of Object.entries(input.query)) {
          if (v === undefined || v === null) continue;
          for (const item of Array.isArray(v) ? v : [v]) base.searchParams.append(k, String(item));
        }
      }
      return { url: base.toString() };
    },
  },
  {
    id: 'web-http-status-explain',
    name: 'HTTP Status Explain',
    description: 'Explains an HTTP status code: name, category, meaning and whether retrying makes sense. Use it when an API call fails to decide between retrying, fixing the request or escalating.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ code: I('HTTP status code 100-599') }, ['code']),
    output: O({ code: I('Code'), name: S('Reason phrase'), category: S('informational | success | redirection | client error | server error'), description: S('Meaning'), retryable: B('Whether a retry may succeed') }),
    examples: [
      { input: { code: 429 }, output: { code: 429, name: 'Too Many Requests', category: 'client error', description: 'Rate limit exceeded; wait (see Retry-After) and retry with backoff.', retryable: true } },
      { input: { code: 503 }, output: { code: 503, name: 'Service Unavailable', category: 'server error', description: 'The server is overloaded or down for maintenance; retry later.', retryable: true } },
    ],
    run: (input) => {
      const code = reqNumber(input, 'code', { min: 100, max: 599, integer: true });
      const known = STATUS[code];
      const category = CATEGORY[Math.floor(code / 100)];
      if (known) return { code, name: known[0], category, description: known[1], retryable: known[2] };
      return { code, name: 'Unknown', category, description: `Non-standard ${category} status.`, retryable: code >= 500 };
    },
  },
  {
    id: 'web-html-to-text',
    name: 'HTML to Text',
    description: 'Converts HTML into readable plain text (drops scripts/styles, keeps paragraphs and list items, decodes entities) and extracts the title. Use it after fetching a web page, before summarizing or searching it.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ html: S('HTML source') }, ['html']),
    output: O({ title: S('Content of <title> or ""'), text: S('Plain text') }),
    examples: [
      {
        input: { html: '<html><head><title>Status &amp; Uptime</title><style>p{}</style></head><body><h1>All good</h1><p>API: <b>up</b></p><ul><li>DB</li><li>Cache</li></ul><script>x()</script></body></html>' },
        output: { title: 'Status & Uptime', text: 'All good\n\nAPI: up\n\n- DB\n- Cache' },
      },
    ],
    run: (input) => {
      const html = reqString(input, 'html', { max: 2_000_000 });
      const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
      return { title: t ? decodeEntities(t[1]).trim() : '', text: htmlToText(html) };
    },
  },
  {
    id: 'web-extract-links',
    name: 'Extract Links',
    description: 'Lists the links (<a href>) in HTML with their text, resolved against an optional base URL and marked internal/external. Use it to crawl docs, find download links or audit outbound links.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ html: S('HTML source'), baseUrl: S('Base URL for relative links') }, ['html']),
    output: O({ links: A(O({ href: S('URL'), text: S('Link text'), external: B('Different host than baseUrl') }), 'Links'), count: I('Number of links') }),
    examples: [
      {
        input: { html: '<a href="/docs">Docs</a> <a class="x" href="https://other.org/a?b=1">Other <i>site</i></a> <a href="#top">Top</a>', baseUrl: 'https://example.com/home' },
        output: {
          links: [
            { href: 'https://example.com/docs', text: 'Docs', external: false },
            { href: 'https://other.org/a?b=1', text: 'Other site', external: true },
            { href: 'https://example.com/home#top', text: 'Top', external: false },
          ],
          count: 3,
        },
      },
    ],
    run: (input) => {
      const html = reqString(input, 'html', { max: 2_000_000 });
      const baseRaw = optString(input, 'baseUrl', '');
      const base = baseRaw ? parseHttpUrl(baseRaw, 'baseUrl') : null;
      const links: { href: string; text: string; external: boolean }[] = [];
      const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) && links.length < 5000) {
        const rawHref = decodeEntities(m[1] ?? m[2] ?? m[3] ?? '').trim();
        if (!rawHref || /^(javascript|data|vbscript):/i.test(rawHref)) continue;
        let href = rawHref;
        let external = false;
        try {
          const u = base ? new URL(rawHref, base) : new URL(rawHref);
          href = u.href;
          external = base ? u.host !== base.host : true;
        } catch {
          /* keep relative href as is */
        }
        links.push({ href, text: decodeEntities(m[4].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim(), external });
      }
      return { links, count: links.length };
    },
  },
  {
    id: 'web-search',
    name: 'Web Search',
    description: 'Searches the web for a query and returns ranked results with title, URL and snippet (simulated: deterministic mock results on example domains). Use it when the answer needs information that is not in the conversation.',
    category: 'web', risk: 'low', mode: 'simulated',
    input: O({ query: S('Search query'), limit: I('Number of results (1-10)', { default: 3 }) }, ['query']),
    output: O({ query: S('Query'), results: A(O({ rank: I('Rank'), title: S('Title'), url: S('URL'), snippet: S('Snippet') }), 'Results'), simulated: B('Always true') }),
    examples: [
      {
        input: { query: 'kubernetes crashloopbackoff fix', limit: 2 },
        output: {
          query: 'kubernetes crashloopbackoff fix',
          results: [
            { rank: 1, title: 'Kubernetes Crashloopbackoff Fix — Guide', url: 'https://docs.example.com/kubernetes-crashloopbackoff-fix', snippet: 'A practical guide to kubernetes crashloopbackoff fix: causes, step-by-step checks and common fixes.' },
            { rank: 2, title: 'Kubernetes Crashloopbackoff Fix — Q&A', url: 'https://forum.example.org/t/kubernetes-crashloopbackoff-fix', snippet: 'Community answers about kubernetes crashloopbackoff fix, with examples from production systems.' },
          ],
          simulated: true,
        },
      },
    ],
    run: (input) => {
      const query = reqString(input, 'query', { max: 500 }).trim();
      const limit = optNumber(input, 'limit', 3, { min: 1, max: 10, integer: true });
      const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'query';
      const titleCase = query.replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      const templates = [
        { kind: 'Guide', url: `https://docs.example.com/${slug}`, snippet: `A practical guide to ${query}: causes, step-by-step checks and common fixes.` },
        { kind: 'Q&A', url: `https://forum.example.org/t/${slug}`, snippet: `Community answers about ${query}, with examples from production systems.` },
        { kind: 'Blog', url: `https://blog.example.net/posts/${slug}`, snippet: `Lessons learned on ${query} from an engineering team's postmortem.` },
        { kind: 'Reference', url: `https://wiki.example.org/wiki/${slug}`, snippet: `Reference overview of ${query}, definitions and related topics.` },
        { kind: 'Video', url: `https://video.example.com/watch?v=${hashHex(query, 11)}`, snippet: `A 10-minute walkthrough of ${query}.` },
      ];
      const results = Array.from({ length: limit }, (_, i) => {
        const t = templates[i % templates.length];
        const page = Math.floor(i / templates.length);
        return { rank: i + 1, title: `${titleCase} — ${t.kind}${page ? ` (part ${page + 1})` : ''}`, url: page ? `${t.url}${t.url.includes('?') ? '&' : '?'}page=${page + 1}` : t.url, snippet: t.snippet };
      });
      return { query, results, simulated: true };
    },
  },
  {
    id: 'web-user-agent-parse',
    name: 'User-Agent Parse',
    description: 'Identifies browser, version, operating system, device type and bots from a User-Agent string. Use it when analysing access logs or debugging client-specific issues.',
    category: 'web', risk: 'low', mode: 'local',
    input: O({ userAgent: S('User-Agent header value') }, ['userAgent']),
    output: O({ browser: S('Browser name'), version: S('Browser major.minor version'), os: S('Operating system'), device: S('desktop | mobile | tablet | bot'), isBot: B('Crawler/bot') }),
    examples: [
      {
        input: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
        output: { browser: 'Chrome', version: '131.0', os: 'Windows', device: 'desktop', isBot: false },
      },
      {
        input: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' },
        output: { browser: 'Safari', version: '18.1', os: 'iOS', device: 'mobile', isBot: false },
      },
      { input: { userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }, output: { browser: 'Googlebot', version: '2.1', os: 'Unknown', device: 'bot', isBot: true } },
    ],
    run: (input) => {
      const ua = reqString(input, 'userAgent', { max: 2000 });
      const bot = /(googlebot|bingbot|duckduckbot|baiduspider|yandexbot|slurp|crawler|spider|bot\b|curl|wget|python-requests)/i.exec(ua);
      const pick = (re: RegExp) => re.exec(ua);
      let browser = 'Unknown';
      let version = '';
      const rules: [string, RegExp][] = [
        ['Edge', /Edg(?:e|A|iOS)?\/(\d+(?:\.\d+)?)/], ['Opera', /OPR\/(\d+(?:\.\d+)?)/], ['Samsung Internet', /SamsungBrowser\/(\d+(?:\.\d+)?)/],
        ['Firefox', /(?:Firefox|FxiOS)\/(\d+(?:\.\d+)?)/], ['Chrome', /(?:Chrome|CriOS)\/(\d+(?:\.\d+)?)/], ['Safari', /Version\/(\d+(?:\.\d+)?).*Safari/],
      ];
      if (bot) {
        const name = /([A-Za-z-]*bot|curl|wget|python-requests)\/?(\d+(?:\.\d+)?)?/i.exec(ua);
        browser = name ? name[1] : bot[1];
        version = name?.[2] ?? '';
      } else {
        for (const [name, re] of rules) {
          const m = pick(re);
          if (m) { browser = name; version = m[1]; break; }
        }
      }
      const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
        : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown';
      const device = bot ? 'bot' : /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ? 'tablet' : /Mobi|iPhone|Android/.test(ua) ? 'mobile' : 'desktop';
      return { browser, version, os, device, isBot: !!bot };
    },
  },
];
