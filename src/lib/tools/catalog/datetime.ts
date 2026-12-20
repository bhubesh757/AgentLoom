import type { ToolDef } from '../../../types';
import { A, I, N, O, S, fail, oneOf, optNumber, optString, pad, parseDate, reqArray, reqNumber, reqString, round, own } from '../util';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      });
    } catch {
      fail(`Unknown time zone "${tz}" (use an IANA name like "Asia/Kolkata" or "UTC")`);
    }
    fmtCache.set(tz, f);
  }
  return f;
}

export function zonedParts(date: Date, tz: string): Parts {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(date)) parts[p.type] = p.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  return {
    year, month, day, hour, minute: Number(parts.minute), second: Number(parts.second),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** Offset of tz from UTC in minutes at the given instant. */
function offsetMinutes(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

function fmtOffset(min: number): string {
  const sign = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

function localString(p: Parts): string {
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

function humanDuration(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  let s = Math.round(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const parts = [d && `${d}d`, h && `${h}h`, m && `${m}m`, s && `${s}s`].filter(Boolean);
  return sign + (parts.length ? parts.join(' ') : '0s');
}

// ---------- cron ----------
const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] },
  { name: 'dayOfWeek', min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
] as const;

const CRON_ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *',
};

function parseCronField(raw: string, idx: number): Set<number> {
  const def = CRON_FIELDS[idx];
  const out = new Set<number>();
  const toNum = (s: string): number => {
    const up = s.toUpperCase();
    if ('names' in def) {
      const i = (def.names as readonly string[]).indexOf(up);
      if (i >= 0) return i + (def.name === 'month' ? 1 : 0);
    }
    if (!/^\d+$/.test(s)) fail(`Invalid ${def.name} value "${s}"`);
    const n = Number(s);
    if (n < def.min || n > def.max) fail(`${def.name} value ${n} out of range ${def.min}-${def.max}`);
    return n;
  };
  for (const part of raw.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) fail(`Invalid step in ${def.name}: "${part}"`);
    let lo: number;
    let hi: number;
    if (rangePart === '*') { lo = def.min; hi = def.name === 'dayOfWeek' ? 6 : def.max; }
    else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-');
      lo = toNum(a); hi = toNum(b);
      if (lo > hi) fail(`Invalid range in ${def.name}: "${rangePart}"`);
    } else { lo = toNum(rangePart); hi = stepPart === undefined ? lo : (def.name === 'dayOfWeek' ? 6 : def.max); }
    for (let v = lo; v <= hi; v += step) out.add(def.name === 'dayOfWeek' && v === 7 ? 0 : v);
  }
  return out;
}

function describeCron(f: string[]): string {
  const [mi, h, dom, mon, dow] = f;
  const single = (s: string) => /^\d+$/.test(s);
  const parts: string[] = [];
  if (single(mi) && single(h)) parts.push(`At ${pad(Number(h))}:${pad(Number(mi))}`);
  else {
    if (mi === '*') parts.push('Every minute');
    else if (/^\*\/\d+$/.test(mi)) parts.push(`Every ${mi.slice(2)} minutes`);
    else if (single(mi)) parts.push(`At minute ${mi}`);
    else parts.push(`At minutes ${mi}`);
    if (/^\*\/\d+$/.test(h)) parts.push(`every ${h.slice(2)} hours`);
    else if (/^\d+-\d+$/.test(h)) { const [a, b] = h.split('-').map(Number); parts.push(`between ${pad(a)}:00 and ${pad(b)}:59`); }
    else if (h !== '*') parts.push(`past hour ${h}`);
  }
  if (dom !== '*') parts.push(`on day-of-month ${dom}`);
  if (mon !== '*') {
    const names = [...parseCronField(mon, 3)].sort((a, b) => a - b).map((m) => MONTHS[m - 1].slice(0, 3));
    parts.push(`in ${names.join(', ')}`);
  }
  if (dow !== '*') {
    const rng = /^(\w+)-(\w+)$/.exec(dow);
    if (rng) {
      const a = [...parseCronField(rng[1], 4)][0];
      const b = [...parseCronField(rng[2], 4)][0];
      parts.push(`on ${WEEKDAYS[a]} through ${WEEKDAYS[b === 0 && rng[2] === '7' ? 0 : b]}`);
    } else {
      const days = [...parseCronField(dow, 4)].sort((a, b) => a - b).map((d) => WEEKDAYS[d]);
      parts.push(`on ${days.join(', ')}`);
    }
  }
  return parts.join(', ');
}

