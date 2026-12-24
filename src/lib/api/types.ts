/** Wire types of the AgentLoom REST API (camelCase JSON, see backend docs/API.md). */
import type { AgentRole, FlowEdge, FlowNode, JSONSchema } from '../../types';

export type ServerRunStatus =
  | 'queued' | 'running' | 'waiting_approval' | 'waiting_provider' | 'succeeded' | 'failed'
  | 'blocked' | 'cancelled' | 'timed_out' | 'budget_exceeded';
export type UserRole = 'owner' | 'admin' | 'builder' | 'approver' | 'viewer';

export interface Page<T> { items: T[]; nextCursor: string | null }

export interface ApiAgentBody {
  name: string; role?: AgentRole; description?: string; provider?: string; model?: string; systemPrompt?: string;
  temperature?: number; tools?: string[]; subAgents?: string[]; guardrails?: string[];
  memory?: 'none' | 'conversation' | 'long-term';
  context?: { maxTokens: number; strategy: 'full' | 'summarize' | 'sliding-window' | 'rag'; knowledge: string[] };
  outputSchema?: Record<string, unknown> | null; tags?: string[];
}
export interface ApiAgent extends Required<Omit<ApiAgentBody, 'outputSchema'>> {
  id: string; outputSchema: Record<string, unknown> | null; version: number; createdAt: string; updatedAt: string;
}

export interface ApiFlowBody { name: string; description?: string; nodes: FlowNode[]; edges: FlowEdge[] }
export interface ApiFlow extends Required<ApiFlowBody> {
  id: string; status: 'draft' | 'published'; version: number; createdAt: string; updatedAt: string;
}

export interface ApiRunAccepted { id: string; status: ServerRunStatus }
export interface ApiRun {
  id: string; flowId: string | null; agentId: string | null; flowVersion: number | null; status: ServerRunStatus;
  input: Record<string, unknown>; output: unknown; error: string | null; tokensIn: number; tokensOut: number;
  costUsd: string | number; createdBy: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
}
export interface ApiRunStep {
  id: string; seq: number; nodeId: string; nodeType: string; label: string; status: string; input: unknown; output: unknown;
  note: string | null; latencyMs: number; startedAt: string; finishedAt: string | null;
}
export interface ApiApproval {
  id: string; runId: string; nodeId: string; toolId: string | null; args: Record<string, unknown>; risk: string; message: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired'; decidedBy: string | null; decidedAt: string | null; reason: string | null;
  expiresAt: string; createdAt: string;
}
export interface ApiTool { id: string; name: string; description: string; category: string; risk: string; mode: string; inputSchema: JSONSchema | Record<string, unknown> }
export interface ApiKey { id: string; name: string; prefix: string; createdAt: string; revokedAt: string | null }
export interface ApiKeyCreated extends ApiKey { key: string }
export interface ApiMe { tenantId: string; userId: string; role: string; email: string | null; auth: string }
export interface DevTokenOut { access_token: string; token_type: 'bearer'; expires_in: number; tenant_id: string; user_id: string }

/** One SSE event from al:events:{run_id}. The engine owns the extra fields. */
export interface RunEvent { type: 'step' | 'status' | 'approval' | 'done' | string; [k: string]: unknown }
