"""Engine control-flow exceptions. Node handlers raise them; the runner maps them to run states."""

from __future__ import annotations


class EngineError(Exception):
    """Base class."""


class StepFailed(EngineError):
    """The current step failed (recorded as an ``error`` step; the run becomes ``failed``)."""


class GovernorStop(EngineError):
    """A hard limit was hit. ``status`` is ``budget_exceeded`` or ``timed_out``."""

    status = "budget_exceeded"

    def __init__(self, limit: str, message: str) -> None:
        super().__init__(message)
        self.limit = limit


class BudgetExceeded(GovernorStop):
    status = "budget_exceeded"


class RunTimedOut(GovernorStop):
    status = "timed_out"


class RunCancelled(EngineError):
    """The run was cancelled by a user (the API already wrote the status)."""


class WorkerStopping(EngineError):
    """SIGTERM: stop after the current step; the run continues on another worker from its checkpoint."""


class LeaseLost(EngineError):
    """Another worker owns the run now (our lease expired). Stop without writing anything else."""
