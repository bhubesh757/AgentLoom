# ADR 0002: Rust for toolgate

- Status: accepted (2026-12-22)
- Context: every tool call and guardrail check from every run passes one service. It parses untrusted model output, makes outbound HTTP (SSRF risk) and runs regexes over large text. It is the highest-QPS, latency-critical hop (SLO p99 < 50 ms for native tools).
- Decision: write toolgate in Rust (axum + tokio). Keep LLM orchestration in Python (LangGraph, provider SDKs).
- Consequences: + predictable tail latency (no GC), memory safety on untrusted input, ~20 MB distroless image, low CPU per call. - second language in CI (fmt, clippy, cargo-audit) and a team skill requirement. The HTTP contract (CONTRACTS.md section 8) keeps the boundary simple so either side can change independently.
