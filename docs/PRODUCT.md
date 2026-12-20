# AgentLoom Product Brief

> Placeholder brand. Agent orchestration for builders who want super agents, guardrails and MCP in one visual workspace.

## Problem

- Teams want multi-agent automations (incident response, support triage, research) but glue code for delegation, tools, guardrails and approvals is slow and risky.
- Workflow tools (n8n) are strong on integrations but treat agents as a single node; agent builders (Flowise, LangFlow, Dify) are strong on chains/RAG but thin on governance and super-agent delegation.
- MCP is becoming the standard tool interface; few tools are both an MCP client and an MCP server.

## Personas

| Persona | Need | Win |
|---|---|---|
| SRE / platform engineer | Automate alert triage and safe remediation | Incident Copilot template with approval gates |
| AI engineer | Prototype multi-agent systems fast across providers | Super agent + sub agents, BYO keys, Mock for offline |
| Ops / automation lead | Governed automations the team can see | Visual flows, guardrails, run timeline |
| Learner | Understand context engineering and agents | Learn section + runnable samples |

## Value proposition

Build, run and govern multi-agent workflows visually: super agents delegate to sub agents, every call passes guardrails, any tool is reachable over MCP, and you keep your own model keys.

## Feature matrix (qualitative)

| Capability | AgentLoom | n8n | Flowise | LangFlow | Dify |
|---|---|---|---|---|---|
| Visual workflow canvas | Strong | Strong | Strong | Strong | Strong |
| Super agent -> sub agent delegation | First-class node + handoff contract | Via agent node chaining | Partial (multi-agent flows) | Partial | Partial |
| Built-in guardrails (10 kinds) | First-class, per stage | Manual / community | Limited | Limited | Moderation basics |
| Human approval step | Native node + auto for high-risk tools | Wait node | Limited | Limited | Limited |
| MCP client | Yes | Yes | Yes | Yes | Yes |
| Acts as MCP server | Yes (Phase 2) | Partial | Limited | Yes | Limited |
| Multi-LLM, BYO key | 7 providers + Mock | Yes | Yes | Yes | Yes |
| Runs with zero backend | Yes (Phase 1) | No | No | No | No |
| Integrations breadth | 115 tools (growing) | Very broad | Medium | Medium | Medium |
| Learning content | Built in | Docs | Docs | Docs | Docs |

Competitor cells are general impressions, not verified feature-by-feature; check current docs before using externally.

## Differentiators

1. Governance by default: guardrails and approvals on every agent and tool.
2. Super-agent delegation with a typed JSON handoff.
3. Two-way MCP: consume and expose.
4. Try instantly in the browser with no signup; Mock provider works offline.

## Pricing idea

| Plan | Price idea | Includes |
|---|---|---|
| Free | $0 | Browser-only, BYO keys, unlimited local projects, all tools, community templates |
| Pro | ~$15-25 / user / mo | Cloud sync, server-side runs, schedules + webhooks, hosted MCP server, vault, run history |
| Team | ~$40-60 / user / mo | Shared workspaces, roles, approver routing, marketplace publishing, priority support |
| Enterprise (later) | Custom | SSO, audit log, evals, traces, data residency |

## MVP success metrics (Phase 1)

| Metric | Target |
|---|---|
| Visitors who run the Incident Copilot sample | 40% |
| Time from landing to first successful flow run | < 3 minutes |
| Users who create their own agent | 25% |
| Users who add a real provider key | 15% |
| Project exports (proxy for real use) | 10% of active users |
| Unit + e2e suite green on main | 100% |
| GitHub stars / waitlist signups for Pro | Track; set target after week 2 |
