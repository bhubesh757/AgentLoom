# AgentLoom Architecture

## 1. C4 Context

### Phase 1 (browser only)

```mermaid
C4Context
  title AgentLoom - System Context (Phase 1)
  Person(user, "Builder", "Designs agents and flows")
  System(al, "AgentLoom SPA", "React app on GitHub Pages; runs flows in the browser")
  System_Ext(llm, "LLM providers", "OpenAI, Anthropic, Gemini, Groq, Mistral, OpenRouter, Ollama")
  System_Ext(mcp, "External MCP servers", "Streamable HTTP, CORS-enabled")
  System_Ext(pages, "GitHub Pages", "Static hosting")
  Rel(user, al, "Uses", "HTTPS")
  Rel(al, llm, "Chat completions with user's key", "HTTPS")
  Rel(al, mcp, "list/call tools", "HTTPS")
  Rel(pages, al, "Serves static bundle")
```

### Target (Phase 2+)

```mermaid
C4Context
  title AgentLoom - System Context (Target)
  Person(user, "Builder / Team member")
  Person(approver, "Approver", "Approves high-risk steps")
  System(al, "AgentLoom", "Web + Mac app, API, run workers, MCP server")
  System_Ext(llm, "LLM providers")
  System_Ext(mcpExt, "External MCP servers")
  System_Ext(mcpClient, "External MCP clients", "Claude, IDEs, other agents")
  System_Ext(apps, "Webhooks / SaaS", "Alerting, ticketing, chat")
  System_Ext(idp, "IdP", "OIDC / SAML")
  System_Ext(billing, "Billing provider")
  Rel(user, al, "Builds and runs")
  Rel(approver, al, "Approves")
  Rel(al, llm, "Calls")
  Rel(al, mcpExt, "Proxies tool calls")
  Rel(mcpClient, al, "Uses AgentLoom tools over MCP")
  Rel(apps, al, "Webhook triggers")
  Rel(al, idp, "SSO")
  Rel(al, billing, "Subscriptions")
```

## 2. C4 Container

### Phase 1

```mermaid
flowchart TB
  subgraph Browser["Browser (single SPA)"]
    UI[React 19 UI<br/>HashRouter, Tailwind v4, framer-motion]
    Canvas[Flow canvas<br/>@xyflow/react]
    Store[(zustand stores<br/>localStorage)]
    Engine[Flow engine<br/>topo run, branches, approval wait]
    Tools[Tool catalog<br/>115 tools, local + simulated]
    Guards[Guardrail engine]
    LLM[LLM adapters + Mock]
    MCPc[MCP client]
  end
  UI --> Canvas --> Store
  UI --> Engine
  Engine --> Tools & Guards & LLM & MCPc
  Engine --> Store
  LLM -->|HTTPS, user key| P[(LLM APIs)]
  MCPc -->|HTTPS| M[(External MCP)]
```

### Target

```mermaid
flowchart TB
  Web[Web SPA] --> API
  Mac[Mac app<br/>Tauri shell] --> API
  subgraph Render
    API[API service<br/>FastAPI or Node]
    Worker[Run workers]
    MCPS[AgentLoom MCP server<br/>streamable HTTP]
    Proxy[MCP client proxy]
    Sched[Scheduler + webhook ingress]
  end
  API --> DB[(Postgres)]
  API --> Q[[Job queue]]
  Sched --> Q
  Q --> Worker
  Worker --> Vault[(Secrets vault)]
  Worker --> LLMs[(LLM APIs)]
  Worker --> Proxy --> ExtMCP[(External MCP)]
  MCPS --> Worker
  Worker --> Tr[(Traces / audit log)]
```

## 3. Flow run sequence

