FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@11.13.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/database/package.json packages/database/
COPY apps/ingest-api/package.json apps/ingest-api/

RUN pnpm install --frozen-lockfile --filter @logpulse/ingest-api...

COPY packages/schema packages/schema
COPY apps/ingest-api apps/ingest-api

RUN pnpm --filter @logpulse/schema build && pnpm --filter @logpulse/ingest-api build

WORKDIR /app/apps/ingest-api
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
