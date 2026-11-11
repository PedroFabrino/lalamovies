FROM node:22-bookworm AS builder

WORKDIR /app

RUN npm install -g pnpm@11.25.0

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/relay-monitor/package.json ./apps/relay-monitor/

RUN pnpm install --filter @mdm/relay-monitor...

COPY apps/relay-monitor ./apps/relay-monitor
RUN pnpm --filter @mdm/relay-monitor build

FROM node:22-bookworm AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/relay-monitor/package.json ./apps/relay-monitor/

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/apps/relay-monitor/node_modules ./apps/relay-monitor/node_modules
COPY --from=builder /app/apps/relay-monitor/dist ./apps/relay-monitor/dist

CMD ["node", "apps/relay-monitor/dist/index.js"]
