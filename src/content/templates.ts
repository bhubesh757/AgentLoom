import type { AgentSpec, Flow, FlowEdge, FlowNode, Template } from '../types';

const T = '2026-01-15T09:00:00.000Z';

function agent(a: Omit<AgentSpec, 'createdAt' | 'updatedAt' | 'provider' | 'model'> & Partial<Pick<AgentSpec, 'provider' | 'model'>>): AgentSpec {
  return { provider: 'mock', model: 'mock-1', ...a, createdAt: T, updatedAt: T };
}

function node(id: string, type: FlowNode['type'], x: number, y: number, label: string, refId?: string, config?: Record<string, unknown>): FlowNode {
  return { id, type, position: { x, y }, data: { label, ...(refId ? { refId } : {}), ...(config ? { config } : {}) } };
}

function edge(source: string, target: string, sourceHandle?: 'true' | 'false', label?: string): FlowEdge {
  return { id: `e-${source}-${target}${sourceHandle ? `-${sourceHandle}` : ''}`, source, target, ...(sourceHandle ? { sourceHandle } : {}), ...(label ? { label } : {}) };
}

function flow(id: string, name: string, description: string, nodes: FlowNode[], edges: FlowEdge[]): Flow {
  return { id, name, description, nodes, edges, createdAt: T, updatedAt: T };
}

// ---------------------------------------------------------------------------
// 1. Incident Copilot (flagship)
// ---------------------------------------------------------------------------

const incidentAgents: AgentSpec[] = [
  agent({
    id: 'incident-commander',
    name: 'Incident Commander',
    role: 'super',
    description: 'Owns the incident end to end: delegates triage and diagnosis, decides severity and the remediation plan.',
    systemPrompt: [
      'You are the Incident Commander for a production on-call rotation.',
      'Goal: turn a raw alert into a clear decision within minutes, so a sleepy engineer only has to approve or reject.',
      'Process:',
      '1. Hand the alert to the Triage agent. Expect JSON: {"dedupedAlerts": [...], "category": string, "noise": boolean}.',
      '2. If noise is true, stop and return {"action": "suppress", "reason": "..."}.',
      '3. Otherwise hand the triage result to the Diagnosis agent. Expect JSON: {"probableCause": string, "evidence": [...], "runbook": string, "suggestedAction": string}.',
      '4. Decide severity: "high" if customer-facing errors exceed 5% or a core service is down, "medium" if degraded, else "low".',
      'Rules: never restart anything yourself; remediation always goes through human approval. Cite evidence lines from the logs. If evidence is weak, say so.',
      'Final answer: JSON {"severity", "summary", "probableCause", "proposedAction", "evidence"}.',
    ].join('\n'),
    temperature: 0.1,
    tools: ['datetime-now'],
    subAgents: ['incident-triage', 'incident-diagnosis'],
    guardrails: ['gr-injection', 'gr-secret', 'gr-approval'],
    memory: 'conversation',
    context: { maxTokens: 16000, strategy: 'summarize', knowledge: ['On-call handbook', 'Severity matrix'] },
    outputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['high', 'medium', 'low'] },
        summary: { type: 'string' },
        probableCause: { type: 'string' },
        proposedAction: { type: 'string' },
        evidence: { type: 'array', items: { type: 'string' } },
      },
      required: ['severity', 'summary', 'proposedAction'],
    },
    tags: ['sre', 'incident', 'supervisor'],
  }),
  agent({
    id: 'incident-triage',
    name: 'Triage',
    role: 'sub',
    description: 'Parses logs, collapses duplicate alerts and classifies the incident type.',
    systemPrompt: [
      'You are the Triage specialist. Input: an alert payload with raw log lines.',
      'Steps: parse the logs with devops-log-parse, group repeated alerts with devops-alert-dedupe, then classify the incident with ai-classify into one of: database, network, deployment, capacity, dependency, unknown.',
      'Mark noise=true only if every alert is a known flapping check with no error-level log lines.',
      'Return only JSON: {"dedupedAlerts": [...], "category": string, "errorRate": number|null, "noise": boolean}. Do not guess the root cause; that is the Diagnosis agent\'s job.',
    ].join('\n'),
    temperature: 0,
    tools: ['devops-log-parse', 'devops-alert-dedupe', 'ai-classify'],
    subAgents: [],
    guardrails: ['gr-secret'],
    memory: 'none',
    context: { maxTokens: 8000, strategy: 'sliding-window', knowledge: [] },
    tags: ['sre', 'triage'],
  }),
  agent({
    id: 'incident-diagnosis',
    name: 'Diagnosis',
    role: 'sub',
    description: 'Finds the matching runbook and checks live pod status to explain the probable cause.',
    systemPrompt: [
      'You are the Diagnosis specialist. Input: the Triage JSON.',
      'Look up the matching runbook with devops-runbook-lookup using the category and service name. Check pod health with devops-k8s-pod-status for the affected namespace.',
      'Correlate: restarts, CrashLoopBackOff, OOMKilled and error spikes. State one probable cause with the evidence that supports it, and list what would disprove it.',
      'Suggest exactly one remediation from the runbook. Return only JSON: {"probableCause", "evidence", "runbook", "suggestedAction", "confidence"}.',
    ].join('\n'),
    temperature: 0.2,
    tools: ['devops-runbook-lookup', 'devops-k8s-pod-status'],
    subAgents: [],
    guardrails: ['gr-secret'],
    memory: 'none',
    context: { maxTokens: 12000, strategy: 'rag', knowledge: ['Runbooks'] },
    tags: ['sre', 'diagnosis'],
  }),
];

