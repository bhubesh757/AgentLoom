# Testing

| Layer | Tool | Count | Command |
|---|---|---|---|
| Unit: tools (every example, schema checks, edge cases) | Vitest | 894 | `npm test` |
| Unit: guardrails, flow engine, agent generator, content | Vitest | 86 | `npm test` |
| Browser: routes, every tool playground, all template flows, chat, agents, guardrails, MCP, models, learn | Playwright (desktop 1440x900) | 196 | `npm run test:e2e` |
| Browser: mobile (Pixel 7) smoke on every route + chat | Playwright | 11 | `npm run test:e2e` |
| Monkey (random clicks, fails on any uncaught error) | Playwright | 27 of the 196 | included |

Last run (2026-12-20): 980/980 unit, 207/207 browser.

CI runs typecheck, unit, build and browser tests on every push and PR (`.github/workflows/deploy.yml`); `main` deploys to GitHub Pages only when they pass.

Running locally without a Playwright browser download: set `CHROME_PATH=/path/to/chrome` and the config uses it.