function nextCronRuns(f: string[], from: Date, count: number): string[] {
  const sets = f.map((x, i) => parseCronField(x, i));
  const domStar = f[2] === '*';
  const dowStar = f[4] === '*';
  const out: string[] = [];
  const t = new Date(Math.floor(from.getTime() / 60000) * 60000 + 60000);
  const limit = 366 * 24 * 60 * 5;
  for (let i = 0; i < limit && out.length < count; i++) {
    const domOk = sets[2].has(t.getUTCDate());
    const dowOk = sets[4].has(t.getUTCDay());
    const dayOk = domStar && dowStar ? true : domStar ? dowOk : dowStar ? domOk : domOk || dowOk;
    if (sets[0].has(t.getUTCMinutes()) && sets[1].has(t.getUTCHours()) && sets[3].has(t.getUTCMonth() + 1) && dayOk) out.push(t.toISOString());
    t.setTime(t.getTime() + 60000);
  }
  return out;
}

// ---------- durations ----------
const DUR_UNITS: Record<string, number> = {
  ms: 0.001, s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400, w: 604800, wk: 604800, week: 604800, weeks: 604800,
};

function parseDuration(s: string): number {
  const t = s.trim();
  const iso = /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(t);
  if (iso && t.length > 1 && !/T$/i.test(t)) {
    const [, w, d, h, m, sec] = iso.map((x) => (x === undefined ? 0 : Number(x))) as number[];
    return w * 604800 + d * 86400 + h * 3600 + m * 60 + sec;
  }
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)/gi;
  let total = 0;
  let consumed = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    const unit = own(DUR_UNITS, m[2].toLowerCase());
    if (unit === undefined) fail(`Unknown duration unit "${m[2]}"`);
    total += Number(m[1]) * unit;
    consumed += m[0];
  }
  if (!consumed || t.replace(/[\s,]|and/g, '').length !== consumed.replace(/\s/g, '').length) fail(`Could not parse duration "${s}" (try "1h30m", "2 days" or "PT1H30M")`);
  return total;
}

function isoDuration(sec: number): string {
  let s = Math.round(sec);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  const time = `${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s ? `${s}S` : ''}`;
  return `P${d ? `${d}D` : ''}${time ? `T${time}` : ''}` === 'P' ? 'PT0S' : `P${d ? `${d}D` : ''}${time ? `T${time}` : ''}`;
}

