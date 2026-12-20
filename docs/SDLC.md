# AgentLoom SDLC

> AgentLoom is a placeholder brand. This doc defines how we move work from idea to production.

## Stages

```mermaid
flowchart LR
  D[Discover] --> S[Spec] --> De[Design] --> B[Build] --> T[Test] --> R[Release] --> O[Operate] --> L[Learn]
  L -. feedback .-> D
```

| Stage | Goal | Artifacts | Exit gate |
|---|---|---|---|
| Discover | Validate the problem | Persona notes, competitor scan (`PRODUCT.md`) | Problem + persona agreed |
| Spec | Define what, not how | Feature spec, acceptance criteria, `types.ts` contract change | Criteria testable; types reviewed |
| Design | Decide how | `ARCHITECTURE.md` diagrams, ADR for big choices, UI sketch | ADR merged; no open blockers |
| Build | Ship small slices | `feature/*` branch, code + unit tests | Lint, typecheck, unit tests green |
| Test | Prove it works | Vitest unit, Playwright e2e, manual smoke on sample project | CI green; Incident Copilot runs end to end |
| Release | Put it in users' hands | Tag `vX.Y.Z`, changelog, Pages deploy | Deploy job green; smoke on live URL |
| Operate | Keep it healthy | Issue triage, error reports (Phase 2+: logs, traces) | No P1 open > 48h |
| Learn | Feed back | Usage notes, retro, `TODO.md` update | Next slice prioritised |

## Gates per phase

| Phase | Scope | Extra gates |
|---|---|---|
| 1. Front end (now) | Vite + React 19 SPA, in-browser engine, GitHub Pages | Tool catalog tests pass (894); e2e covers create agent -> build flow -> run -> export/import; no key leaves the browser except to the chosen LLM provider |
| 2. Backend | Render (FastAPI or Node), Postgres, auth, vault, server runs, MCP server + proxy, webhooks/schedules | API contract tests; DB migrations reviewed; secrets never in logs; threat model signed off |
| 3. Desktop + business | Mac app (Tauri/Electron) on `mac-app`, billing, teams, marketplace | Signed + notarised build; billing sandbox tests; RBAC tests |
| 4. Enterprise | Evals, traces, SSO, audit log | Eval suite thresholds; audit log immutable; SSO conformance |

## Branching

```mermaid
gitGraph
  commit id: "main"
  branch feature/flow-engine
  commit id: "engine"
  checkout main
  merge feature/flow-engine
  branch mac-app
  commit id: "tauri shell"
  checkout main
  commit id: "v0.2.0" tag: "v0.2.0"
  checkout mac-app
  merge main
```

- `main`: always deployable; protected; every merge deploys to GitHub Pages.
- `feature/<short-name>`: one slice each; PR into `main`; squash merge.
- `mac-app`: long-lived desktop wrapper branch; rebased/merged from `main` each release; never merged back without an ADR.
- `fix/<name>` for bugs, same rules as feature.

## Release process

1. Update `TODO.md` and changelog in the PR.
2. CI: `npm ci` -> typecheck -> `npm test` -> `npm run build` -> `npm run test:e2e`.
3. Merge to `main` -> GitHub Actions builds and deploys `dist/` to Pages.
4. Tag `vMAJOR.MINOR.PATCH` (semver; MINOR for features, PATCH for fixes).
5. Smoke the live URL: open, load Incident Copilot, run with Mock provider.
6. Roll back by re-running the deploy job on the previous tag.

## Definition of Done

- [ ] Acceptance criteria met and demoed
- [ ] Types updated in `src/types.ts` when a contract changed
- [ ] Unit tests for logic; e2e for user-visible flows
- [ ] Typecheck, lint, tests, build all green in CI
- [ ] Works offline with the Mock provider
- [ ] No secrets in code, logs, exports or URLs
- [ ] Keyboard reachable, readable contrast
- [ ] Docs touched (`TODO.md`, relevant doc, Learn tutorial if user-facing)
