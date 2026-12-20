# TestForge Web — Chainguard Wolfi Minimal Runtime (No npm, no node-gyp, nonroot 65532)
# Binds 0.0.0.0:$PORT, exposes /healthz, enforces Secret Manager STAGING_PIN gate.

# ── Stage 1: Build SPA (Wolfi Node Dev) ───────────────────────
FROM cgr.dev/chainguard/node:latest-dev AS webbuild
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci
COPY --chown=node:node . .
RUN npm run build

# ── Stage 2: Minimal Runtime (Wolfi + nodejs-24 only, no npm/node-gyp, nonroot) ─
FROM cgr.dev/chainguard/wolfi-base:latest
RUN apk add --no-cache nodejs-24 ca-certificates \
    && mkdir -p /app \
    && chown -R 65532:65532 /app

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    TESTFORGE_DIST_DIR=/app/dist

COPY --from=webbuild --chown=65532:65532 /app/dist ./dist
COPY --chown=65532:65532 webapp-server.cjs ./webapp-server.cjs

USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["node", "/app/webapp-server.cjs"]
