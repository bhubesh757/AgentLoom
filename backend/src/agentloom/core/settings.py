"""Typed configuration. Every variable is ``AL_``-prefixed (see CONTRACTS section 3)."""

from __future__ import annotations

from functools import lru_cache
from typing import Annotated, Literal

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

DEV_SECRET_PLACEHOLDER = "change-me-dev-only-secret-at-least-32-bytes"  # noqa: S105 - placeholder, not a secret


class Settings(BaseSettings):
    """Process settings. Read once via :func:`get_settings`; tests build their own instance."""

    model_config = SettingsConfigDict(env_prefix="AL_", env_file=None, extra="ignore", frozen=True)

    env: Literal["local", "test", "staging", "prod"] = "local"
    service_name: str = "agentloom-api"
    version: str = "0.1.0"
    git_sha: str | None = None
    log_level: str = "INFO"
    log_json: bool = True

    database_url: str = "postgresql+asyncpg://agentloom_app:change-me@localhost:5432/agentloom"
    database_migration_url: str | None = None
    db_pool_size: int = 10
    db_max_overflow: int = 10
    db_pool_timeout_s: float = 5.0
    db_statement_timeout_ms: int = 15_000

    redis_url: str = "redis://localhost:6379/0"

    toolgate_url: str = "http://localhost:8090"
    toolgate_token: SecretStr = SecretStr("change-me")
    toolgate_timeout_s: float = 12.0
    toolgate_retries: int = 2

    auth_mode: Literal["dev", "oidc"] = "dev"
    jwt_secret: SecretStr = SecretStr(DEV_SECRET_PLACEHOLDER)
    jwt_ttl_minutes: int = 60 * 12
    oidc_issuer: str | None = None
    oidc_audience: str | None = None
    oidc_jwks_url: str | None = None
    # Keycloak (CONTRACTS v2 E): tenant from a user-attribute mapper claim, roles from realm_access.roles.
    # ``al_tenant`` / ``al_role`` (v1 names) are still read as fallbacks.
    oidc_tenant_claim: str = "tenant_id"
    oidc_role_claim: str = "al_role"
    oidc_roles_claim: str = "realm_access.roles"

    cors_origins: Annotated[list[str], NoDecode] = Field(default_factory=lambda: ["http://localhost:5173"])

    llm_default_provider: str = "mock"
    llm_fallback_providers: Annotated[list[str], NoDecode] = Field(default_factory=lambda: ["mock"])
    llm_timeout_s: float = 60.0
    openai_api_key: SecretStr | None = None
    openai_base_url: str = "https://api.openai.com/v1"
    anthropic_api_key: SecretStr | None = None
    anthropic_base_url: str = "https://api.anthropic.com"
    # openai_compatible provider (vLLM / Ollama / any /v1/chat/completions server; CONTRACTS v2 C)
    llm_base_url: str = "http://localhost:11434/v1"
    llm_model: str = "llama3.1:8b"
    llm_api_key: SecretStr | None = None
    # Model routing per task (core/llm/routing.py): "plan=anthropic:claude-opus-5-6,route=openai:gpt-4.1-mini"
    llm_routes: Annotated[dict[str, str], NoDecode] = Field(default_factory=dict)

    otel_exporter_otlp_endpoint: str | None = None
    sentry_dsn: SecretStr | None = None
    langfuse_host: str | None = None
    langfuse_public_key: SecretStr | None = None
    langfuse_secret_key: SecretStr | None = None

    # Governor (CONTRACTS v2 B; tenant overrides later)
    run_max_steps: int = 200
    run_max_cost_usd: float = 0.50
    run_max_tokens: int = 60_000
    run_max_turns: int = 8
    run_max_reasks: int = 3
    run_max_wall_s: float = 900.0
    approval_ttl_minutes: int = 15
    # Four-eyes rule: the person who started a run may not approve its steps (owner/admin included).
    approval_four_eyes: bool = False

    # Internal endpoints (ingress -> api), never exposed by the gateway. Unset = internal API disabled.
    internal_token: SecretStr | None = None

    # Engine worker
    worker_lane: Literal["all", "fast", "flow", "batch"] = "all"
    lane_routing: bool = False  # relay writes al:runs:<lane> instead of al:runs
    # Lanes that have workers (with lane routing). A run tagged with a lane that has no worker goes to
    # the flow lane instead of waiting forever (e.g. small Helm profiles run only the flow lane).
    lanes_enabled: Annotated[list[str], NoDecode] = Field(default_factory=lambda: ["fast", "flow", "batch"])
    worker_concurrency: int = 8
    worker_metrics_port: int = 9100
    worker_claim_idle_ms: int = 60_000
    worker_max_deliveries: int = 5
    worker_drain_s: float = 100.0
    worker_lease_s: float = 90.0
    worker_relay_interval_s: float = 0.2
    worker_sweep_interval_s: float = 5.0
    provider_retry_base_s: float = 5.0
    provider_retry_max: int = 6
    checkpointer: Literal["postgres", "memory"] = "postgres"

    # MCP: engine ``mcp`` nodes may only call these hosts (comma list; empty = deny all)
    mcp_allowlist: Annotated[list[str], NoDecode] = Field(default_factory=list)
    mcp_timeout_s: float = 30.0
    tools_cache_ttl_s: float = 60.0
    sse_ping_s: float = 15.0
    sse_block_ms: int = 5_000

    @field_validator("cors_origins", "llm_fallback_providers", "mcp_allowlist", "lanes_enabled", mode="before")
    @classmethod
    def _split_csv(cls, v: object) -> object:
        if isinstance(v, str):
            return [p.strip() for p in v.split(",") if p.strip()]
        return v

    @field_validator("llm_routes", mode="before")
    @classmethod
    def _split_routes(cls, v: object) -> object:
        if isinstance(v, str):
            pairs = [p.strip() for p in v.split(",") if p.strip()]
            return dict(p.split("=", 1) for p in pairs if "=" in p)
        return v

    @model_validator(mode="after")
    def _check_prod_safety(self) -> Settings:
        if self.env in ("staging", "prod"):
            if self.auth_mode != "oidc":
                raise ValueError("AL_AUTH_MODE must be 'oidc' outside local/test")
            if not (self.oidc_issuer and self.oidc_audience and self.oidc_jwks_url):
                raise ValueError("AL_OIDC_ISSUER, AL_OIDC_AUDIENCE and AL_OIDC_JWKS_URL are required")
            if "*" in self.cors_origins:
                raise ValueError("AL_CORS_ORIGINS may not contain '*' outside local/test")
        if self.auth_mode == "dev" and len(self.jwt_secret.get_secret_value()) < 32:
            raise ValueError("AL_JWT_SECRET must be at least 32 bytes")
        return self


@lru_cache
def get_settings() -> Settings:
    """Process-wide settings, read from the environment once."""
    return Settings()