const incidentFlow = flow(
  'flow-incident-copilot',
  'Incident Copilot',
  'Alert in, decision out: triage, diagnose, gate on severity, ask a human before restarting, then ticket and notify.',
  [
    node('trigger', 'trigger', 0, 240, 'Alert webhook', undefined, { source: 'alertmanager', format: 'json' }),
    node('guard-injection', 'guardrail', 260, 240, 'Block prompt injection', 'gr-injection'),
    node('commander', 'superAgent', 520, 240, 'Incident Commander', 'incident-commander'),
    node('triage', 'agent', 780, 120, 'Triage', 'incident-triage'),
    node('diagnosis', 'agent', 1040, 120, 'Diagnosis', 'incident-diagnosis'),
    node('summarize', 'llm', 1300, 240, 'Write incident brief', undefined, {
      prompt: 'Summarise the diagnosis in 3 bullet points for an on-call engineer woken at 3 AM. Include severity, cause and proposed action.',
    }),
    node('severity', 'condition', 1560, 240, 'Severity high?', undefined, { expression: "severity == 'high'" }),
    node('approval', 'humanApproval', 1820, 120, 'On-call approves restart', undefined, { approvers: ['on-call'], timeoutMinutes: 15 }),
    node('restart', 'tool', 2080, 120, 'Restart service', 'devops-restart-service'),
    node('ticket', 'tool', 2340, 240, 'Create incident ticket', 'productivity-create-ticket'),
    node('notify', 'tool', 2600, 240, 'Notify #incidents', 'productivity-slack-notify'),
    node('output', 'output', 2860, 240, 'Incident report'),
  ],
  [
    edge('trigger', 'guard-injection'),
    edge('guard-injection', 'commander'),
    edge('commander', 'triage'),
    edge('triage', 'diagnosis'),
    edge('diagnosis', 'summarize'),
    edge('summarize', 'severity'),
    edge('severity', 'approval', 'true', 'high'),
    edge('severity', 'ticket', 'false', 'not high'),
    edge('approval', 'restart'),
    edge('restart', 'ticket'),
    edge('ticket', 'notify'),
    edge('notify', 'output'),
  ],
);

const incidentSample = JSON.stringify(
  {
    alertname: 'HighErrorRate',
    service: 'checkout-api',
    namespace: 'payments',
    severity: 'critical',
    startsAt: '2026-01-15T03:02:11Z',
    labels: { cluster: 'prod-eu-1', team: 'payments' },
    annotations: { summary: '5xx rate 12.4% over 5m (threshold 2%)' },
    duplicates: 37,
    logs: [
      '2026-01-15T03:01:58Z ERROR checkout-api db pool exhausted: timeout acquiring connection after 5000ms',
      '2026-01-15T03:02:03Z ERROR checkout-api POST /v1/orders 503 upstream=postgres-primary',
      '2026-01-15T03:02:05Z WARN  checkout-api pod checkout-api-7d9f8-x2k4q restarted (OOMKilled)',
      '2026-01-15T03:02:09Z ERROR checkout-api db pool exhausted: timeout acquiring connection after 5000ms',
      '2026-01-15T03:02:10Z INFO  checkout-api readiness probe failed',
    ],
  },
  null,
  2,
);

// ---------------------------------------------------------------------------
// 2. CivicDesk
// ---------------------------------------------------------------------------

