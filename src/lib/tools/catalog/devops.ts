import type { ToolDef } from '../../../types';
import {
  A, B, I, N, O, S, fail, fnv1a, hashHex, isPlainObject, numberArray, oneOf, optBool, optNumber, optString, parseHttpUrl, reqArray, reqNumber, reqString, round, own,
} from '../util';

// ---------- logs ----------
const LEVEL_MAP: Record<string, string> = {
  TRACE: 'TRACE', DEBUG: 'DEBUG', INFO: 'INFO', NOTICE: 'INFO', WARN: 'WARN', WARNING: 'WARN',
  ERROR: 'ERROR', ERR: 'ERROR', FATAL: 'FATAL', CRITICAL: 'FATAL', CRIT: 'FATAL', PANIC: 'FATAL',
};
const LEVEL_RE = /\b(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC)\b/i;
const TS_RE = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?/;

type LogEntry = { line: number; timestamp: string | null; level: string; message: string };

function parseLogLine(raw: string, line: number): LogEntry {
  const t = raw.trim();
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t) as Record<string, unknown>;
      if (isPlainObject(o)) {
        const lvl = String(o.level ?? o.lvl ?? o.severity ?? '').toUpperCase();
        const ts = o.timestamp ?? o.time ?? o.ts ?? o['@timestamp'];
        return {
          line,
          timestamp: ts === undefined ? null : String(ts),
          level: own(LEVEL_MAP, lvl) ?? 'UNKNOWN',
          message: String(o.msg ?? o.message ?? t),
        };
      }
    } catch { /* fall through to text parsing */ }
  }
  let rest = t;
  let timestamp: string | null = null;
  const ts = TS_RE.exec(rest);
  if (ts) { timestamp = ts[1]; rest = rest.slice(ts[0].length); }
  rest = rest.replace(/^[\s\]|:-]+/, '');
  let level = 'UNKNOWN';
  const lead = /^\[?(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRITICAL|CRIT|PANIC)\]?[\s:|-]*/i.exec(rest);
  if (lead) { level = own(LEVEL_MAP, lead[1].toUpperCase()) ?? 'UNKNOWN'; rest = rest.slice(lead[0].length); }
  else {
    const any = LEVEL_RE.exec(rest);
    if (any) level = own(LEVEL_MAP, any[1].toUpperCase()) ?? 'UNKNOWN';
  }
  return { line, timestamp, level, message: rest.trim() };
}

// ---------- alerts ----------
const SEVERITY_RANK: Record<string, number> = { critical: 6, p1: 6, high: 5, p2: 5, error: 4, major: 4, warning: 3, medium: 3, p3: 3, minor: 2, low: 2, p4: 2, info: 1, p5: 1 };

