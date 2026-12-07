FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@11.13.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/database/package.json packages/database/
COPY services/parser-workers/package.json services/parser-workers/

RUN pnpm install --frozen-lockfile --filter @logpulse/parser-workers...

COPY packages/schema packages/schema
COPY packages/database packages/database
COPY services/parser-workers services/parser-workers

RUN pnpm --filter @logpulse/schema build && pnpm --filter @logpulse/database build && pnpm --filter @logpulse/parser-workers build

WORKDIR /app/services/parser-workers
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
