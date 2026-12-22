# syntax=docker/dockerfile:1.7
# ingress image: cargo-chef for dependency caching, distroless non-root runtime.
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
COPY --from=builder /ingress /usr/local/bin/ingress
ENV ING_PORT=8070 \
    ING_LOG_FORMAT=json
EXPOSE 8070
USER nonroot:nonroot
# Kubernetes probes use /healthz and /readyz; no Docker HEALTHCHECK (distroless has no shell/curl).
ENTRYPOINT ["/usr/local/bin/ingress"]