```mermaid
sequenceDiagram
  actor U as User
  participant UI
  participant E as Flow engine
  participant G as Guardrails
  participant SA as Super agent
  participant SUB as Sub agent
  participant T as Tool / MCP
  participant L as LLM
  U->>UI: Run flow (trigger input)
  UI->>E: run(flow, input)
  E->>G: input checks
  G-->>E: pass / redacted
  E->>SA: execute superAgent node
  SA->>L: plan (context assembled)
  L-->>SA: delegate to sub agent
  SA->>SUB: handoff contract (JSON)
  SUB->>G: tool stage check
  G-->>SUB: risk high -> require-approval
  SUB-->>E: step waiting
  E-->>UI: show approval card
  U->>UI: Approve
  UI->>E: resume(runId)
  SUB->>T: call tool
  T-->>SUB: result
  SUB-->>SA: result envelope
  SA->>G: output checks (json-schema, secret-leak)
  E-->>UI: RunStep timeline + output
```

## 4. Data model

```mermaid
erDiagram
  PROJECT ||--o{ FLOW : "flowIds"
  PROJECT ||--o{ AGENT_SPEC : "agentIds"
  FLOW ||--|{ FLOW_NODE : nodes
  FLOW ||--o{ FLOW_EDGE : edges
  FLOW ||--o{ FLOW_RUN : runs
  FLOW_RUN ||--|{ RUN_STEP : steps
  FLOW_NODE }o--o| AGENT_SPEC : "refId (agent/superAgent)"
  FLOW_NODE }o--o| TOOL_DEF : "refId (tool)"
  FLOW_NODE }o--o| GUARDRAIL_POLICY : "refId (guardrail)"
  FLOW_NODE }o--o| MCP_SERVER_CONN : "refId (mcp)"
  AGENT_SPEC }o--o{ AGENT_SPEC : subAgents
  AGENT_SPEC }o--o{ TOOL_DEF : tools
  AGENT_SPEC }o--o{ GUARDRAIL_POLICY : guardrails
  TEMPLATE ||--|{ AGENT_SPEC : agents
  TEMPLATE ||--|| FLOW : flow
  MCP_SERVER_CONN ||--o{ MCP_TOOL : tools

  AGENT_SPEC { string id string role string provider string model string systemPrompt json context }
  FLOW_NODE { string id string type json position json data }
  FLOW_RUN { string id string status datetime startedAt json output }
  RUN_STEP { string nodeId string status int ms }
  TOOL_DEF { string id string category string risk string mode }
  GUARDRAIL_POLICY { string id string kind string stage string action bool enabled }
  MCP_SERVER_CONN { string id string url string transport string status }
```

`ToolDef` and `Tutorial` are code-defined (bundled), not user data. Project export = `{ project, agents, flows, guardrails, mcpServers }` JSON without secrets.

## 5. MCP topology

```mermaid
flowchart LR
  subgraph P1[Phase 1]
    B[Browser MCP client] -->|streamable HTTP, CORS| X1[External MCP server A]
    B --> X2[External MCP server B]
  end
  subgraph P2[Phase 2+]
    W[Run worker] --> PX[MCP client proxy] --> Y1[External MCP A]
    PX -->|stdio bridge| Y2[Local/stdio server]
    C1[Claude / IDE / other agents] -->|streamable HTTP + OAuth| S[AgentLoom MCP server]
    S --> Cat[Tool catalog + published flows as tools]
  end
```

## 6. Security model

| Topic | Phase 1 | Phase 2+ |
|---|---|---|
| LLM keys | BYO; stored only in browser localStorage; sent only to the chosen provider | Encrypted vault, per-user key; Mac app uses Keychain |
| Data | Never leaves browser except LLM/MCP calls the user configures | Postgres, encrypted at rest, tenant-scoped rows |
| Export | Secrets stripped; `authHeader` keeps header name only | Same, plus signed share links |
| Tool risk | `high` tools force human approval | Same, plus RBAC on who can approve |
| Prompt injection | Input guardrail on user input and tool/MCP results | Same, plus server-side policy enforcement |
| Hosting | Static GitHub Pages, strict CSP (connect-src limited to provider hosts) | Auth, rate limits, audit log, SSO |

Known Phase 1 limits: keys readable by any script on the origin (so no third-party scripts), some providers/MCP servers block browser CORS, runs stop when the tab closes.
