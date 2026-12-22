"""``python -m agentloom.worker`` - see :mod:`agentloom.worker.main`."""

from __future__ import annotations

import asyncio

from agentloom.worker.run import main

if __name__ == "__main__":
    asyncio.run(main())
