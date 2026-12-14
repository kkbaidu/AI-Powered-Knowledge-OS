# syntax=docker/dockerfile:1
# One image for the API, the worker and the release step; only the command differs
# (compose.production.yml). Build from the repository root:
#   docker build -f apps/api/Dockerfile -t atlas-api .

ARG NODE_VERSION=22

# ---- build: all dependencies, compile TypeScript, then keep production ones only ----
FROM node:${NODE_VERSION}-bookworm-slim AS build
RUN npm install --global pnpm@12.9.1
WORKDIR /repo

# Manifests first: this layer, and the install below, are reused until they change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @atlas/api

COPY apps/api apps/api
RUN pnpm --filter @atlas/api build \
 && pnpm --filter @atlas/api deploy --prod /out

# ---- runtime: Node, production dependencies, compiled code. No compiler, no pnpm ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# The base image also ships npm, npx, corepack and yarn, and nothing here runs them:
# they hold nearly everything a scanner finds in the image. Remove them, and take the
# Debian security updates published since the base image was built (ADR-026).
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /opt/yarn-* /usr/local/lib/node_modules \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
COPY --from=build /out/drizzle ./drizzle
# Amazon RDS's certificate authorities (from truststore.pki.rds.amazonaws.com), added to
# the ones Node trusts, so POSTGRES_SSL=true can verify the database's certificate rather
# than just encrypt (ADR-028). Kept in the repository: a build never downloads it.
COPY apps/api/certs/rds-global-bundle.pem ./certs/
ENV NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem

# Not root: a hole in the app cannot rewrite its own code. Files stay owned by root,
# so the "node" user can read them and nothing more.
USER node
EXPOSE 4000

# Liveness only (the process answers), as an orchestrator would check it. No curl in a
# slim image, and none is needed: Node has fetch.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/api/v1/health/live').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# Node runs directly, not through pnpm or npm, so it receives SIGTERM itself and shuts
# down cleanly. Telemetry loads first and stays off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
CMD ["node", "--import", "./dist/telemetry/instrumentation.js", "dist/server.js"]
