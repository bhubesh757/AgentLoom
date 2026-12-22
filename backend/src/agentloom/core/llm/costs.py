"""Per-model prices in USD per 1M tokens (input, output).

Placeholder list prices for budgeting/`al_llm_cost_usd_total`; update from the providers' pricing
pages before relying on them for billing. Unknown models cost 0 and are counted under 'unknown'.
"""

from __future__ import annotations

PRICES_PER_MTOK: dict[str, tuple[float, float]] = {
    "mock-1": (0.0, 0.0),
    "gpt-4o": (2.50, 10.00),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4.1": (2.00, 8.00),
    "gpt-4.1-mini": (0.40, 1.60),
    "claude-sonnet-4-5": (3.00, 15.00),
    "claude-haiku-4-5": (1.00, 5.00),
    "claude-opus-4-1": (15.00, 75.00),
    # Claude 5 family, from platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-22)
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-sonnet-5-6": (2.00, 10.00),
    "claude-opus-5-6": (4.00, 20.00),
    "claude-fable-5-2": (8.00, 40.00),
}


def cost_usd(model: str, tokens_in: int, tokens_out: int) -> float:
    price = PRICES_PER_MTOK.get(model)
    if price is None:
        # tolerate dated snapshots like "gpt-4o-2024-08-06"
        price = next((p for m, p in PRICES_PER_MTOK.items() if model.startswith(m)), (0.0, 0.0))
    return round(tokens_in / 1e6 * price[0] + tokens_out / 1e6 * price[1], 6)
