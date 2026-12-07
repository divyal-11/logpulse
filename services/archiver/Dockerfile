FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@11.13.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY services/archiver/package.json services/archiver/

RUN pnpm install --frozen-lockfile --filter @logpulse/archiver...

COPY packages/schema packages/schema
COPY services/archiver services/archiver

RUN pnpm --filter @logpulse/schema build && pnpm --filter @logpulse/archiver build

WORKDIR /app/services/archiver
ENV NODE_ENV=production
CMD ["node", "dist/index.js"]
