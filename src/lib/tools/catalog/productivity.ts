import type { ToolDef } from '../../../types';
import {
  A, B, I, N, O, S, fail, fnv1a, hashHex, isEmail, isPlainObject, oneOf, optNumber, optString, parseDate, reqArray, reqNumber, reqString, round,
} from '../util';

const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
const TICKET_STATUSES = ['New', 'In Progress', 'On Hold', 'Resolved', 'Closed', 'Cancelled'] as const;

function recipients(input: Record<string, unknown>, key: string, required: boolean): string[] {
  const v = input[key];
  if (v === undefined || v === null) {
    if (required) fail(`"${key}" is required`);
    return [];
  }
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,;]/) : fail(`"${key}" must be an email or a list of emails`);
  const out = list.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean);
  if (required && !out.length) fail(`"${key}" must contain at least one email`);
  for (const e of out) if (!isEmail(e)) fail(`Invalid email address in "${key}": ${e}`);
  if (out.length > 50) fail(`"${key}" has too many recipients (max 50)`);
  return out;
}

function ticketId(title: string): string {
  return `INC${String(1_000_000 + (fnv1a(title.trim().toLowerCase()) % 9_000_000))}`;
}

export const productivityTools: ToolDef[] = [
  {
    id: 'productivity-create-ticket',
    name: 'Create Ticket',
    description: 'Creates an incident/service ticket (ServiceNow-style INC number derived from the title) with priority and assignee (simulated ITSM backend). Use it when an issue needs tracking or hand-off to a human team.',
    category: 'productivity', risk: 'medium', mode: 'simulated',
    input: O({
      title: S('Short summary (3-200 chars)'), description: S('Details, steps, impact'),
      priority: S('Priority', { enum: [...PRIORITIES], default: 'P3' }), assignee: S('Assignment group or person'), tags: A(S('Tag'), 'Tags'),
    }, ['title']),
    output: O({ ticketId: S('Ticket number, e.g. INC1234567'), title: S('Title'), priority: S('Priority'), status: S('Status'), assignee: S('Assignee'), url: S('Ticket URL'), simulated: B('Always true') }),
    examples: [
      {
        input: { title: 'Payments API returning 503', priority: 'P1', assignee: 'sre-oncall' },
        output: {
          ticketId: 'INC1409966', title: 'Payments API returning 503', priority: 'P1', status: 'New', assignee: 'sre-oncall',
          url: 'https://itsm.example.com/ticket/INC1409966', tags: [], simulated: true,
        },
      },
    ],
    run: (input) => {
      const title = reqString(input, 'title', { max: 200 }).trim();
      if (title.length < 3) fail('"title" must be at least 3 characters');
      optString(input, 'description', '');
      const priority = oneOf(input, 'priority', PRIORITIES, 'P3');
      const assignee = optString(input, 'assignee', 'unassigned') || 'unassigned';
      const tags = input.tags === undefined ? [] : reqArray<string>(input, 'tags', { max: 20 }).map(String);
      const id = ticketId(title);
      return { ticketId: id, title, priority, status: 'New', assignee, url: `https://itsm.example.com/ticket/${id}`, tags, simulated: true };
    },
  },
  {
    id: 'productivity-update-ticket',
    name: 'Update Ticket',
    description: 'Changes a ticket\'s status and adds a work note (simulated ITSM backend). Use it to record progress, resolution or hand-off on an existing incident.',
    category: 'productivity', risk: 'medium', mode: 'simulated',
    input: O({ ticketId: S('Ticket id, e.g. INC1234567 or OPS-42'), status: S('New status', { enum: [...TICKET_STATUSES] }), comment: S('Work note to add') }, ['ticketId', 'status']),
    output: O({ ticketId: S('Ticket id'), previousStatus: S('Status before'), status: S('Status after'), commentAdded: B('Whether a note was added'), updated: B('Always true'), simulated: B('Always true') }),
    examples: [
      {
        input: { ticketId: 'INC2860651', status: 'Resolved', comment: 'Cleared disk on db-1; service restored.' },
        output: { ticketId: 'INC2860651', previousStatus: 'In Progress', status: 'Resolved', commentAdded: true, updated: true, simulated: true },
      },
    ],
    run: (input) => {
      const id = reqString(input, 'ticketId').trim().toUpperCase();
      if (!/^(?:[A-Z]{2,10}\d{4,}|[A-Z][A-Z0-9]{1,9}-\d+)$/.test(id)) fail('"ticketId" must look like INC1234567 or ABC-123');
      const status = oneOf(input, 'status', TICKET_STATUSES, 'In Progress');
      if (input.status === undefined) fail('"status" is required');
      const comment = optString(input, 'comment', '').trim();
      const previousStatus = ['New', 'In Progress', 'On Hold'][fnv1a(id) % 3];
      return { ticketId: id, previousStatus, status, commentAdded: comment.length > 0, updated: true, simulated: true };
    },
  },
  {
    id: 'productivity-send-email',
    name: 'Send Email',
    description: 'Sends an email to one or more recipients (simulated mail backend; HIGH risk: requires human approval in flows because it speaks for the user). Use it only for messages whose recipients and content the user has confirmed.',
    category: 'productivity', risk: 'high', mode: 'simulated',
    input: O({ to: A(S('Email'), 'Recipients'), subject: S('Subject line'), body: S('Plain-text body'), cc: A(S('Email'), 'Cc recipients') }, ['to', 'subject', 'body']),
    output: O({ status: S('queued'), messageId: S('Message id'), to: A(S('Email'), 'Recipients'), cc: A(S('Email'), 'Cc'), subject: S('Subject'), simulated: B('Always true') }),
    examples: [
      {
        input: { to: ['oncall@example.com'], subject: 'INC2860651 resolved', body: 'The payments API is healthy again.' },
        output: { status: 'queued', messageId: '<0c7ec55e5137@agentloom.local>', to: ['oncall@example.com'], cc: [], subject: 'INC2860651 resolved', simulated: true },
      },
    ],
    run: (input) => {
      const to = recipients(input, 'to', true);
      const cc = recipients(input, 'cc', false);
      const subject = reqString(input, 'subject', { max: 300 });
      if (/[\r\n]/.test(subject)) fail('"subject" must be a single line');
      const body = reqString(input, 'body', { max: 1_000_000 });
      const messageId = `<${hashHex(`${to.join(',')}|${cc.join(',')}|${subject}|${body}`, 12)}@agentloom.local>`;
      return { status: 'queued', messageId, to, cc, subject, simulated: true };
    },
  },
  {
    id: 'productivity-slack-notify',
    name: 'Slack Notify',
    description: 'Posts a message to a Slack channel or user, optionally in a thread (simulated Slack backend). Use it to keep a team channel informed about incident status or task results.',
    category: 'productivity', risk: 'medium', mode: 'simulated',
    input: O({ channel: S('Channel like #sre-alerts or C0123ABCD'), text: S('Message text (Slack mrkdwn)'), threadTs: S('Optional parent message ts to reply in thread') }, ['channel', 'text']),
    output: O({ ok: B('Delivered'), channel: S('Channel'), ts: S('Message timestamp id'), permalink: S('Link to the message'), simulated: B('Always true') }),
    examples: [
      {
        input: { channel: '#sre-alerts', text: ':red_circle: INC2860651 P1 payments API 503s - investigating' },
        output: { ok: true, channel: '#sre-alerts', ts: '1766285780.785722', threadTs: null, permalink: 'https://example.slack.com/archives/sre-alerts/p1766285780785722', simulated: true },
      },
    ],
    run: (input) => {
      const channel = reqString(input, 'channel', { max: 80 }).trim();
      if (!/^(?:[#@][a-z0-9._-]{1,79}|[CDG][A-Z0-9]{6,})$/i.test(channel)) fail('"channel" must look like #channel, @user or a Slack channel id');
      const text = reqString(input, 'text', { max: 40_000 });
      const threadTs = optString(input, 'threadTs', '') || null;
      if (threadTs && !/^\d{10}\.\d{6}$/.test(threadTs)) fail('"threadTs" must look like 1700000000.123456');
      const h = fnv1a(`${channel}|${threadTs ?? ''}|${text}`);
      const ts = `${1766000000 + (h % 1_000_000)}.${String((h >>> 3) % 1_000_000).padStart(6, '0')}`;
      return { ok: true, channel, ts, threadTs, permalink: `https://example.slack.com/archives/${channel.replace(/^[#@]/, '')}/p${ts.replace('.', '')}`, simulated: true };
    },
  },
  {
    id: 'productivity-create-calendar-event',
    name: 'Create Calendar Event',
    description: 'Creates a calendar event with title, time and attendees (simulated calendar backend; invites would be sent to attendees). Use it to book a meeting or post-incident review once the time and attendees are agreed.',
    category: 'productivity', risk: 'medium', mode: 'simulated',
    input: O({
      title: S('Event title'), start: S('Start ISO timestamp'), durationMinutes: I('Duration (5-1440)', { default: 30 }),
      attendees: A(S('Email'), 'Attendee emails'), location: S('Room or video link'),
    }, ['title', 'start']),
    output: O({ eventId: S('Event id'), title: S('Title'), start: S('Start ISO'), end: S('End ISO'), attendees: A(S('Email'), 'Attendees'), simulated: B('Always true') }),
    examples: [
      {
        input: { title: 'Postmortem: payments outage', start: '2026-12-22T09:30:00Z', durationMinutes: 45, attendees: ['sre@example.com', 'payments@example.com'] },
        output: {
          eventId: 'evt-0522b968d23b', title: 'Postmortem: payments outage', start: '2026-12-22T09:30:00.000Z', end: '2026-12-22T10:15:00.000Z',
          attendees: ['sre@example.com', 'payments@example.com'], location: null, simulated: true,
        },
      },
    ],
    run: (input) => {
      const title = reqString(input, 'title', { max: 300 });
      const start = parseDate(input.start, 'start');
      const minutes = optNumber(input, 'durationMinutes', 30, { min: 5, max: 1440, integer: true });
      const attendees = recipients(input, 'attendees', false);
      const location = optString(input, 'location', '') || null;
      const end = new Date(start.getTime() + minutes * 60000);
      return {
        eventId: `evt-${hashHex(`${title}|${start.toISOString()}`, 12)}`, title, start: start.toISOString(), end: end.toISOString(),
        attendees, location, simulated: true,
      };
    },
  },
  {
    id: 'productivity-free-slots',
    name: 'Find Free Slots',
    description: 'Finds free time gaps of at least N minutes inside a window, given a list of busy intervals (overlaps merged). Use it to propose meeting times or plan maintenance windows.',
    category: 'productivity', risk: 'low', mode: 'local',
    input: O({
      windowStart: S('Window start ISO'), windowEnd: S('Window end ISO'), durationMinutes: I('Minimum slot length', { default: 30 }),
      busy: A(O({ start: S('ISO'), end: S('ISO') }, ['start', 'end']), 'Busy intervals'),
    }, ['windowStart', 'windowEnd', 'busy']),
    output: O({ slots: A(O({ start: S('ISO'), end: S('ISO'), minutes: I('Length') }), 'Free slots'), totalFreeMinutes: I('Sum of free minutes in returned slots') }),
    examples: [
      {
        input: {
          windowStart: '2026-12-21T09:00:00Z', windowEnd: '2026-12-21T17:00:00Z', durationMinutes: 60,
          busy: [{ start: '2026-12-21T10:00:00Z', end: '2026-12-21T11:00:00Z' }, { start: '2026-12-21T10:30:00Z', end: '2026-12-21T12:00:00Z' }, { start: '2026-12-21T15:00:00Z', end: '2026-12-21T16:30:00Z' }],
        },
        output: {
          slots: [
            { start: '2026-12-21T09:00:00.000Z', end: '2026-12-21T10:00:00.000Z', minutes: 60 },
            { start: '2026-12-21T12:00:00.000Z', end: '2026-12-21T15:00:00.000Z', minutes: 180 },
          ],
          totalFreeMinutes: 240,
        },
      },
    ],
    run: (input) => {
      const ws = parseDate(input.windowStart, 'windowStart').getTime();
      const we = parseDate(input.windowEnd, 'windowEnd').getTime();
      if (we <= ws) fail('"windowEnd" must be after "windowStart"');
      const minMs = optNumber(input, 'durationMinutes', 30, { min: 1, max: 100_000, integer: true }) * 60000;
      const busy = reqArray(input, 'busy', { max: 10_000 }).map((b, i) => {
        if (!isPlainObject(b)) fail(`busy[${i}] must be an object with start and end`);
        const s = parseDate(b.start, `busy[${i}].start`).getTime();
        const e = parseDate(b.end, `busy[${i}].end`).getTime();
        if (e < s) fail(`busy[${i}] ends before it starts`);
        return [Math.max(s, ws), Math.min(e, we)] as [number, number];
      }).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const b of busy) {
        const last = merged[merged.length - 1];
        if (last && b[0] <= last[1]) last[1] = Math.max(last[1], b[1]);
        else merged.push([...b]);
      }
      const slots: { start: string; end: string; minutes: number }[] = [];
      let cursor = ws;
      for (const [s, e] of [...merged, [we, we] as [number, number]]) {
        if (s - cursor >= minMs) slots.push({ start: new Date(cursor).toISOString(), end: new Date(s).toISOString(), minutes: Math.round((s - cursor) / 60000) });
        cursor = Math.max(cursor, e);
      }
      return { slots, totalFreeMinutes: slots.reduce((a, s) => a + s.minutes, 0) };
    },
  },
  {
    id: 'productivity-action-items',
    name: 'Extract Action Items',
    description: 'Pulls action items from meeting notes or chat (checkboxes, TODO/Action: lines, "X will ..." sentences) with owner and due date when stated. Use it after meetings or incident calls to create follow-up tasks.',
    category: 'productivity', risk: 'low', mode: 'local',
    input: O({ text: S('Meeting notes or transcript') }, ['text']),
    output: O({ items: A(O({ task: S('What to do'), owner: S('Owner or null'), due: S('Due text or null') }), 'Action items'), count: I('Number of items') }),
    examples: [
      {
        input: { text: 'Notes:\n- [ ] Rotate DB credentials by Friday\n- [x] Update status page\nTODO: add disk alert for db-2\nAsha will write the postmortem by 2026-12-23\nWe discussed lunch.' },
        output: {
          items: [
            { task: 'Rotate DB credentials by Friday', owner: null, due: 'Friday' },
            { task: 'add disk alert for db-2', owner: null, due: null },
            { task: 'write the postmortem by 2026-12-23', owner: 'Asha', due: '2026-12-23' },
          ],
          count: 3,
        },
      },
    ],
    run: (input) => {
      const text = reqString(input, 'text', { max: 1_000_000 });
      const items: { task: string; owner: string | null; due: string | null }[] = [];
      const dueOf = (s: string) => {
        const m = /\b(?:by|before|due(?: on)?|until)\s+(\d{4}-\d{2}-\d{2}|(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|tonight|eod|eow|next week|end of (?:day|week|month)|\d{1,2}(?:st|nd|rd|th)?\s+\w+)/i.exec(s);
        return m ? m[1] : null;
      };
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        let task: string | null = null;
        let owner: string | null = null;
        let m: RegExpExecArray | null;
        if (/^[-*]?\s*\[[xX]\]/.test(line)) continue; // already done
        if ((m = /^[-*]?\s*\[ \]\s*(.+)$/.exec(line))) task = m[1];
        else if ((m = /^(?:[-*]\s*)?(?:TODO|Action(?: item)?|AI|Follow[- ]up)\s*[:-]\s*(.+)$/i.exec(line))) task = m[1];
        else if ((m = /^(?:[-*]\s*)?@?([A-Z][\w.-]*)\s+(?:will|to|needs to|should)\s+(.+?)\.?$/.exec(line))) { owner = m[1]; task = m[2]; }
        if (!task) continue;
        const ownerInTask = /^@(\w+)\s*[:-]?\s*(.+)$/.exec(task);
        if (!owner && ownerInTask) { owner = ownerInTask[1]; task = ownerInTask[2]; }
        task = task.replace(/\s*\.$/, '').trim();
        items.push({ task, owner, due: dueOf(task) });
      }
      return { items, count: items.length };
    },
  },
  {
    id: 'productivity-meeting-cost',
    name: 'Meeting Cost',
    description: 'Estimates the cost of a meeting from attendee count, duration and an hourly rate. Use it to justify shorter meetings or to compare the cost of an incident bridge call.',
    category: 'productivity', risk: 'low', mode: 'local',
    input: O({ attendees: I('Number of attendees'), durationMinutes: N('Duration in minutes'), hourlyRate: N('Average loaded hourly cost per person'), currency: S('Currency code', { default: 'USD' }) }, ['attendees', 'durationMinutes', 'hourlyRate']),
    output: O({ cost: N('Total cost'), perMinute: N('Cost per minute'), personHours: N('Person-hours'), currency: S('Currency') }),
    examples: [
      { input: { attendees: 6, durationMinutes: 60, hourlyRate: 50 }, output: { cost: 300, perMinute: 5, personHours: 6, currency: 'USD' } },
      { input: { attendees: 8, durationMinutes: 45, hourlyRate: 2500, currency: 'INR' }, output: { cost: 15000, perMinute: 333.33, personHours: 6, currency: 'INR' } },
    ],
    run: (input) => {
      const n = reqNumber(input, 'attendees', { min: 1, max: 100_000, integer: true });
      const minutes = reqNumber(input, 'durationMinutes', { min: 0, max: 100_000 });
      const rate = reqNumber(input, 'hourlyRate', { min: 0 });
      const currency = optString(input, 'currency', 'USD').toUpperCase();
      const cost = (n * minutes * rate) / 60;
      return { cost: round(cost, 2), perMinute: round((n * rate) / 60, 2), personHours: round((n * minutes) / 60, 2), currency };
    },
  },
  {
    id: 'productivity-timebox-plan',
    name: 'Timebox Plan',
    description: 'Lays out tasks back-to-back from a start time with breaks between them, returning a schedule with start/end times. Use it to plan a focused work session, a runbook execution or a maintenance window.',
    category: 'productivity', risk: 'low', mode: 'local',
    input: O({
      start: S('Start ISO timestamp'), tasks: A(O({ name: S('Task'), minutes: I('Minutes') }, ['name', 'minutes']), 'Tasks in order'),
      breakMinutes: I('Break between tasks', { default: 5 }),
    }, ['start', 'tasks']),
    output: O({ schedule: A(O({ name: S('Task'), start: S('ISO'), end: S('ISO') }), 'Schedule'), end: S('Finish time ISO'), totalMinutes: I('Total minutes incl. breaks') }),
    examples: [
      {
        input: { start: '2026-12-21T09:00:00Z', tasks: [{ name: 'Triage alerts', minutes: 25 }, { name: 'Fix disk alert', minutes: 50 }], breakMinutes: 5 },
        output: {
          schedule: [
            { name: 'Triage alerts', start: '2026-12-21T09:00:00.000Z', end: '2026-12-21T09:25:00.000Z' },
            { name: 'Fix disk alert', start: '2026-12-21T09:30:00.000Z', end: '2026-12-21T10:20:00.000Z' },
          ],
          end: '2026-12-21T10:20:00.000Z', totalMinutes: 80,
        },
      },
    ],
    run: (input) => {
      let t = parseDate(input.start, 'start').getTime();
      const t0 = t;
      const brk = optNumber(input, 'breakMinutes', 5, { min: 0, max: 600, integer: true });
      const tasks = reqArray(input, 'tasks', { min: 1, max: 500 });
      const schedule = tasks.map((task, i) => {
        if (!isPlainObject(task) || typeof task.name !== 'string' || typeof task.minutes !== 'number' || task.minutes <= 0) {
          fail(`tasks[${i}] must have a name and positive minutes`);
        }
        if (i > 0) t += brk * 60000;
        const start = new Date(t).toISOString();
        t += task.minutes * 60000;
        return { name: task.name, start, end: new Date(t).toISOString() };
      });
      return { schedule, end: new Date(t).toISOString(), totalMinutes: Math.round((t - t0) / 60000) };
    },
  },
];
