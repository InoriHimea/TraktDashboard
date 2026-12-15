# Dependency resolution strategy (P1-T07):
# We intentionally install with pnpm (matching pnpm-lock.yaml and CI) in a Node base,
# then run on Bun. All runtime dependencies (hono, postgres, ioredis, bullmq, drizzle,
# jose, zod, p-limit) are pure-JS and Bun-compatible, so there is no native-addon ABI
# mismatch between the install and run stages. Bun is used only as the TS-native runtime.
# For isolated builds, pass digest-pinned equivalents of these two base images.
ARG NODE_BASE_IMAGE=node:22-alpine
ARG BUN_BASE_IMAGE=oven/bun:1.2-alpine
FROM ${NODE_BASE_IMAGE} AS deps
WORKDIR /app

# Build args for registry configuration
ARG NPM_REGISTRY=https://registry.npmjs.org/
ARG APK_MIRROR=https://dl-cdn.alpinelinux.org/alpine

# Install pnpm via npm
RUN npm install -g pnpm@10.19.0 --registry=${NPM_REGISTRY}

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml bunfig.toml ./
COPY patches/ ./patches/
COPY packages/types/package.json ./packages/types/
COPY packages/db/package.json ./packages/db/
COPY packages/i18n/package.json ./packages/i18n/
COPY apps/api/package.json ./apps/api/

RUN pnpm install --frozen-lockfile

# ─── Production image ─────────────────────────────────────────────────────────
# Bun runs TypeScript natively — no build step needed.
# Pinned to the 1.2 minor (matches the bun-types the workspace targets).
FROM ${BUN_BASE_IMAGE} AS runner
WORKDIR /app

# Build args for registry configuration
ARG APK_MIRROR=https://dl-cdn.alpinelinux.org/alpine
ARG APK_RUNTIME_BRANCH=

COPY apps/api/install-runtime-deps.sh /tmp/install-runtime-deps.sh
# Keep the legacy path for existing builders; an explicit branch uses an isolated repository list.
RUN APK_MIRROR="${APK_MIRROR%/}" \
    && test -n "$APK_MIRROR" \
    && if [ -z "$APK_RUNTIME_BRANCH" ] && [ "$APK_MIRROR" != "https://dl-cdn.alpinelinux.org/alpine" ]; then \
      sed -i "s|https://dl-cdn.alpinelinux.org/alpine|${APK_MIRROR}|g" /etc/apk/repositories; \
    fi \
    && sh /tmp/install-runtime-deps.sh "$APK_MIRROR" "${APK_RUNTIME_BRANCH:-}" \
    && rm /tmp/install-runtime-deps.sh

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules
COPY packages/ ./packages/
COPY apps/api/ ./apps/api/
# (packages/db/drizzle is already included by `COPY packages/ ./packages/` above)

COPY apps/api/docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

EXPOSE 3001

ENTRYPOINT ["./docker-entrypoint.sh"]
