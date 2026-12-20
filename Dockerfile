# TestForge Web — Chainguard Wolfi Distroless Container (Zero/Minimal OS CVEs)
# Runs as nonroot (65532), binds 0.0.0.0:$PORT, exposes /healthz, supports STAGING_PIN gate.

# ── Stage 1: Build SPA (Wolfi Node Dev) ───────────────────────
FROM cgr.dev/chainguard/node:latest-dev AS webbuild
WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci
COPY --chown=node:node . .
RUN npm run build

# ── Stage 2: Distroless Runtime (Wolfi Node, nonroot) ─────────
FROM cgr.dev/chainguard/node:latest
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    TESTFORGE_DIST_DIR=/app/dist

COPY --from=webbuild /app/dist ./dist
COPY webapp-server.cjs ./webapp-server.cjs

EXPOSE 8080
ENTRYPOINT ["node", "/app/webapp-server.cjs"]
