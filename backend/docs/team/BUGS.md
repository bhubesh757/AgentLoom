# Bug list

| ID | Found by | Area | Description | Severity | Status | Fixed by / note |
|---|---|---|---|---|---|---|
| B-API-1 | Python API dev | deploy/docker (compose, .env.example) | `AL_JWT_SECRET` default `change-me-dev-only` is 18 bytes; the API settings reject dev secrets under 32 bytes (HS256 key length), so the compose `api` would exit at startup. Use a 32+ byte placeholder, e.g. `change-me-dev-only-secret-at-least-32-bytes`. | medium | fixed | compose and .env.example now use 32+ byte placeholders (verified 2026-12-22) |
