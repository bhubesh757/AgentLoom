/**
 * AgentLoom shared contracts. Every module imports types from here.
 * Keep this file framework-free (no React imports).
 */

// ---------- JSON schema (subset) ----------
export type JSONSchema = {
  type: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: (string | number)[];
  default?: unknown;
};

// ---------- Tools ----------
export type ToolCategory =
  | 'text' | 'data' | 'math' | 'datetime' | 'web' | 'code' | 'security'
  | 'devops' | 'ai' | 'productivity' | 'finance' | 'geo' | 'media' | 'utility';

/** Risk drives guardrails: 'high' tools need human approval in flows. */
export type ToolRisk = 'low' | 'medium' | 'high';

export interface ToolContext {
  /** Abort long work */
  signal?: AbortSignal;
  /** Read a secret the user stored in Settings (never logged). */
  getSecret?: (name: string) => string | undefined;
}

export interface ToolDef {
  id: string;                 // kebab-case, unique, e.g. "text-word-count"
  name: string;               // human name
  description: string;        // what it does + when an agent should use it (1-2 sentences)
  category: ToolCategory;
  risk: ToolRisk;
  /** 'local' runs in the browser; 'simulated' returns realistic mock data until the backend exists. */
  mode: 'local' | 'simulated';
  input: JSONSchema;          // always type 'object'
  output: JSONSchema;
  examples: { input: Record<string, unknown>; output?: unknown }[];
  run: (input: Record<string, any>, ctx?: ToolContext) => Promise<unknown> | unknown;
}

// ---------- LLM providers ----------
export type ProviderId = 'mock' | 'openai' | 'anthropic' | 'gemini' | 'groq' | 'mistral' | 'openrouter' | 'ollama';

export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; name?: string; }

export interface LLMRequest {
  provider: ProviderId;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  json?: boolean;             // ask for a JSON object reply
}
export interface LLMResponse { text: string; usage?: { input: number; output: number }; latencyMs: number; }

// ---------- Guardrails ----------
export type GuardrailKind =
  | 'pii-redaction' | 'prompt-injection' | 'toxicity' | 'topic-block'
  | 'max-length' | 'tool-allowlist' | 'human-approval' | 'json-schema' | 'cost-limit' | 'secret-leak';

export interface GuardrailPolicy {
  id: string;
  name: string;
  kind: GuardrailKind;
  stage: 'input' | 'output' | 'tool';
  action: 'block' | 'redact' | 'warn' | 'require-approval';
  enabled: boolean;
  config: Record<string, unknown>;
}

export interface GuardrailResult {
  policyId: string;
  passed: boolean;
  action: GuardrailPolicy['action'];
  message: string;
  transformed?: string;       // e.g. redacted text
}

// ---------- Agents ----------
export type AgentRole = 'super' | 'sub' | 'solo';

export interface AgentSpec {
  id: string;
  name: string;
  role: AgentRole;
  description: string;
  provider: ProviderId;
  model: string;
  systemPrompt: string;
  temperature: number;
  tools: string[];            // ToolDef ids
  subAgents: string[];        // AgentSpec ids (only for role 'super')
  guardrails: string[];       // GuardrailPolicy ids
  memory: 'none' | 'conversation' | 'long-term';
  /** context-engineering knobs */
  context: { maxTokens: number; strategy: 'full' | 'summarize' | 'sliding-window' | 'rag'; knowledge: string[] };
  outputSchema?: JSONSchema;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

// ---------- Flows (workflow manager) ----------
export type FlowNodeType =
  | 'trigger' | 'agent' | 'superAgent' | 'tool' | 'llm' | 'guardrail'
  | 'condition' | 'mcp' | 'transform' | 'humanApproval' | 'output';

export interface FlowNodeData {
  label: string;
  /** agent/superAgent: agentId; tool: toolId; mcp: serverId + toolName; guardrail: policyId */
  refId?: string;
  config?: Record<string, unknown>;
}

export interface FlowNode { id: string; type: FlowNodeType; position: { x: number; y: number }; data: FlowNodeData; }
export interface FlowEdge { id: string; source: string; target: string; label?: string; sourceHandle?: string | null; }

export interface Flow {
  id: string;
  name: string;
  description: string;
  projectId?: string;
  nodes: FlowNode[];
  edges: FlowEdge[];
  createdAt: string;
  updatedAt: string;
  /** Backend mode only: server publish state and version. */
  status?: 'draft' | 'published';
  version?: number;
}

export interface RunStep {
  nodeId: string;
  label: string;
  type: FlowNodeType;
  status: 'ok' | 'error' | 'blocked' | 'skipped' | 'waiting';
  input: unknown;
  output: unknown;
  ms: number;
  note?: string;
  /** Backend mode only: server step order. */
  seq?: number;
}
export interface FlowRun { id: string; flowId: string; startedAt: string; status: 'ok' | 'error' | 'blocked'; steps: RunStep[]; output: unknown; }

// ---------- Projects ----------
export interface Project { id: string; name: string; description: string; problem: string; flowIds: string[]; agentIds: string[]; createdAt: string; }

// ---------- MCP ----------
export interface MCPServerConn {
  id: string;
  name: string;
  url: string;                // streamable-http endpoint
  transport: 'streamable-http' | 'sse' | 'stdio';
  status: 'connected' | 'disconnected' | 'error' | 'unknown';
  tools: { name: string; description: string }[];
  authHeader?: string;        // header name only; value in secrets
}

// ---------- Learn ----------
export interface Tutorial {
  id: string;                 // slug
  title: string;
  level: 'beginner' | 'intermediate' | 'advanced';
  minutes: number;
  summary: string;
  tags: string[];
  /** Markdown. Supported: #/##/### headings, paragraphs, - lists, 1. lists, ``` code fences, **bold**, `code`, > quotes, | tables |. */
  body: string;
}

// ---------- Templates ----------
export interface Template {
  id: string;
  name: string;
  problem: string;           // real-world problem it solves
  description: string;
  agents: AgentSpec[];
  flow: Flow;
  sampleInput: string;
}