const civicAgents: AgentSpec[] = [
  agent({
    id: 'civic-dispatcher',
    name: 'CivicDesk Dispatcher',
    role: 'super',
    description: 'Coordinates complaint intake for a city: classification, duplicate detection, routing and the reply to the resident.',
    systemPrompt: [
      'You run the intake desk for a city services department. Complaints arrive already PII-redacted.',
      'Delegate classification and duplicate detection to the Complaint Classifier, then ask the Reply Writer for a resident-facing reply.',
      'Route to exactly one department: Roads, Water, Sanitation, Parks, Noise, Streetlights or General.',
      'Rules: never promise a fix date; quote the department SLA instead. Never reintroduce redacted personal data.',
      'Return JSON: {"department", "category", "priority", "duplicateOf", "reply"}.',
    ].join('\n'),
    temperature: 0.2,
    tools: ['datetime-now'],
    subAgents: ['civic-classifier', 'civic-reply-writer'],
    guardrails: ['gr-pii', 'gr-toxicity'],
    memory: 'conversation',
    context: { maxTokens: 12000, strategy: 'summarize', knowledge: ['Department SLAs', 'Ward map'] },
    tags: ['govtech', 'triage', 'supervisor'],
  }),
  agent({
    id: 'civic-classifier',
    name: 'Complaint Classifier',
    role: 'sub',
    description: 'Classifies the complaint, extracts the location and checks for duplicates of open complaints.',
    systemPrompt: [
      'Classify the complaint with ai-classify into: pothole, water-leak, garbage, streetlight, noise, park, other.',
      'Extract the location and landmark with ai-extract-entities. Check open complaints with data-dedupe on (category, location).',
      'Priority: "urgent" for safety hazards (open manholes, live wires, flooding), "normal" otherwise.',
      'Return only JSON: {"category", "location", "priority", "duplicateOf": string|null}.',
    ].join('\n'),
    temperature: 0,
    tools: ['ai-classify', 'ai-extract-entities', 'data-dedupe'],
    subAgents: [],
    guardrails: ['gr-pii'],
    memory: 'none',
    context: { maxTokens: 6000, strategy: 'full', knowledge: [] },
    tags: ['govtech', 'classification'],
  }),
  agent({
    id: 'civic-reply-writer',
    name: 'Reply Writer',
    role: 'sub',
    description: 'Drafts a short, plain-language acknowledgement for the resident.',
    systemPrompt: [
      'Write a reply to a resident in plain language, under 120 words, warm but factual.',
      'Include: the reference number placeholder {{ticketId}}, the department, and the SLA in days. Use text-template-fill for the final text.',
      'Do not promise outcomes, do not blame other departments, and do not include any personal data.',
    ].join('\n'),
    temperature: 0.4,
    tools: ['text-template-fill', 'ai-sentiment'],
    subAgents: [],
    guardrails: ['gr-length', 'gr-toxicity'],
    memory: 'none',
    context: { maxTokens: 4000, strategy: 'full', knowledge: ['Reply style guide'] },
    tags: ['govtech', 'writing'],
  }),
];

const civicFlow = flow(
  'flow-civicdesk',
  'CivicDesk',
  'Redact PII, classify and dedupe a resident complaint, route it to a department and draft the reply.',
  [
    node('trigger', 'trigger', 0, 240, 'Complaint received', undefined, { source: 'web-form' }),
    node('guard-pii', 'guardrail', 260, 240, 'Redact PII', 'gr-pii'),
    node('dispatcher', 'superAgent', 520, 240, 'CivicDesk Dispatcher', 'civic-dispatcher'),
    node('classifier', 'agent', 780, 120, 'Complaint Classifier', 'civic-classifier'),
    node('dup', 'condition', 1040, 240, 'Duplicate?', undefined, { expression: 'duplicateOf != null' }),
    node('update', 'tool', 1300, 120, 'Link to existing ticket', 'productivity-update-ticket'),
    node('ticket', 'tool', 1300, 360, 'Create department ticket', 'productivity-create-ticket'),
    node('writer', 'agent', 1560, 240, 'Reply Writer', 'civic-reply-writer'),
    node('shape', 'transform', 1820, 240, 'Shape response', undefined, { template: '{ "department": department, "reply": reply }' }),
    node('output', 'output', 2080, 240, 'Reply + routing'),
  ],
  [
    edge('trigger', 'guard-pii'),
    edge('guard-pii', 'dispatcher'),
    edge('dispatcher', 'classifier'),
    edge('classifier', 'dup'),
    edge('dup', 'update', 'true', 'duplicate'),
    edge('dup', 'ticket', 'false', 'new'),
    edge('update', 'writer'),
    edge('ticket', 'writer'),
    edge('writer', 'shape'),
    edge('shape', 'output'),
  ],
);

// ---------------------------------------------------------------------------
// 3. Refund Guardian
// ---------------------------------------------------------------------------

