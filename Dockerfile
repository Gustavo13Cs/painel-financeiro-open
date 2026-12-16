# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN chown node:node /app
ENV NEXT_TELEMETRY_DISABLED=1
USER node

FROM base AS dependencies
COPY --chown=node:node package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund

FROM dependencies AS builder
COPY --chown=node:node . .
RUN mkdir -p public && npm run build

FROM dependencies AS development
COPY --chown=node:node . .
ENV NODE_ENV=development HOSTNAME=0.0.0.0 PORT=3000
CMD ["node", "scripts/start-local.mjs"]

FROM base AS worker
COPY --chown=node:node scripts/sync-banks.mjs scripts/sync-sheets.mjs ./scripts/
CMD ["node", "scripts/sync-banks.mjs"]

FROM dependencies AS migrate
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node scripts/migrate.ts ./scripts/migrate.ts
COPY --chown=node:node drizzle ./drizzle
ENV NODE_ENV=production
CMD ["node", "scripts/migrate.ts"]

FROM base AS runner
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/.next/static ./.next/static
COPY --from=builder --chown=node:node /app/public ./public
EXPOSE 3000
CMD ["node", "server.js"]
