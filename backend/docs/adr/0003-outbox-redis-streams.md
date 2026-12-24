# ADR 0003: Transactional outbox + Redis Streams for runs

- Status: accepted (2026-12-22)
- Context: starting a run must never lose work and never start work for a run that was not saved. Dual writes (DB then queue) can fail between the two.
- Decision: the API writes `runs` + `outbox` in one transaction. A relay in the worker publishes outbox rows to Redis Stream `al:runs` (`FOR UPDATE SKIP LOCKED`, at-least-once). Workers consume with consumer groups, reclaim stale messages with `XAUTOCLAIM` (60 s) and send poison messages (> 5 attempts) to `al:runs:dlq`. The engine is idempotent per (run_id, seq).
- Why not Kafka/SQS: Redis is already needed (events, rate limits); Streams give consumer groups, replay and lag metrics that KEDA scales on. Kafka is overkill at this size; SQS has no per-run event fan-out for SSE.
- Consequences: + no lost runs, horizontal workers, lag-based autoscaling, SLO on outbox lag. - Redis must be `noeviction` with failover (ElastiCache Multi-AZ); outbox table needs pruning (published rows older than 7 days).
