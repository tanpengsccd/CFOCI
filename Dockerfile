# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# 1. 前端构建阶段（始终运行在 BUILDPLATFORM 原生架构上，避免 QEMU 慢编译）
#
# 必须先于 Go 构建：后端使用 //go:embed all:dist 将前端静态产物内嵌进单二进制。
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:24-alpine AS web

WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci

COPY web/ ./
# vite.config.ts 的 outDir 指向 ../internal/web/dist，产物会落在 /src/internal/web/dist
RUN npm run build


# ---------------------------------------------------------------------------
# 2. Go 多架构静态编译阶段（支持 linux/amd64 与 linux/arm64，CGO_ENABLED=0）
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=${GOPROXY}

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download

COPY . .
# 使用第一阶段产出的最新前端静态文件，避免带入宿主机陈旧 dist。
COPY --from=web /src/internal/web/dist ./internal/web/dist

ARG VERSION=docker
ARG TARGETOS=linux
ARG TARGETARCH=amd64

# CGO_ENABLED=0：全栈依赖均为纯 Go（modernc.org/sqlite、go-webauthn 等），
# 无需目标架构 libc/gcc 工具链即可直接交叉编译完全静态的 amd64/arm64 二进制。
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build \
      -trimpath \
      -ldflags="-s -w -X main.version=${VERSION}" \
      -o /out/cf-oci ./cmd/server


# ---------------------------------------------------------------------------
# 3. 轻量非 root 运行时镜像（零 curl/wget 依赖，最小攻击面）
# ---------------------------------------------------------------------------
FROM alpine:3.21

LABEL org.opencontainers.image.title="CF-OCI" \
      org.opencontainers.image.description="Self-hosted Oracle Cloud (OCI) multi-account management console with WebSSH, noVNC, REST API v1, OAuth 2.1, and MCP" \
      org.opencontainers.image.source="https://github.com/tanpengsccd/cf-oci" \
      org.opencontainers.image.licenses="MIT"

# ca-certificates：校验 OCI / Cloudflare / Telegram HTTPS 证书链；
# tzdata：本地时区日志与定时任务对齐。
# 健康检查直接调用内置 `--healthcheck` 探针，无需安装 curl 或 wget。
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -g 10001 -S cfoci \
    && adduser -u 10001 -S -G cfoci -h /app cfoci \
    && mkdir -m 0700 -p /data /app \
    && chown -R cfoci:cfoci /data /app

WORKDIR /app
COPY --from=build /out/cf-oci /usr/local/bin/cf-oci

# /data 持久卷存放 SQLite 数据库（oci-tools.db）与主密钥（未通过环境变量外置时）。
VOLUME ["/data"]

USER cfoci

ENV OCICORE_ADDR=0.0.0.0:8080 \
    OCICORE_DATA_DIR=/data \
    OCICORE_LOG_LEVEL=info \
    OCICORE_LOG_FORMAT=text \
    TZ=Asia/Shanghai

EXPOSE 8080

# 零外部依赖原生探针：通过二进制自身请求本地 /api/health（状态码 200 返回 0）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["/usr/local/bin/cf-oci", "--healthcheck"]

ENTRYPOINT ["/usr/local/bin/cf-oci"]
