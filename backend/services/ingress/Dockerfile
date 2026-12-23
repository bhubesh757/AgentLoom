# syntax=docker/dockerfile:1.7
# ingress image (Rust): signed webhooks + SSE fan-out. cargo-chef for dependency caching,
# distroless non-root runtime (same pattern as services/toolgate).
# Build:  docker build -t agentloom/ingress:dev services/ingress
# OTLP:   docker build --build-arg FEATURES=otel -t agentloom/ingress:dev services/ingress

ARG RUST_VERSION=1.97

FROM rust:${RUST_VERSION}-slim-bookworm AS chef
RUN cargo install cargo-chef --locked --version 0.1.79
WORKDIR /app

FROM chef AS planner
COPY . .
RUN cargo chef prepare --recipe-path recipe.json

FROM chef AS builder
ARG FEATURES=""
COPY --from=planner /app/recipe.json recipe.json
# Dependencies only: this layer is cached until Cargo.toml/Cargo.lock change.
RUN cargo chef cook --release --locked --recipe-path recipe.json ${FEATURES:+--features $FEATURES}
COPY . .
RUN cargo build --release --locked --bin ingress ${FEATURES:+--features $FEATURES} \
 && cp target/release/ingress /ingress

# glibc distroless (reqwest uses rustls, no OpenSSL needed). Runs as uid 65532.
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime
LABEL org.opencontainers.image.title="agentloom-ingress" \
      org.opencontainers.image.description="AgentLoom Rust ingress: webhooks (HMAC, dedupe, rate limit) + SSE fan-out" \
      org.opencontainers.image.source="https://github.com/bhubesh757/AgentLoom"
COPY --from=builder /ingress /usr/local/bin/ingress
ENV ING_PORT=8070 \
    ING_LOG_FORMAT=json
EXPOSE 8070
USER nonroot:nonroot
# Kubernetes probes use /healthz and /readyz; no Docker HEALTHCHECK (distroless has no shell/curl).
# checkov:skip=CKV_DOCKER_2:distroless image has no shell or curl; Kubernetes httpGet probes /healthz and /readyz
ENTRYPOINT ["/usr/local/bin/ingress"]
