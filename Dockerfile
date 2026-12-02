# ---- Build frontend ----
FROM node:22-alpine AS web-build
WORKDIR /app/web
COPY web/package*.json ./
RUN npm install
COPY web/ ./
RUN npm run build

# ---- Server ----
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Pick up Alpine security fixes released after the base image was built.
RUN apk upgrade --no-cache
COPY server/package*.json ./server/
# npm is only needed to install; removing it keeps its bundled dependencies
# (and their CVEs) out of the runtime image.
RUN npm ci --prefix server --omit=dev \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
COPY server/ ./server/
COPY --from=web-build /app/web/dist ./web/dist

ENV DATA_DIR=/data
ENV PORT=3000
VOLUME /data
EXPOSE 3000
CMD ["node", "server/src/index.js"]
