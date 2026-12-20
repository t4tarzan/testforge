# AGENTS.md — TestForge (`t4tarzan/testforge`)

Canonical instructions shared by **Antigravity (AGY)** and **Claude Code**.

## Architecture (`hub3-t4tarzan` GCP 360° Chain)
- **Split Cloud Run Services (Wolfi / Chainguard Zero-CVE Containers)**:
  1. `testforge-web` ([Dockerfile](Dockerfile) → `cgr.dev/chainguard/node:latest` distroless `nonroot`): serves Vite SPA (`dist/`) + proxies `/api/*` via [webapp-server.cjs](webapp-server.cjs) on `0.0.0.0:$PORT`, exposes `/healthz`, handles `SIGTERM`, and enforces the timing-safe **Staging PIN Gate** whenever `STAGING_PIN` (mounted from GCP Secret Manager `staging-pin`) is set.
  2. `testforge-mcp` ([Dockerfile.mcp](Dockerfile.mcp) → Wolfi minimal `nonroot`): private IAM-authenticated Cloud Run service (`--no-allow-unauthenticated`) running the Fastify 21-dimension analyzer; called from `testforge-web` using Google Metadata Server OIDC ID tokens.
- **Database Standard**: Cloud SQL for PostgreSQL via `drizzle-orm` + `postgres` driver (private socket `/cloudsql/...`) — replacing NeonDB in production.
- **Secrets**: GCP Secret Manager only (zero `.env` in images, zero static JSON keys).

## Security & Dual-Engine Consensus Rules
- Never commit `keys.md`, `keys/`, `.env*` (except `.env.example`), or service-account JSON keys.
- Before every PR/deploy:
  1. `gitleaks detect` (using scoped `.gitleaks.toml`) = **0 findings**.
  2. `osv-scanner scan source .` + GCP Artifact Analysis = **0 Critical / 0 High CVEs** before promoting from PIN-gated staging to un-gated production.
- Never push directly to `main`. All changes go through PRs with **AGY ↔ Claude dual-engine review**.
- Staging stays PIN-gated (`STAGING_PIN` mounted from `staging-pin:latest`) until security scans and dual-engine consensus pass.
