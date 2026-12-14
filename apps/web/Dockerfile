# syntax=docker/dockerfile:1
# The web app as a standalone Next.js server. Build from the repository root:
#   docker build -f apps/web/Dockerfile -t atlas-web .

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS build
RUN npm install --global pnpm@12.9.1
WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter @atlas/web

COPY apps/web apps/web

# Where the proxy sends /api/v1. Next.js writes rewrites into the build, so this is a
# build argument: setting it when the container starts changes nothing (ADR-024).
ARG ATLAS_API_URL=http://api:4000
ENV ATLAS_API_URL=${ATLAS_API_URL} NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @atlas/web build

# ---- runtime: only the files the server was traced to need ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
# The base image also ships npm, npx, corepack and yarn, and nothing here runs them:
# they hold nearly everything a scanner finds in the image. Remove them, and take the
# Debian security updates published since the base image was built (ADR-026).
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* /opt/yarn-* /usr/local/lib/node_modules \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 \
    # Docker sets HOSTNAME to the container id, and Next.js listens on HOSTNAME: without
    # this the server answers only on that name, and nothing outside can reach it.
    HOSTNAME=0.0.0.0
WORKDIR /app

COPY --from=build /repo/apps/web/.next/standalone ./
COPY --from=build /repo/apps/web/.next/static ./apps/web/.next/static

USER node
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "apps/web/server.js"]