// ---------- runbooks ----------
type Runbook = { id: string; title: string; keywords: string[]; steps: string[]; escalation: string };
const RUNBOOKS: Runbook[] = [
  {
    id: 'RB-K8S-CRASHLOOP', title: 'Pod in CrashLoopBackOff', keywords: ['crashloop', 'crashloopbackoff', 'pod crash', 'back-off restarting'],
    steps: [
      'kubectl get pods -n <ns> to find the crashing pod and its restart count',
      'kubectl describe pod <pod> -n <ns> and read the Events section',
      'kubectl logs <pod> -n <ns> --previous to read the last crash output',
      'Check for OOMKilled, failing liveness probes, missing ConfigMaps/Secrets or bad image tags',
      'Roll back the last deployment (kubectl rollout undo) if the crash started after a release',
    ],
    escalation: 'Page the owning service team if not resolved in 30 minutes',
  },
  {
    id: 'RB-HTTP-5XX', title: 'Elevated 5xx error rate', keywords: ['5xx', '500', '502', '503', '504', 'error rate', 'server error'],
    steps: [
      'Confirm the error rate and affected endpoints in the APM / load balancer dashboard',
      'Correlate the start time with recent deployments, config changes or feature flags',
      'Check upstream dependencies (database, cache, third-party APIs) for errors or timeouts',
      'Inspect application logs for stack traces around the spike',
      'Roll back or disable the offending change; scale out if caused by saturation',
    ],
    escalation: 'Declare an incident if 5xx rate > 5% for more than 10 minutes',
  },
  {
    id: 'RB-LATENCY', title: 'High latency / slow responses', keywords: ['latency', 'slow', 'p99', 'p95', 'response time', 'timeout'],
    steps: [
      'Identify which percentile (p50/p95/p99) and which endpoints are affected',
      'Check CPU, memory and connection-pool saturation on the service',
      'Look for slow database queries, lock contention or cache miss spikes',
      'Check downstream dependency latency and network errors',
      'Scale out, enable caching or shed load while the root cause is fixed',
    ],
    escalation: 'Escalate to the database team if slow queries are the cause',
  },
  {
    id: 'RB-CPU', title: 'High CPU utilisation', keywords: ['cpu', 'load average', 'throttl'],
    steps: [
      'Confirm sustained CPU > threshold on the host/pod (not a short spike)',
      'Find the top processes or containers (top, kubectl top pods)',
      'Check for traffic spikes, runaway loops, or expensive background jobs',
      'Capture a profile or thread dump if a single process dominates',
      'Scale horizontally or raise CPU limits; restart only if the process is stuck',
    ],
    escalation: 'Escalate if CPU stays above 90% for 15 minutes after scaling',
  },
  {
    id: 'RB-MEMORY', title: 'High memory / OOM', keywords: ['memory', 'oom', 'out of memory', 'heap', 'swap'],
    steps: [
      'Confirm memory growth trend and whether pods were OOMKilled',
      'Compare memory usage with configured requests/limits',
      'Look for memory leaks: growing caches, unbounded queues, large payloads',
      'Capture a heap dump from one instance before restarting',
      'Raise limits temporarily or restart affected instances one at a time',
    ],
    escalation: 'Escalate to the owning team with the heap dump attached',
  },
  {
    id: 'RB-DISK', title: 'Disk space low', keywords: ['disk', 'filesystem', 'no space', 'inode', 'volume full'],
    steps: [
      'Check usage with df -h and inodes with df -i',
      'Find the largest directories with du -sh /* | sort -h',
      'Clean rotated logs, temp files and old container images (docker system prune)',
      'Verify log rotation and retention policies are working',
      'Expand the volume if usage growth is legitimate',
    ],
    escalation: 'Escalate if the disk will fill within 4 hours at the current rate',
  },
];

const GENERIC_RUNBOOK: Runbook = {
  id: 'RB-GENERIC', title: 'Generic alert triage', keywords: [],
  steps: [
    'Acknowledge the alert and check whether it is still firing',
    'Identify the affected service, environment and customer impact',
    'Check recent deployments and configuration changes',
    'Review dashboards and logs around the alert start time',
    'Escalate to the service owner if the cause is unclear within 15 minutes',
  ],
  escalation: 'Escalate to the on-call service owner',
};

function ipToInt(ip: string): number {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) fail(`Invalid IPv4 address "${ip}"`);
  return parts.reduce((acc, p) => ((acc << 8) | Number(p)) >>> 0, 0);
}
const intToIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');

const ENVIRONMENTS = ['dev', 'staging', 'prod'] as const;

