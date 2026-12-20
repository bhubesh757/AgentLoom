# AgentLoom

Visual orchestration for AI agents. Build super agents that delegate to sub agents, wire them into flows with tools, guardrails and human approval, and connect anything over MCP. Runs entirely in your browser; you bring your own model keys.

> AgentLoom is a placeholder name.

## Features

- **Super agents and sub agents** with a typed JSON handoff
- **Visual workflow manager**: trigger, agent, superAgent, tool, llm, guardrail, condition, mcp, transform, humanApproval, output nodes
- **115 tools in 14 categories** (local in-browser tools plus simulated ones until the backend ships)
- **MCP**: connect to external MCP servers; AgentLoom's own MCP server is on the roadmap
- **Guardrails**: PII redaction, prompt injection, toxicity, topic block, max length, tool allowlist, human approval, JSON schema, cost limit, secret leak
- **Multi-LLM**: OpenAI, Anthropic, Gemini, Groq, Mistral, OpenRouter, Ollama, plus an offline Mock provider
- **Chat that creates agents** from a prompt (returns validated JSON)
- **Learn** tutorials on context engineering and agentic AI
- **Sample project: Incident Copilot** (alert -> triage -> runbook -> guarded remediation with approval -> ticket + notify)
- **Projects** with JSON export/import

Your API keys are stored only in your browser and sent only to the provider you choose.

## Quick start

Requires Node 20+.

```bash
npm ci              # install exact dependencies
npm run dev         # start dev server (Vite prints the local URL)
npm test            # unit tests (Vitest)
npm run test:e2e    # end-to-end tests (Playwright)
npm run build       # production build to dist/
```

Open the app, go to **Projects**, load **Incident Copilot**, and press **Run**. It works offline with the Mock provider; add a real key in **Settings** to use a live model.

## Deploy to GitHub Pages

1. Push to `main`.
2. In the repo, set **Settings -> Pages -> Source** to **GitHub Actions**.
3. The workflow runs tests, builds, and publishes `dist/`. The app uses HashRouter, so deep links work on Pages without server rewrites.

## Docs

`docs/PRODUCT.md`, `docs/ARCHITECTURE.md`, `docs/CONTEXT_ENGINEERING.md`, `docs/SDLC.md`, `docs/TODO.md`.
