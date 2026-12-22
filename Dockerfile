# syntax=docker/dockerfile:1.7
# AgentLoom web: static SPA served by unprivileged nginx on :8088.
# One image for every environment: API/ingress/OIDC settings are written to /config.js at container start.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# No VITE_* build args on purpose: runtime config comes from /config.js.
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime
LABEL org.opencontainers.image.title="agentloom-web" \
      org.opencontainers.image.description="AgentLoom web studio (React SPA) on nginx" \
      org.opencontainers.image.licenses="Apache-2.0"
# Runtime config + CSP are generated into /tmp/agentloom (works with a read-only root filesystem + emptyDir /tmp).
ENV AL_WEB_API_URL="" AL_WEB_INGRESS_URL="" AL_WEB_MCP_URL="" AL_WEB_AUTH_MODE="dev" \
    AL_WEB_OIDC_ISSUER="" AL_WEB_OIDC_CLIENT_ID="agentloom-web"
COPY --chmod=0755 docker/40-agentloom-config.sh /docker-entrypoint.d/40-agentloom-config.sh
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
# The static /config.js from the build is replaced by the generated one (see nginx.conf).
USER 101
EXPOSE 8088
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8088/healthz || exit 1