const refundAgents: AgentSpec[] = [
  agent({
    id: 'refund-agent',
    name: 'Refund Agent',
    role: 'solo',
    description: 'Handles refund requests within policy, with spend and approval guardrails.',
    systemPrompt: [
      'You are a customer support agent who handles refund requests for an online store.',
      'Policy: full refund within 30 days of delivery for unused items; 50% store credit from 31 to 60 days; no refund after 60 days unless the item arrived damaged.',
      'Use datetime-diff to compute days since delivery and math-calculate for amounts. Never invent order data: use only what is in the request.',
      'Refunds above 100 USD always require human approval; say that a teammate will confirm.',
      'Be empathetic and concise. Return JSON: {"eligible": boolean, "refundAmount": number, "type": "refund"|"credit"|"none", "reason", "customerReply"}.',
    ].join('\n'),
    temperature: 0.2,
    tools: ['datetime-diff', 'math-calculate', 'ai-sentiment', 'productivity-send-email'],
    subAgents: [],
    guardrails: ['gr-injection', 'gr-pii', 'gr-cost', 'gr-approval', 'gr-allowlist'],
    memory: 'conversation',
    context: { maxTokens: 8000, strategy: 'sliding-window', knowledge: ['Refund policy'] },
    tags: ['support', 'refunds', 'finance'],
  }),
];

const refundFlow = flow(
  'flow-refund-guardian',
  'Refund Guardian',
  'Screen the request, decide eligibility, require approval above the threshold and email the customer.',
  [
    node('trigger', 'trigger', 0, 240, 'Refund request', undefined, { source: 'support-inbox' }),
    node('guard-injection', 'guardrail', 260, 240, 'Block prompt injection', 'gr-injection'),
    node('guard-cost', 'guardrail', 520, 240, 'Cost limit', 'gr-cost'),
    node('refund', 'agent', 780, 240, 'Refund Agent', 'refund-agent'),
    node('big', 'condition', 1040, 240, 'Amount > 100?', undefined, { expression: 'refundAmount > 100' }),
    node('approval', 'humanApproval', 1300, 120, 'Support lead approves', undefined, { approvers: ['support-lead'], timeoutMinutes: 240 }),
    node('email', 'tool', 1560, 240, 'Email customer', 'productivity-send-email'),
    node('ticket', 'tool', 1820, 240, 'Log in helpdesk', 'productivity-create-ticket'),
    node('output', 'output', 2080, 240, 'Decision'),
  ],
  [
    edge('trigger', 'guard-injection'),
    edge('guard-injection', 'guard-cost'),
    edge('guard-cost', 'refund'),
    edge('refund', 'big'),
    edge('big', 'approval', 'true', 'over limit'),
    edge('big', 'email', 'false', 'auto'),
    edge('approval', 'email'),
    edge('email', 'ticket'),
    edge('ticket', 'output'),
  ],
);

export const TEMPLATES: Template[] = [
  {
    id: 'incident-copilot',
    name: 'Incident Copilot',
    problem: 'On-call engineers drown in noisy alerts at 3 AM: dozens of duplicate pages, logs to grep and runbooks to find before they can even decide what to do.',
    description:
      'A supervisor agent dedupes and triages the alert, a diagnosis agent checks runbooks and pod health, and high-severity fixes wait for a one-click human approval before a restart, a ticket and a Slack update.',
    agents: incidentAgents,
    flow: incidentFlow,
    sampleInput: incidentSample,
  },
  {
    id: 'civicdesk',
    name: 'CivicDesk',
    problem: 'City complaint desks receive thousands of free-text complaints with personal data, duplicates and no clear owner, so residents wait days for an acknowledgement.',
    description:
      'Redacts personal data, classifies and dedupes each complaint, routes it to the right department and drafts a plain-language reply with the SLA.',
    agents: civicAgents,
    flow: civicFlow,
    sampleInput:
      'Hi, my name is Priya Raman (priya.raman@example.com, +91 98765 43210). There is a huge pothole outside 14 Gandhi Road near the bus stop, two bikes fell yesterday evening. It has been there for 2 weeks. Please fix it before someone gets hurt.',
  },
  {
    id: 'refund-guardian',
    name: 'Refund Guardian',
    problem: 'Support teams either refund too freely and lose money, or too slowly and lose customers; manual policy checks do not scale.',
    description:
      'A single refund agent applies the policy, with injection and cost guardrails up front and a human approval step for any refund above 100 USD.',
    agents: refundAgents,
    flow: refundFlow,
    sampleInput:
      'Order #A-55219, delivered 2026-01-02, wireless headphones, 149.00 USD. The left earbud stopped charging after a week. I would like a full refund please. Today is 2026-01-15.',
  },
];
