# AgentLoom backend (Python). Scratch lives outside the repo: venv, caches and the test Postgres go to /tmp.
export UV_PROJECT_ENVIRONMENT ?= /tmp/agentloom/venv
export PYTHONPYCACHEPREFIX ?= /tmp/agentloom/pycache
UV ?= uv
RUN := $(UV) run --frozen

.PHONY: sync lint fmt typecheck test test-unit test-integration migrate db-up db-down run-api check

sync:            ## install locked deps (incl. dev)
	$(UV) sync --frozen

lint:            ## ruff lint + format check
	$(RUN) ruff check src migrations tests
	$(RUN) ruff format --check src migrations tests

fmt:
	$(RUN) ruff format src migrations tests
	$(RUN) ruff check --fix src migrations tests

typecheck:       ## mypy (strict) on src/agentloom
	$(RUN) mypy

test:            ## unit + integration (starts a throwaway Postgres 16 on :55433 automatically)
	$(RUN) pytest -q

test-unit:
	$(RUN) pytest -q tests/unit

test-integration:
	$(RUN) pytest -q tests/integration

db-up:           ## start the throwaway Postgres and print its URLs
	bash scripts/test-db.sh start

db-down:
	bash scripts/test-db.sh stop

migrate:         ## alembic upgrade head (needs AL_DATABASE_MIGRATION_URL = owner role)
	$(RUN) alembic upgrade head

run-api:         ## dev server on :8080 (needs AL_DATABASE_URL, AL_REDIS_URL)
	$(RUN) uvicorn agentloom.api.main:app --host 0.0.0.0 --port 8080 --reload --app-dir src

check: lint typecheck test
