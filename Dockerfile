# syntax=docker/dockerfile:1.7
# Serai web app — pnpm monorepo, Next.js 15 (standalone output).
#
# Stages: deps → build → runtime. Final image runs only the standalone server
# bundle on a slim node base, no pnpm/no source tree.

FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402 AS base
RUN corepack enable && corepack prepare pnpm@9.15.1 --activate

# ---------- deps ----------
FROM base AS deps
WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/web/package.json apps/web/
COPY apps/cli/package.json apps/cli/
COPY apps/mcp-server/package.json apps/mcp-server/
COPY packages/core/package.json packages/core/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && \
    pnpm install --frozen-lockfile

# ---------- shared core build ----------
FROM base AS core-build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp-server/package.json apps/mcp-server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/core/tsconfig.json packages/core/tsconfig.json
COPY packages/core/src packages/core/src
# The core `build` script runs this post-compile step after its incremental tsc
# (scripts/finalize-package-dist.mjs; Node built-ins only).
COPY scripts/finalize-package-dist.mjs scripts/finalize-package-dist.mjs
RUN pnpm --filter @serai/core build

# ---------- web build ----------
FROM base AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=core-build /app/packages/core/package.json ./packages/core/package.json
COPY --from=core-build /app/packages/core/dist ./packages/core/dist

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp-server/package.json apps/mcp-server/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/web/next.config.mjs apps/web/next.config.mjs
COPY apps/web/postcss.config.mjs apps/web/postcss.config.mjs
COPY apps/web/tailwind.config.ts apps/web/tailwind.config.ts
COPY apps/web/tsconfig.json apps/web/tsconfig.json
COPY apps/web/next-env.d.ts apps/web/next-env.d.ts
COPY apps/web/app apps/web/app
COPY apps/web/components apps/web/components
COPY apps/web/content apps/web/content
COPY apps/web/lib apps/web/lib
COPY apps/web/middleware.ts apps/web/middleware.ts
COPY apps/web/instrumentation.ts apps/web/instrumentation.ts
COPY apps/web/public apps/web/public
# The image's own build entry point. `pnpm --filter @serai/web build` is NOT
# usable here: apps/web/package.json's `build` runs scripts/build-with-provenance.mjs,
# which snapshots packages/core/src, reads Git HEAD and rebuilds @serai/core —
# none of which exists in this stage (.git is .dockerignored, core arrives as
# dist from `core-build`). build-image.mjs derives the same kind of 64-hex
# BUILD_ID digest from the files copied above plus packages/core/dist, so the
# build id stays deterministic without dragging measurement provenance into the
# image. It imports nothing from the repo, so this single file is the whole
# copy surface; apps/web/test/dockerfile-build-inputs.test.ts pins that.
COPY apps/web/scripts/build-image.mjs apps/web/scripts/build-image.mjs

# NEXT_PUBLIC_* are inlined into the client bundle at build time. `.env` is
# .dockerignored (so secrets never enter image layers), so the public values must
# arrive as build args and be promoted to ENV before `next build` runs. These are
# public by definition (they ship to the browser); never add secret vars here.
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_AUTH_PROVIDERS
ARG NEXT_PUBLIC_APP_URL
ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_AUTH_PROVIDERS=$NEXT_PUBLIC_AUTH_PROVIDERS \
    NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL
# Persist Next's incremental compiler cache (.next/cache) across builds via a
# BuildKit cache mount. The web build layer is now invalidated only by the
# Dockerfile inputs copied above, not by docs/tests/reports outside the runtime
# image. The mount lets Next reuse module/optimization cache -> markedly faster
# warm rebuilds. It only accelerates the build: `output: standalone` never copies
# .next/cache into the runtime image (runtime gets .next/standalone + static).
RUN --mount=type=cache,id=next-web,target=/app/apps/web/.next/cache \
    node apps/web/scripts/build-image.mjs

# ---------- mcp build ----------
FROM base AS mcp-build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/mcp-server/node_modules ./apps/mcp-server/node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/cli/package.json apps/cli/package.json
COPY apps/web/package.json apps/web/package.json
COPY --from=core-build /app/packages/core/package.json ./packages/core/package.json
COPY --from=core-build /app/packages/core/dist ./packages/core/dist

COPY apps/mcp-server/package.json apps/mcp-server/package.json
COPY apps/mcp-server/tsconfig.json apps/mcp-server/tsconfig.json
COPY apps/mcp-server/src apps/mcp-server/src
COPY apps/mcp-server/scripts apps/mcp-server/scripts
RUN pnpm --filter @serai/mcp-server build
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --store-dir=/pnpm/store --filter @serai/mcp-server deploy --prod /app/mcp-runtime

# ---------- runtime ----------
FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402 AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3091
ENV HOSTNAME=0.0.0.0
# SERAI_COMMIT and SERAI_HARNESS_* are runtime env vars set by Compose. They are
# deliberately not build args, so a new git SHA can recreate the container
# without invalidating the expensive Next.js image layer.

# Standalone bundle has its own minimal node_modules; static assets sit alongside.
COPY --chown=node:node --from=build /app/apps/web/.next/standalone ./
COPY --chown=node:node --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --chown=node:node --from=build /app/apps/web/public ./apps/web/public

# The commit this image's CODE was built from, baked in where a container
# recreate cannot restamp it. SERAI_COMMIT above is injected at `compose up`
# time, so anything that reads it back only learns what the deployer just
# claimed. This value is fixed at build time, which is what makes it evidence:
# the deploy lane baselines the rebuild decision on the label, and /api/health reports
# the env var as `buildCommit` so the two can be compared.
# Declared here — after every COPY — so a new SHA invalidates only this metadata
# layer and never the expensive Next.js build above.
ARG SERAI_BUILD_COMMIT=unknown
ENV SERAI_BUILD_COMMIT=$SERAI_BUILD_COMMIT
LABEL run.serai.build-commit=$SERAI_BUILD_COMMIT

EXPOSE 3091
USER node
CMD ["node", "apps/web/server.js"]

# ---------- mcp runtime ----------
FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402 AS mcp-runtime
WORKDIR /app
ENV NODE_ENV=production
ENV SERAI_MCP_HTTP_PORT=3092
ENV SERAI_MCP_HTTP_HOST=0.0.0.0

# `pnpm deploy --prod` creates a portable package whose node_modules contains
# only the MCP server's production dependency graph, including the built
# workspace copy of @serai/core. Keep the historical app path so the runtime
# command and module resolution remain stable.
COPY --chown=node:node --from=mcp-build /app/mcp-runtime/package.json ./apps/mcp-server/package.json
COPY --chown=node:node --from=mcp-build /app/mcp-runtime/dist ./apps/mcp-server/dist
COPY --chown=node:node --from=mcp-build /app/mcp-runtime/node_modules ./apps/mcp-server/node_modules

# Same build-time provenance stamp as the web runtime stage above; the deploy lane
# baselines the mcp rebuild decision on this label independently, because the two
# images can legitimately drift apart when only one of them has inputs change.
ARG SERAI_BUILD_COMMIT=unknown
ENV SERAI_BUILD_COMMIT=$SERAI_BUILD_COMMIT
LABEL run.serai.build-commit=$SERAI_BUILD_COMMIT

EXPOSE 3092
USER node
CMD ["node", "apps/mcp-server/dist/index.js"]
