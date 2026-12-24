# Rules for every teammate (read first)

- Root: /mnt/project-files/agentic-platform/backend/ (shared folder, other teammates write here at the same time). Only edit files in your own area. Re-read a shared file just before you change it, keep edits small, and read it back ~10 s later to be sure nobody overwrote it.
- Read docs/CONTRACTS.md first and build to it. Contract questions, choices and replies go in docs/team/DISCUSSION.md under your role (append, a few lines, dated). Bugs you find in anyone's work go in docs/team/BUGS.md (append a row).
- Do NOT call any mcp__hearthbot__ tool. Do not push to GitHub, do not deploy anywhere, do not create cloud accounts, do not send messages to anyone.
- No real secrets or keys. Placeholders like `change-me` only. Tests run fully offline with the mock LLM provider.
- Environment: Linux, Python 3.13 system + `uv` (use `uv python install 3.12` if you can, else 3.13), Rust/cargo 1.97, Go, Node 22. Postgres 16 binaries in /usr/lib/postgresql/16/bin (initdb/pg_ctl; start your own cluster on a unique port in /tmp, never 5432), redis-server on PATH (start on a unique port). No Docker daemon (you can write Dockerfiles but not build them). pgvector is NOT installed. You may install well-known packages from PyPI/crates.io/npm that the work needs; no other downloads unless a teammate area says so.
- Build scratch (venvs, target/, node_modules) goes OUTSIDE the shared folder, e.g. /tmp/<role>/ — use `UV_PROJECT_ENVIRONMENT=/tmp/<role>/venv` and `CARGO_TARGET_DIR=/tmp/<role>/target`. Never leave build artifacts in the shared folder.
- Prefer a working, tested core over breadth. Run your tests and report real pass/fail counts. Every ~30-40 min of work, make sure your files are written to the shared folder (they are the save point).
- Keep docs short and plain.