export const devopsTools: ToolDef[] = [
  {
    id: 'devops-log-parse',
    name: 'Log Parser',
    description: 'Parses raw log lines (plain text or JSON lines) into timestamp, level and message and counts entries per level. Use it as the first step when investigating an incident from pasted logs.',
    category: 'devops', risk: 'low', mode: 'local',
    input: O({ logs: S('Log text, one entry per line'), level: S('Optional level filter, e.g. ERROR') }, ['logs']),
    output: O({
      entries: A(O({ line: I('1-based line'), timestamp: S('Timestamp or null'), level: S('Normalized level'), message: S('Message') }), 'Parsed entries'),
      counts: O({}, [], 'Entries per level'), total: I('Parsed non-empty lines'),
    }),
    examples: [
      {
        input: { logs: '2026-12-20T10:00:00Z INFO Service started\n2026-12-20T10:01:00Z ERROR db timeout after 30s\n\n[2026-12-20 10:02:00] WARN: disk 85% full\n{"level":"error","ts":"2026-12-20T10:03:00Z","msg":"payment failed"}' },
        output: {
          entries: [
            { line: 1, timestamp: '2026-12-20T10:00:00Z', level: 'INFO', message: 'Service started' },
            { line: 2, timestamp: '2026-12-20T10:01:00Z', level: 'ERROR', message: 'db timeout after 30s' },
            { line: 4, timestamp: '2026-12-20 10:02:00', level: 'WARN', message: 'disk 85% full' },
            { line: 5, timestamp: '2026-12-20T10:03:00Z', level: 'ERROR', message: 'payment failed' },
          ],
          counts: { INFO: 1, ERROR: 2, WARN: 1 },
          total: 4,
        },
      },
    ],
    run: (input) => {
      const logs = reqString(input, 'logs', { max: 10_000_000 });
      const filter = input.level === undefined ? null : own(LEVEL_MAP, reqString(input, 'level').toUpperCase()) ?? fail(`Unknown level filter "${String(input.level)}"`);
      const all: LogEntry[] = [];
      logs.split(/\r?\n/).forEach((l, i) => { if (l.trim()) all.push(parseLogLine(l, i + 1)); });
      const counts: Record<string, number> = {};
      for (const e of all) counts[e.level] = (counts[e.level] ?? 0) + 1;
      const entries = (filter ? all.filter((e) => e.level === filter) : all).slice(0, 5000);
      return { entries, counts, total: all.length };
    },
  },
  {
    id: 'devops-alert-dedupe',
    name: 'Alert Deduplication',
    description: 'Groups duplicate alerts by fingerprint (given, or derived from name + service + labels), with counts, highest severity and first/last seen, sorted by severity. Use it to cut alert noise before creating incidents or paging.',
    category: 'devops', risk: 'low', mode: 'local',
    input: O({
      alerts: A(O({ name: S('Alert name'), service: S('Service'), severity: S('Severity'), labels: O({}, [], 'Labels'), fingerprint: S('Optional fingerprint'), timestamp: S('ISO time') }, ['name']), 'Alerts'),
      ignoreLabels: A(S('Label key'), 'Label keys to ignore when fingerprinting (e.g. pod, instance)'),
    }, ['alerts']),
    output: O({
      groups: A(O({ fingerprint: S('Fingerprint'), name: S('Alert name'), service: S('Service'), severity: S('Highest severity'), count: I('Occurrences'), firstSeen: S('Earliest timestamp'), lastSeen: S('Latest timestamp') }), 'Unique alert groups'),
      totalAlerts: I('Input alerts'), uniqueAlerts: I('Groups'), duplicatesRemoved: I('totalAlerts - uniqueAlerts'),
    }),
    examples: [
      {
        input: {
          alerts: [
            { name: 'HighCPU', service: 'api', severity: 'warning', labels: { pod: 'api-1' }, timestamp: '2026-12-20T10:00:00Z' },
            { name: 'DiskFull', service: 'db', severity: 'critical', timestamp: '2026-12-20T10:01:00Z' },
            { name: 'HighCPU', service: 'api', severity: 'high', labels: { pod: 'api-2' }, timestamp: '2026-12-20T10:05:00Z' },
            { name: 'DiskFull', service: 'db', severity: 'critical', timestamp: '2026-12-20T10:02:00Z' },
            { name: 'DiskFull', service: 'db', severity: 'critical', timestamp: '2026-12-20T10:03:00Z' },
          ],
          ignoreLabels: ['pod'],
        },
        output: {
          groups: [
            { fingerprint: 'f75a4faf', name: 'DiskFull', service: 'db', severity: 'critical', count: 3, firstSeen: '2026-12-20T10:01:00Z', lastSeen: '2026-12-20T10:03:00Z' },
            { fingerprint: '78397163', name: 'HighCPU', service: 'api', severity: 'high', count: 2, firstSeen: '2026-12-20T10:00:00Z', lastSeen: '2026-12-20T10:05:00Z' },
          ],
          totalAlerts: 5, uniqueAlerts: 2, duplicatesRemoved: 3,
        },
      },
    ],
    run: (input) => {
      const alerts = reqArray(input, 'alerts', { max: 100_000 });
      const ignore = new Set(input.ignoreLabels === undefined ? [] : reqArray<string>(input, 'ignoreLabels'));
      type G = { fingerprint: string; name: string; service: string; severity: string; count: number; firstSeen: string | null; lastSeen: string | null; order: number };
      const groups = new Map<string, G>();
      alerts.forEach((a, i) => {
        if (!isPlainObject(a)) fail(`alerts[${i}] must be an object`);
        if (typeof a.name !== 'string' || !a.name) fail(`alerts[${i}].name is required`);
        const service = typeof a.service === 'string' ? a.service : '';
        const labels = isPlainObject(a.labels) ? a.labels : {};
        const labelKey = Object.keys(labels).filter((k) => !ignore.has(k)).sort().map((k) => `${k}=${String(labels[k])}`).join(',');
        const fp = typeof a.fingerprint === 'string' && a.fingerprint ? a.fingerprint : hashHex(`${a.name}|${service}|${labelKey}`, 8);
        const sev = typeof a.severity === 'string' ? a.severity.toLowerCase() : 'unknown';
        const ts = typeof a.timestamp === 'string' ? a.timestamp : null;
        const g = groups.get(fp);
        if (!g) {
          groups.set(fp, { fingerprint: fp, name: a.name, service, severity: sev, count: 1, firstSeen: ts, lastSeen: ts, order: i });
          return;
        }
        g.count++;
        if ((own(SEVERITY_RANK, sev) ?? 0) > (own(SEVERITY_RANK, g.severity) ?? 0)) g.severity = sev;
        if (ts) {
          if (!g.firstSeen || Date.parse(ts) < Date.parse(g.firstSeen)) g.firstSeen = ts;
          if (!g.lastSeen || Date.parse(ts) > Date.parse(g.lastSeen)) g.lastSeen = ts;
        }
      });
      const sorted = [...groups.values()]
        .sort((x, y) => (own(SEVERITY_RANK, y.severity) ?? 0) - (own(SEVERITY_RANK, x.severity) ?? 0) || y.count - x.count || x.order - y.order)
        .map(({ order: _order, ...g }) => g);
      return { groups: sorted, totalAlerts: alerts.length, uniqueAlerts: sorted.length, duplicatesRemoved: alerts.length - sorted.length };
    },
  },
  {
    id: 'devops-runbook-lookup',
    name: 'Runbook Lookup',
    description: 'Finds the runbook for an alert by keyword (cpu, memory/oom, disk, 5xx, latency, pod crashloop) and returns its steps and escalation path (simulated runbook store). Use it right after an alert fires to guide remediation.',
    category: 'devops', risk: 'low', mode: 'simulated',
    input: O({ alert: S('Alert name or description, e.g. "HighCPUUsage on api"') }, ['alert']),
    output: O({ found: B('True if a specific runbook matched'), matchedKeyword: S('Keyword that matched, or null'), runbook: O({ id: S('Runbook id'), title: S('Title'), steps: A(S('Step'), 'Steps'), escalation: S('Escalation') }), simulated: B('Always true') }),
    examples: [
      {
        input: { alert: 'KubePodCrashLooping: payments-api pod crashloop in prod' },
        output: {
          found: true, matchedKeyword: 'crashloop',
          runbook: {
            id: 'RB-K8S-CRASHLOOP', title: 'Pod in CrashLoopBackOff',
            steps: [
              'kubectl get pods -n <ns> to find the crashing pod and its restart count',
              'kubectl describe pod <pod> -n <ns> and read the Events section',
              'kubectl logs <pod> -n <ns> --previous to read the last crash output',
              'Check for OOMKilled, failing liveness probes, missing ConfigMaps/Secrets or bad image tags',
              'Roll back the last deployment (kubectl rollout undo) if the crash started after a release',
            ],
            escalation: 'Page the owning service team if not resolved in 30 minutes',
          },
          simulated: true,
        },
      },
      {
        input: { alert: 'Certificate expiring soon' },
        output: {
          found: false, matchedKeyword: null,
          runbook: {
            id: 'RB-GENERIC', title: 'Generic alert triage',
            steps: [
              'Acknowledge the alert and check whether it is still firing',
              'Identify the affected service, environment and customer impact',
              'Check recent deployments and configuration changes',
              'Review dashboards and logs around the alert start time',
              'Escalate to the service owner if the cause is unclear within 15 minutes',
            ],
            escalation: 'Escalate to the on-call service owner',
          },
          simulated: true,
        },
      },
    ],
    run: (input) => {
      const alert = reqString(input, 'alert', { max: 2000 }).toLowerCase();
      for (const rb of RUNBOOKS) {
        const kw = rb.keywords.find((k) => alert.includes(k));
        if (kw) {
          const { keywords: _k, ...runbook } = rb;
          return { found: true, matchedKeyword: kw, runbook, simulated: true };
        }
      }
      const { keywords: _k, ...runbook } = GENERIC_RUNBOOK;
      return { found: false, matchedKeyword: null, runbook, simulated: true };
    },
  },
  {
    id: 'devops-restart-service',
    name: 'Restart Service',
    description: 'Restarts a service in an environment (simulated; HIGH risk: needs human approval in flows). Use it only after diagnosis shows a restart is the right remediation, and set dryRun to preview.',
    category: 'devops', risk: 'high', mode: 'simulated',
    input: O({
      service: S('Service name'), environment: S('Target environment', { enum: [...ENVIRONMENTS] }),
      reason: S('Why the restart is needed (recorded in the audit log)'), dryRun: B('Only describe what would happen', { default: false }),
    }, ['service', 'environment']),
    output: O({
      status: S('restarted | dry-run'), service: S('Service'), environment: S('Environment'), restartId: S('Audit id'),
      previousPid: I('Old process id'), newPid: I('New process id (null for dry run)'), durationMs: I('Restart duration'), simulated: B('Always true'),
    }),
    examples: [
      {
        input: { service: 'payments-api', environment: 'staging', reason: 'memory leak' },
        output: { status: 'restarted', service: 'payments-api', environment: 'staging', restartId: 'rst-a1250d5a', previousPid: 21026, newPid: 22280, durationMs: 2281, reason: 'memory leak', simulated: true },
      },
    ],
    run: (input) => {
      const service = reqString(input, 'service', { max: 200 });
      if (!/^[a-z0-9][a-z0-9-_.]*$/i.test(service)) fail('"service" may contain only letters, digits, "-", "_" and "."');
      const environment = oneOf(input, 'environment', ENVIRONMENTS, 'dev');
      if (input.environment === undefined) fail('"environment" is required');
      const reason = optString(input, 'reason', '');
      const dryRun = optBool(input, 'dryRun', false);
      const key = `${service}@${environment}`;
      const h = fnv1a(key);
      const previousPid = 1000 + (h % 30000);
      return {
        status: dryRun ? 'dry-run' : 'restarted', service, environment, restartId: `rst-${hashHex(key, 8)}`,
        previousPid, newPid: dryRun ? null : previousPid + 1 + ((h >>> 16) % 5000), durationMs: dryRun ? 0 : 1500 + ((h >>> 8) % 6000),
        reason: reason || null, simulated: true,
      };
    },
  },
  {
    id: 'devops-k8s-pod-status',
    name: 'Kubernetes Pod Status',
    description: 'Lists pods of a Kubernetes deployment with phase, readiness, restarts, age and node (simulated cluster data). Use it to check whether a service is healthy before or after remediation.',
    category: 'devops', risk: 'low', mode: 'simulated',
    input: O({ deployment: S('Deployment / app name'), namespace: S('Namespace', { default: 'default' }), replicas: I('Expected replicas (1-10)', { default: 3 }) }, ['deployment']),
    output: O({
      namespace: S('Namespace'), deployment: S('Deployment'),
      pods: A(O({ name: S('Pod name'), status: S('Running | Pending | CrashLoopBackOff'), ready: S('ready/total containers'), restarts: I('Restart count'), age: S('Age'), node: S('Node') }), 'Pods'),
      summary: O({ running: I('Running'), notReady: I('Not ready'), totalRestarts: I('Restarts') }), healthy: B('All pods running and ready'), simulated: B('Always true'),
    }),
    examples: [
      {
        input: { deployment: 'checkout', namespace: 'shop', replicas: 2 },
        output: {
          namespace: 'shop', deployment: 'checkout',
          pods: [
            { name: 'checkout-06a378663-4r4mw', status: 'Running', ready: '1/1', restarts: 1, age: '2d22h', node: 'node-2' },
            { name: 'checkout-06a378663-r8n4q', status: 'Running', ready: '1/1', restarts: 0, age: '2d22h', node: 'node-3' },
          ],
          summary: { running: 2, notReady: 0, totalRestarts: 1 }, healthy: true, simulated: true,
        },
      },
    ],
    run: (input) => {
      const deployment = reqString(input, 'deployment', { max: 63 });
      if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(deployment)) fail('"deployment" must be a valid DNS-1123 name (lowercase letters, digits, "-")');
      const namespace = optString(input, 'namespace', 'default');
      const replicas = optNumber(input, 'replicas', 3, { min: 1, max: 10, integer: true });
      const base = `${namespace}/${deployment}`;
      const rs = hashHex(base, 9).replace(/[^a-z0-9]/g, '');
      const chars = 'bcdfghjklmnpqrstvwxz2456789';
      const broken = /crash|broken|fail/.test(deployment);
      const h0 = fnv1a(base);
      const age = `${(h0 % 9) + 1}d${(h0 >>> 4) % 24}h`;
      const pods = Array.from({ length: replicas }, (_, i) => {
        const h = fnv1a(`${base}#${i}`);
        let suffix = '';
        let x = h;
        for (let k = 0; k < 5; k++) { suffix += chars[x % chars.length]; x = Math.floor(x / chars.length) + k * 7919; }
        const crashing = broken && i === 0;
        return {
          name: `${deployment}-${rs}-${suffix}`,
          status: crashing ? 'CrashLoopBackOff' : 'Running',
          ready: crashing ? '0/1' : '1/1',
          restarts: crashing ? 12 + (h % 30) : h % 3 === 0 ? 1 : 0,
          age,
          node: `node-${(h % 4) + 1}`,
        };
      });
      const running = pods.filter((p) => p.status === 'Running').length;
      const summary = { running, notReady: pods.length - running, totalRestarts: pods.reduce((a, p) => a + p.restarts, 0) };
      return { namespace, deployment, pods, summary, healthy: running === pods.length, simulated: true };
    },
  },
  {
    id: 'devops-cidr-calc',
    name: 'CIDR Calculator',
    description: 'Calculates network, broadcast, netmask, wildcard, host range and host count for an IPv4 CIDR, and optionally whether an IP is inside it. Use it for firewall rules, VPC/subnet planning or allowlist checks.',
    category: 'devops', risk: 'low', mode: 'local',
    input: O({ cidr: S('IPv4 CIDR, e.g. 10.0.0.0/24'), ip: S('Optional IP to test for membership') }, ['cidr']),
    output: O({
      network: S('Network address'), broadcast: S('Broadcast address'), netmask: S('Netmask'), wildcard: S('Wildcard mask'), prefix: I('Prefix length'),
      firstHost: S('First usable host'), lastHost: S('Last usable host'), totalAddresses: I('Addresses in block'), usableHosts: I('Usable hosts'),
    }),
    examples: [
      {
        input: { cidr: '10.0.0.0/24', ip: '10.0.0.77' },
        output: { network: '10.0.0.0', broadcast: '10.0.0.255', netmask: '255.255.255.0', wildcard: '0.0.0.255', prefix: 24, firstHost: '10.0.0.1', lastHost: '10.0.0.254', totalAddresses: 256, usableHosts: 254, contains: true },
      },
      {
        input: { cidr: '192.168.10.77/30' },
        output: { network: '192.168.10.76', broadcast: '192.168.10.79', netmask: '255.255.255.252', wildcard: '0.0.0.3', prefix: 30, firstHost: '192.168.10.77', lastHost: '192.168.10.78', totalAddresses: 4, usableHosts: 2 },
      },
    ],
    run: (input) => {
      const cidr = reqString(input, 'cidr').trim();
      const m = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
      if (!m) fail('"cidr" must look like a.b.c.d/nn');
      const prefix = Number(m[2]);
      if (prefix > 32) fail('Prefix must be between 0 and 32');
      const ip = ipToInt(m[1]);
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      const network = (ip & mask) >>> 0;
      const broadcast = (network | (~mask >>> 0)) >>> 0;
      const total = 2 ** (32 - prefix);
      const usable = prefix >= 31 ? total : total - 2;
      const out: Record<string, unknown> = {
        network: intToIp(network), broadcast: intToIp(broadcast), netmask: intToIp(mask), wildcard: intToIp(~mask >>> 0), prefix,
        firstHost: intToIp(prefix >= 31 ? network : network + 1), lastHost: intToIp(prefix >= 31 ? broadcast : broadcast - 1),
        totalAddresses: total, usableHosts: usable,
      };
      if (input.ip !== undefined) {
        const t = ipToInt(reqString(input, 'ip').trim());
        out.contains = ((t & mask) >>> 0) === network;
      }
      return out;
    },
  },
  {
    id: 'devops-http-health-check',
    name: 'HTTP Health Check',
    description: 'Checks an HTTP health endpoint and reports status code, latency and healthy/unhealthy (simulated probe, deterministic per URL; paths containing "down" or "unhealthy" fail). Use it to verify a service after a deploy or restart.',
    category: 'devops', risk: 'low', mode: 'simulated',
    input: O({ url: S('Health URL'), expectedStatus: I('Status considered healthy', { default: 200 }), maxLatencyMs: I('Latency budget', { default: 1000 }) }, ['url']),
    output: O({ url: S('URL'), status: I('HTTP status'), latencyMs: I('Latency'), healthy: B('Status matches and latency within budget'), reason: S('Why unhealthy, or "ok"'), simulated: B('Always true') }),
    examples: [
      { input: { url: 'https://payments.internal.example.com/healthz' }, output: { url: 'https://payments.internal.example.com/healthz', status: 200, latencyMs: 172, healthy: true, reason: 'ok', simulated: true } },
      { input: { url: 'https://search.example.com/down/health' }, output: { url: 'https://search.example.com/down/health', status: 503, latencyMs: 2441, healthy: false, reason: 'status 503 != 200', simulated: true } },
    ],
    run: (input) => {
      const u = parseHttpUrl(input.url);
      const expected = optNumber(input, 'expectedStatus', 200, { min: 100, max: 599, integer: true });
      const budget = optNumber(input, 'maxLatencyMs', 1000, { min: 1, max: 600_000, integer: true });
      const h = fnv1a(u.href);
      const down = /down|unhealthy|fail/.test(u.pathname.toLowerCase());
      const status = down ? 503 : 200;
      const latencyMs = down ? 2000 + (h % 500) : 20 + (h % 180);
      const reason = status !== expected ? `status ${status} != ${expected}` : latencyMs > budget ? `latency ${latencyMs}ms > ${budget}ms` : 'ok';
      return { url: u.href, status, latencyMs, healthy: reason === 'ok', reason, simulated: true };
    },
  },
  {
    id: 'devops-scale-deployment',
    name: 'Scale Deployment',
    description: 'Changes the replica count of a Kubernetes deployment (simulated; HIGH risk: needs human approval in flows). Use it to absorb load or to scale a broken service to zero, after confirming the target.',
    category: 'devops', risk: 'high', mode: 'simulated',
    input: O({ deployment: S('Deployment name'), namespace: S('Namespace', { default: 'default' }), replicas: I('Desired replicas (0-100)') }, ['deployment', 'replicas']),
    output: O({ deployment: S('Deployment'), namespace: S('Namespace'), previousReplicas: I('Replicas before'), replicas: I('Replicas after'), status: S('scaled | unchanged'), simulated: B('Always true') }),
    examples: [
      { input: { deployment: 'checkout', namespace: 'shop', replicas: 6 }, output: { deployment: 'checkout', namespace: 'shop', previousReplicas: 2, replicas: 6, status: 'scaled', simulated: true } },
    ],
    run: (input) => {
      const deployment = reqString(input, 'deployment', { max: 63 });
      if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(deployment)) fail('"deployment" must be a valid DNS-1123 name');
      const namespace = optString(input, 'namespace', 'default');
      const replicas = reqNumber(input, 'replicas', { min: 0, max: 100, integer: true });
      const previousReplicas = (fnv1a(`${namespace}/${deployment}`) % 5) + 1;
      return { deployment, namespace, previousReplicas, replicas, status: previousReplicas === replicas ? 'unchanged' : 'scaled', simulated: true };
    },
  },
  {
    id: 'devops-metric-anomaly',
    name: 'Metric Anomaly Detection',
    description: 'Flags outliers in a metric series using robust MAD (default) or z-score. Use it to spot latency spikes, error bursts or cost jumps in a time series before alerting.',
    category: 'devops', risk: 'low', mode: 'local',
    input: O({
      values: A(N('Value'), 'Metric values in time order'), method: S('Detection method', { enum: ['mad', 'zscore'], default: 'mad' }),
      threshold: N('Score above which a point is anomalous (default 3.5 for mad, 3 for zscore)'),
    }, ['values']),
    output: O({ anomalies: A(O({ index: I('Index'), value: N('Value'), score: N('Anomaly score') }), 'Anomalous points'), center: N('Median or mean'), method: S('Method'), threshold: N('Threshold used') }),
    examples: [
      { input: { values: [10, 11, 10, 12, 11, 10, 95, 11] }, output: { anomalies: [{ index: 6, value: 95, score: 56.66 }], center: 11, method: 'mad', threshold: 3.5 } },
      { input: { values: [1, 1, 1, 1, 1, 1, 1, 1, 1, 50], method: 'zscore', threshold: 2.5 }, output: { anomalies: [{ index: 9, value: 50, score: 3 }], center: 5.9, method: 'zscore', threshold: 2.5 } },
    ],
    run: (input) => {
      const values = numberArray(input, 'values', { min: 3, max: 1_000_000 });
      const method = oneOf(input, 'method', ['mad', 'zscore'] as const, 'mad');
      const threshold = optNumber(input, 'threshold', method === 'mad' ? 3.5 : 3, { min: 0 });
      const median = (arr: number[]) => { const s = [...arr].sort((a, b) => a - b); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
      let center: number;
      let scoreOf: (v: number) => number;
      if (method === 'mad') {
        center = median(values);
        let mad = median(values.map((v) => Math.abs(v - center)));
        if (mad === 0) mad = (values.reduce((a, v) => a + Math.abs(v - center), 0) / values.length) * 1.253314 / 0.6745;
        scoreOf = (v) => (mad === 0 ? 0 : (0.6745 * Math.abs(v - center)) / mad);
      } else {
        center = values.reduce((a, b) => a + b, 0) / values.length;
        const sd = Math.sqrt(values.reduce((a, v) => a + (v - center) ** 2, 0) / values.length);
        scoreOf = (v) => (sd === 0 ? 0 : Math.abs(v - center) / sd);
      }
      const anomalies = values.map((value, index) => ({ index, value, score: round(scoreOf(value), 2) })).filter((p) => p.score > threshold);
      return { anomalies, center: round(center, 4), method, threshold };
    },
  },
  {
    id: 'devops-slo-error-budget',
    name: 'SLO Error Budget',
    description: 'Computes availability, error budget allowed/used/remaining and burn status from an SLO target and request counts. Use it in incident reviews or to decide whether risky deploys should pause.',
    category: 'devops', risk: 'low', mode: 'local',
    input: O({ sloTarget: N('SLO in percent, e.g. 99.9'), totalRequests: I('Requests in the window'), failedRequests: I('Failed requests in the window') }, ['sloTarget', 'totalRequests', 'failedRequests']),
    output: O({
      availability: N('Achieved availability %'), errorBudgetTotal: N('Allowed failures'), errorBudgetUsed: I('Failures so far'),
      errorBudgetRemaining: N('Failures left (negative = overspent)'), budgetConsumedPercent: N('Budget consumed %'), status: S('healthy | at-risk | exhausted'),
    }),
    examples: [
      {
        input: { sloTarget: 99.9, totalRequests: 1000000, failedRequests: 400 },
        output: { availability: 99.96, errorBudgetTotal: 1000, errorBudgetUsed: 400, errorBudgetRemaining: 600, budgetConsumedPercent: 40, status: 'healthy' },
      },
      {
        input: { sloTarget: 99.5, totalRequests: 20000, failedRequests: 150 },
        output: { availability: 99.25, errorBudgetTotal: 100, errorBudgetUsed: 150, errorBudgetRemaining: -50, budgetConsumedPercent: 150, status: 'exhausted' },
      },
    ],
    run: (input) => {
      const slo = reqNumber(input, 'sloTarget', { min: 0, max: 100 });
      if (slo <= 0 || slo >= 100) fail('"sloTarget" must be between 0 and 100 (exclusive)');
      const total = reqNumber(input, 'totalRequests', { min: 1, integer: true });
      const failed = reqNumber(input, 'failedRequests', { min: 0, integer: true });
      if (failed > total) fail('"failedRequests" cannot exceed "totalRequests"');
      const allowed = round((total * (100 - slo)) / 100, 2);
      const consumed = allowed === 0 ? (failed > 0 ? Infinity : 0) : (failed / allowed) * 100;
      return {
        availability: round(((total - failed) / total) * 100, 4), errorBudgetTotal: allowed, errorBudgetUsed: failed,
        errorBudgetRemaining: round(allowed - failed, 2), budgetConsumedPercent: Number.isFinite(consumed) ? round(consumed, 2) : 100,
        status: consumed >= 100 ? 'exhausted' : consumed >= 75 ? 'at-risk' : 'healthy',
      };
    },
  },
];
