# AgentLoom TODO

> Status 2026-12-20: Phase 1 front end built. 12 screens, 115 tools, flow engine, guardrails, 7 model providers + offline mock. Tests: 980 unit (Vitest) + 207 browser (Playwright, desktop + mobile), all passing. Open: 3 lint warnings (react refs / set-state-in-effect / fast-refresh export) to clean up.

Legend: `[x]` done, `[~]` in progress, `[ ]` not started. Phase 1 is about 30% overall.

## Phase 1: Front end (now)

### Foundation
- [x] Vite + React 19 + TypeScript scaffold
- [x] Shared contracts in `src/types.ts`
- [~] Tailwind v4 theme and base layout
- [~] HashRouter routes (Home, Agents, Flows, Tools, MCP, Guardrails, Chat, Learn, Projects, Settings)
- [~] zustand stores with localStorage persistence (+ schema version for migrations)

### Tools
- [x] 115-tool catalog across 14 categories (`local` + `simulated` modes)
- [x] Tool unit tests (894 passing)
- [ ] Tool browser UI: search, filter by category/risk, try-it panel

### Agents and LLMs
- [~] Provider adapters: Mock, OpenAI, Anthropic, Gemini, Groq, Mistral, OpenRouter, Ollama
- [ ] Settings page: BYO keys in browser storage, test-connection button
- [ ] Agent editor (role, model, prompt, tools, sub agents, guardrails, context knobs)
- [ ] Chat: talk to an agent; "create agent from prompt" returns `AgentSpec` JSON, validated, then saved

### Flows
- [ ] React Flow canvas with 11 node types and inspector panel
- [~] In-browser flow engine (topological run, condition branches, `waiting` on human approval)
- [ ] Run panel showing `RunStep` timeline
- [ ] Super agent -> sub agent delegation with handoff contract

### Guardrails
- [~] 10 guardrail kinds (PII, injection, toxicity, topic, max length, tool allowlist, approval, JSON schema, cost, secret leak)
- [ ] Guardrail editor and per-agent attach

### MCP
- [ ] MCP client: connect to streamable-HTTP servers from browser (CORS-permitting), list tools, call tool
- [ ] Map MCP tools into `mcp` flow nodes

### Projects, Learn, samples
- [ ] Projects with export/import JSON (schema-validated)
- [ ] Incident Copilot sample project (alert -> triage -> runbook -> guarded remediation + approval -> ticket + notify)
- [ ] Learn: tutorials on context engineering and agentic AI

### Quality and delivery
- [x] Vitest set up
- [ ] Playwright e2e: create agent, build flow, run sample, export/import
- [ ] GitHub Actions: CI + Pages deploy
- [ ] README and docs (this folder)

## Phase 2: Backend
- [ ] Choose FastAPI vs Node (ADR)
- [ ] Render services + Postgres; migrations
- [ ] Auth (email + OAuth), sessions
- [ ] Secrets vault (encrypted at rest, per-user KMS key)
- [ ] Server-side flow runs with queue and resumable human approval
- [ ] Replace `simulated` tools with real backends
- [ ] AgentLoom MCP server (streamable HTTP) exposing tool catalog
- [ ] MCP client proxy (CORS, auth headers, stdio bridging)
- [ ] Webhook and cron triggers
- [ ] Sync local projects to account

## Phase 3: Desktop and business
- [ ] Mac app on `mac-app` branch (Tauri preferred; Electron fallback) with keychain for keys
- [ ] Billing (Stripe) with Free/Pro/Team plans
- [ ] Teams, roles, shared projects
- [ ] Template and tool marketplace

## Phase 4: Enterprise
- [ ] Evals: datasets, graders, regression gates on flows
- [ ] Observability: OpenTelemetry traces per run, token and cost dashboards
- [ ] SSO (SAML/OIDC), SCIM
- [ ] Immutable audit log, data retention controls
