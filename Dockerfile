# ---- Build frontend ----
FROM node:25-alpine AS web-build
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- Server dependencies ----
# better-sqlite3 is a native module. Where no prebuilt binary exists for this
# platform (e.g. Alpine on ARM) npm compiles it, so this stage has the tools.
FROM node:25-alpine AS server-deps
WORKDIR /app/server
RUN apk add --no-cache python3 make g++
COPY server/package*.json ./
RUN npm ci --omit=dev

# ---- Runtime ----
# CI builds this stage without its layer cache (no-cache-filters: runtime), so the
# apk upgrade below picks up Alpine fixes even when the base image has not changed.
FROM node:25-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Pick up Alpine security fixes released after the base image was built, and
# drop npm/corepack: the server never runs them, and their bundled
# dependencies were the image's only HIGH/CRITICAL findings.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY --from=server-deps /app/server/node_modules ./server/node_modules
COPY server/ ./server/
COPY --from=web-build /app/web/dist ./web/dist

ENV DATA_DIR=/data
ENV PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "server/src/index.js"]
