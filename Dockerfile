# syntax=docker/dockerfile:1.7
# LINE 9: The Last Dispatch — production image (Express + ConversationRelay WS + /watch UI)

ARG NODE_VERSION=22

# ---------- build stage: full deps, compile web (vite) + server (tsc) ----------
FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app
ENV CI=1
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY src ./src
COPY web ./web
RUN pnpm run build

# ---------- prod stage: runtime deps only, non-root ----------
FROM node:${NODE_VERSION}-slim AS prod
WORKDIR /app
ENV NODE_ENV=production \
    TRUST_PROXY=1 \
    PORT=3200 \
    MEMORY_FILE=/app/data/caller-memory.json \
    CI=1
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod \
 && pnpm store prune \
 && mkdir -p /app/data \
 && chown -R node:node /app/data
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3200
# node:slim ships without curl; use Node's built-in fetch for the probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3200)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server/server.js"]
