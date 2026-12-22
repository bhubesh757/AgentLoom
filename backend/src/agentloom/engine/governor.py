"""Run governor (approved design F2, CONTRACTS v2 B): hard limits checked before every step, every
supervisor turn and every LLM call.

Defaults: 8 supervisor turns, 3 re-asks per agent, 60k tokens, USD 0.50, 15 min wall clock (time
spent waiting for a human is excluded: the clock only runs while a worker executes the run), and the
same tool call (same tool + same args) twice stops the run. Token and cost totals live in the run
row, so they survive worker restarts; the wall clock is ``runs.active_ms`` plus the current segment.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass, field
from typing import Any

from agentloom.core.settings import Settings
from agentloom.engine.errors import BudgetExceeded, RunTimedOut


@dataclass(frozen=True)
class Limits:
    max_turns: int = 8
    max_reasks: int = 3
    max_tokens: int = 60_000
    max_cost_usd: float = 0.50
    max_wall_s: float = 900.0
    max_steps: int = 200

    @classmethod
    def from_settings(cls, s: Settings) -> Limits:
        return cls(
            max_turns=s.run_max_turns,
            max_reasks=s.run_max_reasks,
            max_tokens=s.run_max_tokens,
            max_cost_usd=s.run_max_cost_usd,
            max_wall_s=s.run_max_wall_s,
            max_steps=s.run_max_steps,
        )


def call_signature(tool_id: str, args: Any) -> str:
    raw = json.dumps({"tool": tool_id, "args": args}, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode()).hexdigest()


@dataclass
class Governor:
    limits: Limits
    tokens: int = 0
    cost_usd: float = 0.0
    active_ms_before: int = 0
    segment_start: float = field(default_factory=time.monotonic)
    calls: dict[str, str] = field(default_factory=dict)  # signature -> idempotency key

    def elapsed_s(self) -> float:
        return self.active_ms_before / 1000 + (time.monotonic() - self.segment_start)

    def segment_ms(self) -> int:
        return int((time.monotonic() - self.segment_start) * 1000)

    def check(self) -> None:
        """Raise when any run-wide limit is already exceeded."""
        if self.elapsed_s() > self.limits.max_wall_s:
            raise RunTimedOut("wall_clock", f"Run exceeded {self.limits.max_wall_s:.0f} s of execution time.")
        if self.tokens > self.limits.max_tokens:
            raise BudgetExceeded("tokens", f"Run used {self.tokens} tokens (limit {self.limits.max_tokens}).")
        if self.cost_usd > self.limits.max_cost_usd:
            raise BudgetExceeded(
                "cost", f"Run cost USD {self.cost_usd:.4f} (limit USD {self.limits.max_cost_usd:.2f})."
            )

    def charge(self, tokens: int, cost_usd: float) -> None:
        self.tokens += tokens
        self.cost_usd += cost_usd
        self.check()

    def check_turn(self, turns: int) -> None:
        if turns > self.limits.max_turns:
            raise BudgetExceeded("turns", f"Supervisor used more than {self.limits.max_turns} turns.")

    def note_call(self, tool_id: str, args: Any, key: str) -> None:
        """Stop when the same tool call (same tool + same args) is made a second time in this run."""
        sig = call_signature(tool_id, args)
        prev = self.calls.get(sig)
        if prev is not None and prev != key:
            raise BudgetExceeded(
                "repeated_tool_call", f"The same call to '{tool_id}' with the same arguments was made twice."
            )
        self.calls[sig] = key