function parseLocalWallTime(s: string): number[] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s.trim());
  return m ? [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) : null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const datetimeTools: ToolDef[] = [
  {
    id: 'datetime-now',
    name: 'Current Date & Time',
    description: 'Returns the current date and time (or a fixed `now` for reproducible runs) in UTC and in a chosen IANA time zone, with weekday and UTC offset. Use it whenever an answer depends on today\'s date or the local time somewhere.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({ timezone: S('IANA time zone, e.g. Asia/Kolkata', { default: 'UTC' }), now: S('Optional fixed ISO instant to use instead of the clock') }, []),
    output: O({
      iso: S('UTC ISO timestamp'), epochMs: I('Unix epoch milliseconds'), timezone: S('Time zone'), local: S('Local time YYYY-MM-DD HH:mm:ss'),
      date: S('Local date'), time: S('Local time'), weekday: S('Local weekday'), offset: S('UTC offset like +05:30'),
    }),
    examples: [
      {
        input: { timezone: 'Asia/Kolkata', now: '2026-12-20T06:30:00Z' },
        output: { iso: '2026-12-20T06:30:00.000Z', epochMs: 1797748200000, timezone: 'Asia/Kolkata', local: '2026-12-20 12:00:00', date: '2026-12-20', time: '12:00:00', weekday: 'Sunday', offset: '+05:30' },
      },
      { input: { timezone: 'UTC' } },
    ],
    run: (input) => {
      const tz = optString(input, 'timezone', 'UTC');
      const now = input.now === undefined || input.now === null ? new Date() : parseDate(input.now, 'now');
      const p = zonedParts(now, tz);
      const local = localString(p);
      return {
        iso: now.toISOString(), epochMs: now.getTime(), timezone: tz, local,
        date: local.slice(0, 10), time: local.slice(11), weekday: WEEKDAYS[p.weekday], offset: fmtOffset(offsetMinutes(now, tz)),
      };
    },
  },
  {
    id: 'datetime-diff',
    name: 'Date Difference',
    description: 'Computes the elapsed time between two timestamps in ms, seconds, minutes, hours and days, plus a human string. Use it for incident durations, SLA checks or age calculations.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({ start: S('Start ISO timestamp'), end: S('End ISO timestamp') }, ['start', 'end']),
    output: O({ milliseconds: I('end - start in ms'), seconds: N('Seconds'), minutes: N('Minutes'), hours: N('Hours'), days: N('Days'), human: S('e.g. 1d 3h 4m 5s') }),
    examples: [
      {
        input: { start: '2026-01-01T00:00:00Z', end: '2026-01-02T03:04:05Z' },
        output: { milliseconds: 97445000, seconds: 97445, minutes: 1624.08, hours: 27.07, days: 1.13, human: '1d 3h 4m 5s' },
      },
    ],
    run: (input) => {
      const ms = parseDate(input.end, 'end').getTime() - parseDate(input.start, 'start').getTime();
      return { milliseconds: ms, seconds: round(ms / 1000, 3), minutes: round(ms / 60000, 2), hours: round(ms / 3600000, 2), days: round(ms / 86400000, 2), human: humanDuration(ms) };
    },
  },
  {
    id: 'datetime-add',
    name: 'Date Add / Subtract',
    description: 'Adds (or with a negative amount subtracts) seconds, minutes, hours, days, weeks, months or years to a timestamp in UTC, clamping month ends. Use it to compute due dates, expiries or reminder times.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({
      date: S('ISO timestamp'), amount: I('Amount (negative to subtract)'),
      unit: S('Unit', { enum: ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years'] }),
    }, ['date', 'amount', 'unit']),
    output: O({ iso: S('Resulting ISO timestamp'), weekday: S('UTC weekday of the result') }),
    examples: [
      { input: { date: '2026-01-31T10:00:00Z', amount: 1, unit: 'months' }, output: { iso: '2026-02-28T10:00:00.000Z', weekday: 'Saturday' } },
      { input: { date: '2026-12-20T00:00:00Z', amount: -3, unit: 'days' }, output: { iso: '2026-12-17T00:00:00.000Z', weekday: 'Thursday' } },
    ],
    run: (input) => {
      const d = parseDate(input.date, 'date');
      const amount = reqNumber(input, 'amount', { integer: true, min: -1e6, max: 1e6 });
      const unit = oneOf(input, 'unit', ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months', 'years'] as const, 'days');
      const mult: Record<string, number> = { seconds: 1e3, minutes: 6e4, hours: 3.6e6, days: 8.64e7, weeks: 6.048e8 };
      let out: Date;
      if (unit in mult) out = new Date(d.getTime() + amount * mult[unit]);
      else {
        const months = unit === 'months' ? amount : amount * 12;
        const y = d.getUTCFullYear();
        const m = d.getUTCMonth() + months;
        const targetY = y + Math.floor(m / 12);
        const targetM = ((m % 12) + 12) % 12;
        const lastDay = new Date(Date.UTC(targetY, targetM + 1, 0)).getUTCDate();
        out = new Date(Date.UTC(targetY, targetM, Math.min(d.getUTCDate(), lastDay), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()));
      }
      if (Number.isNaN(out.getTime())) fail('Resulting date is out of range');
      return { iso: out.toISOString(), weekday: WEEKDAYS[out.getUTCDay()] };
    },
  },
  {
    id: 'datetime-format',
    name: 'Format Date',
    description: 'Formats a timestamp in a time zone with a pattern (YYYY, MM, DD, HH, mm, ss, MMM, MMMM, ddd, dddd). Use it to show dates in a user\'s local format in messages or reports.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({ date: S('ISO timestamp'), timezone: S('IANA time zone', { default: 'UTC' }), pattern: S('Format pattern', { default: 'YYYY-MM-DD HH:mm:ss' }) }, ['date']),
    output: O({ formatted: S('Formatted date'), timezone: S('Time zone used') }),
    examples: [
      { input: { date: '2026-12-20T06:30:00Z', timezone: 'Asia/Kolkata', pattern: 'dddd, DD MMM YYYY HH:mm' }, output: { formatted: 'Sunday, 20 Dec 2026 12:00', timezone: 'Asia/Kolkata' } },
      { input: { date: '2026-07-04T15:05:09Z' }, output: { formatted: '2026-07-04 15:05:09', timezone: 'UTC' } },
    ],
    run: (input) => {
      const d = parseDate(input.date, 'date');
      const tz = optString(input, 'timezone', 'UTC');
      const pattern = optString(input, 'pattern', 'YYYY-MM-DD HH:mm:ss');
      if (pattern.length > 200) fail('"pattern" is too long');
      const p = zonedParts(d, tz);
      const map: Record<string, string> = {
        YYYY: String(p.year), MMMM: MONTHS[p.month - 1], MMM: MONTHS[p.month - 1].slice(0, 3), MM: pad(p.month), DD: pad(p.day),
        dddd: WEEKDAYS[p.weekday], ddd: WEEKDAYS[p.weekday].slice(0, 3), HH: pad(p.hour), mm: pad(p.minute), ss: pad(p.second),
      };
      return { formatted: pattern.replace(/YYYY|MMMM|MMM|MM|DD|dddd|ddd|HH|mm|ss/g, (t) => map[t]), timezone: tz };
    },
  },
  {
    id: 'datetime-cron-explain',
    name: 'Cron Explain',
    description: 'Explains a 5-field cron expression (or @daily-style alias) in plain English and, given a start time, lists the next run times in UTC. Use it to verify job schedules before deploying them.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({ expression: S('Cron expression, e.g. "*/15 9-17 * * 1-5"'), from: S('Optional ISO start time for next runs'), count: I('How many next runs (1-20)', { default: 3 }) }, ['expression']),
    output: O({ description: S('Plain-English description'), fields: O({}, [], 'Raw fields by name'), nextRuns: A(S('ISO timestamp'), 'Next run times (UTC), empty when no `from`') }),
    examples: [
      {
        input: { expression: '0 9 * * 1-5', from: '2026-12-18T10:00:00Z', count: 3 },
        output: {
          description: 'At 09:00, on Monday through Friday',
          fields: { minute: '0', hour: '9', dayOfMonth: '*', month: '*', dayOfWeek: '1-5' },
          nextRuns: ['2026-12-21T09:00:00.000Z', '2026-12-22T09:00:00.000Z', '2026-12-23T09:00:00.000Z'],
        },
      },
      {
        input: { expression: '*/15 9-17 * * *' },
        output: { description: 'Every 15 minutes, between 09:00 and 17:59', fields: { minute: '*/15', hour: '9-17', dayOfMonth: '*', month: '*', dayOfWeek: '*' }, nextRuns: [] },
      },
    ],
    run: (input) => {
      const raw = reqString(input, 'expression', { max: 200 }).trim();
      const expanded = own(CRON_ALIASES, raw.toLowerCase()) ?? raw;
      const f = expanded.split(/\s+/);
      if (f.length !== 5) fail('Cron expression must have 5 fields: minute hour day-of-month month day-of-week');
      f.forEach((x, i) => parseCronField(x, i));
      const count = optNumber(input, 'count', 3, { min: 1, max: 20, integer: true });
      const nextRuns = input.from === undefined || input.from === null ? [] : nextCronRuns(f, parseDate(input.from, 'from'), count);
      return {
        description: describeCron(f),
        fields: { minute: f[0], hour: f[1], dayOfMonth: f[2], month: f[3], dayOfWeek: f[4] },
        nextRuns,
      };
    },
  },
  {
    id: 'datetime-business-days',
    name: 'Business Days',
    description: 'Counts business days between two dates (inclusive), skipping weekends and given holidays. Use it for SLA deadlines, delivery estimates or leave planning.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({
      start: S('Start date YYYY-MM-DD'), end: S('End date YYYY-MM-DD'),
      holidays: A(S('YYYY-MM-DD'), 'Holiday dates to skip'), weekend: A(I('0=Sun..6=Sat'), 'Weekend days', { default: [0, 6] }),
    }, ['start', 'end']),
    output: O({ businessDays: I('Working days'), calendarDays: I('Calendar days'), weekendDays: I('Weekend days'), holidaysSkipped: I('Holidays on working days') }),
    examples: [
      { input: { start: '2026-12-21', end: '2026-12-31', holidays: ['2026-12-25'] }, output: { businessDays: 8, calendarDays: 11, weekendDays: 2, holidaysSkipped: 1 } },
    ],
    run: (input) => {
      const s = reqString(input, 'start');
      const e = reqString(input, 'end');
      if (!DATE_RE.test(s) || !DATE_RE.test(e)) fail('"start" and "end" must be YYYY-MM-DD');
      const start = parseDate(s + 'T00:00:00Z', 'start');
      const end = parseDate(e + 'T00:00:00Z', 'end');
      if (end < start) fail('"end" must not be before "start"');
      const holidays = new Set(input.holidays === undefined ? [] : reqArray<string>(input, 'holidays'));
      const weekend = new Set(input.weekend === undefined ? [0, 6] : reqArray<number>(input, 'weekend'));
      const calendarDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
      if (calendarDays > 366 * 50) fail('Range too large (max 50 years)');
      let businessDays = 0;
      let weekendDays = 0;
      let holidaysSkipped = 0;
      for (let i = 0; i < calendarDays; i++) {
        const d = new Date(start.getTime() + i * 86400000);
        if (weekend.has(d.getUTCDay())) weekendDays++;
        else if (holidays.has(d.toISOString().slice(0, 10))) holidaysSkipped++;
        else businessDays++;
      }
      return { businessDays, calendarDays, weekendDays, holidaysSkipped };
    },
  },
  {
    id: 'datetime-timezone-convert',
    name: 'Time Zone Convert',
    description: 'Converts a time to another IANA time zone; a wall-clock time without offset is read in the `from` zone. Use it to schedule meetings across regions or read logs in local time.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({
      date: S('ISO timestamp, or wall time "YYYY-MM-DD HH:mm" when `from` is given'), to: S('Target IANA time zone'),
      from: S('Source IANA time zone for wall-clock input', { default: 'UTC' }),
    }, ['date', 'to']),
    output: O({ utc: S('UTC ISO timestamp'), local: S('Local time in target zone'), timezone: S('Target zone'), offset: S('Target UTC offset') }),
    examples: [
      {
        input: { date: '2026-12-20 09:00', from: 'America/New_York', to: 'Asia/Kolkata' },
        output: { utc: '2026-12-20T14:00:00.000Z', local: '2026-12-20 19:30:00', timezone: 'Asia/Kolkata', offset: '+05:30' },
      },
      {
        input: { date: '2026-06-01T12:00:00Z', to: 'Europe/London' },
        output: { utc: '2026-06-01T12:00:00.000Z', local: '2026-06-01 13:00:00', timezone: 'Europe/London', offset: '+01:00' },
      },
    ],
    run: (input) => {
      const raw = reqString(input, 'date');
      const to = reqString(input, 'to');
      const from = optString(input, 'from', 'UTC');
      const wall = parseLocalWallTime(raw);
      let instant: Date;
      if (wall) {
        const guess = Date.UTC(wall[0], wall[1] - 1, wall[2], wall[3], wall[4], wall[5]);
        let ts = guess - offsetMinutes(new Date(guess), from) * 60000;
        ts = guess - offsetMinutes(new Date(ts), from) * 60000;
        instant = new Date(ts);
      } else instant = parseDate(raw, 'date');
      return { utc: instant.toISOString(), local: localString(zonedParts(instant, to)), timezone: to, offset: fmtOffset(offsetMinutes(instant, to)) };
    },
  },
  {
    id: 'datetime-parse-duration',
    name: 'Parse Duration',
    description: 'Parses durations like "1h30m", "2 days 4 hours", "90s" or ISO 8601 "PT1H30M" into seconds and normalized forms. Use it to turn human timeouts or SLA windows into numbers.',
    category: 'datetime', risk: 'low', mode: 'local',
    input: O({ duration: S('Duration text') }, ['duration']),
    output: O({ seconds: N('Total seconds'), milliseconds: N('Total ms'), human: S('Normalized human form'), iso: S('ISO 8601 duration') }),
    examples: [
      { input: { duration: '1h30m' }, output: { seconds: 5400, milliseconds: 5400000, human: '1h 30m', iso: 'PT1H30M' } },
      { input: { duration: 'P1DT2H' }, output: { seconds: 93600, milliseconds: 93600000, human: '1d 2h', iso: 'P1DT2H' } },
      { input: { duration: '2 days and 45 minutes' }, output: { seconds: 175500, milliseconds: 175500000, human: '2d 45m', iso: 'P2DT45M' } },
    ],
    run: (input) => {
      const sec = parseDuration(reqString(input, 'duration', { max: 200 }));
      return { seconds: round(sec, 3), milliseconds: round(sec * 1000, 0), human: humanDuration(sec * 1000), iso: isoDuration(sec) };
    },
  },
];
