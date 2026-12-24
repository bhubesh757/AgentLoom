"""Supervisor <-> sub-agent contracts (approved design F2, diagram 03).

The supervisor hands work down with a :class:`HandoffContract` and reads back ONLY a validated
:class:`ResultEnvelope` - never the sub agent's prompt or chat. Envelopes are checked twice: the
envelope shape by pydantic (``extra="forbid"``), and ``output`` against the contract's
``output_schema`` (JSON Schema, Draft 2020-12) before the supervisor may use it.
"""

from __future__ import annotations

from typing import Any, Literal

from jsonschema import Draft202012Validator  # type: ignore[import-untyped]
from jsonschema.exceptions import SchemaError  # type: ignore[import-untyped]
from pydantic import BaseModel, ConfigDict, Field


class Budget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    max_tokens: int = Field(default=4000, ge=1)
    max_tool_calls: int = Field(default=5, ge=0)
    max_cost_usd: float = Field(default=0.05, ge=0)


class HandoffContract(BaseModel):
    """What a supervisor gives a sub agent: a goal, the inputs it needs, the tools it may use, a
    budget, and the shape its answer must have."""

    model_config = ConfigDict(extra="forbid")
    goal: str = Field(min_length=1, max_length=4000)
    inputs: dict[str, Any] = Field(default_factory=dict)
    allowed_tools: list[str] = Field(default_factory=list)
    budget: Budget = Field(default_factory=Budget)
    output_schema: dict[str, Any] | None = None


class EnvelopeUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tokens_in: int = Field(default=0, ge=0)
    tokens_out: int = Field(default=0, ge=0)
    tool_calls: int = Field(default=0, ge=0)
    cost_usd: float = Field(default=0.0, ge=0)


class ResultEnvelope(BaseModel):
    """What a sub agent gives back. ``status``: ok | needs_approval | failed | blocked."""

    model_config = ConfigDict(extra="forbid")
    agent: str
    status: Literal["ok", "needs_approval", "failed", "blocked"]
    output: Any = None
    confidence: float | None = Field(default=None, ge=0, le=1)
    evidence: list[str] = Field(default_factory=list, max_length=50)
    usage: EnvelopeUsage = Field(default_factory=EnvelopeUsage)
    error: str | None = None

    def compact(self, max_chars: int = 1500) -> dict[str, Any]:
        """What the supervisor sees: status, a size-capped output and the evidence ids."""
        from agentloom.engine.conditions import js_stringify

        out = js_stringify(self.output)
        return {
            "agent": self.agent,
            "status": self.status,
            "output": self.output if len(out) <= max_chars else out[:max_chars] + "...[truncated]",
            "confidence": self.confidence,
            "evidence": self.evidence[:10],
            "error": self.error,
        }


def schema_errors(instance: Any, schema: dict[str, Any] | None, limit: int = 5) -> list[str]:
    """Validation messages (empty = valid). An invalid schema is reported as one error."""
    if not schema:
        return []
    try:
        Draft202012Validator.check_schema(schema)
    except SchemaError as exc:
        return [f"output_schema is not a valid JSON schema: {exc.message}"]
    errs = sorted(Draft202012Validator(schema).iter_errors(instance), key=lambda e: list(e.absolute_path))
    return [f"{'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}" for e in errs[:limit]]
