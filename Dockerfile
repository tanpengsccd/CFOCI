# syntax=docker/dockerfile:1
FROM node:22-slim AS builder
WORKDIR /app
ARG VERSION=3.0.0
ARG CHANNEL=stable
ARG COMMIT_SHA=
COPY package.json package-lock.json ./
RUN npm ci
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci
COPY . .
ENV APP_VERSION=${VERSION} CFOCI_CHANNEL=${CHANNEL} CFOCI_COMMIT_SHA=${COMMIT_SHA}
RUN npm run build:frontend && node docker/build-worker.mjs
# Worker 业务依赖已打包，运行时只保留 Miniflare 及其依赖树。
RUN npm prune --omit=dev && node -e "require('miniflare')"

FROM node:22-slim AS runtime
WORKDIR /app
ARG VERSION=3.0.0
ARG CHANNEL=stable
ARG COMMIT_SHA=
LABEL org.opencontainers.image.title="CFOCI" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${COMMIT_SHA}" \
      org.opencontainers.image.source="https://github.com/tanpengsccd/CFOCI" \
      org.opencontainers.image.licenses="MIT"
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* && mkdir -p /data && chown -R node:node /data /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATA_DIR=/data APP_VERSION=${VERSION} CFOCI_CHANNEL=${CHANNEL} CFOCI_COMMIT_SHA=${COMMIT_SHA}
COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/docker ./docker
EXPOSE 8080
VOLUME ["/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||'8080';fetch('http://127.0.0.1:'+p+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1));"
CMD ["node", "docker/server.mjs"]
