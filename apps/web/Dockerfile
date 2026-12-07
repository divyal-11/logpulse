FROM node:22-alpine AS builder
WORKDIR /app
RUN npm install -g pnpm@11.13.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/schema/package.json packages/schema/
COPY packages/database/package.json packages/database/
COPY apps/web/package.json apps/web/

RUN pnpm install --frozen-lockfile --filter @logpulse/web...

COPY packages/schema packages/schema
COPY packages/database packages/database
COPY apps/web apps/web

RUN pnpm --filter @logpulse/schema build && pnpm --filter @logpulse/database build && pnpm --filter @logpulse/web build

WORKDIR /app/apps/web
ENV NODE_ENV=production
EXPOSE 3000
CMD ["pnpm", "start", "-p", "3000"]
