[← 返回首页 README](../README.md)

# CF-OCI 部署与运维手册

CF-OCI 采用 `CGO_ENABLED=0` 纯 Go 单静态二进制交付，内嵌完整 Vue 3 前端与纯 Go SQLite（WAL 模式），无需外置数据库、Redis 或 Node.js 运行时。本文档覆盖 Docker Compose、可选自动追新、原生 `systemd` 单二进制部署、HTTPS/WebSocket 反向代理、完整环境变量、加密备份与常见排障。

> 本文档所有示例均已脱敏，统一使用 [https://oci.example.com](https://oci.example.com)、`192.0.2.10` / `198.51.100.0/24` 与 `demo_token_placeholder`。

---

## 1. Docker Compose 部署（VPS / NAS / 1Panel 推荐）

官方多架构镜像（`linux/amd64`、`linux/arm64`）托管于 [GitHub Packages (GHCR)](https://github.com/tanpengsccd/cf-oci/pkgs/container/cf-oci)：`ghcr.io/tanpengsccd/cf-oci:latest`。

### 1.1 标准启动（3 步上线）

容器默认以**非 root 用户（uid `10001`）**配合只读根文件系统（`read_only: true`、`cap_drop: [ALL]`）运行，Linux 宿主机首次启动前请先创建并授权 `./data` 持久目录：

```bash
mkdir -p cf-oci/data && cd cf-oci
chown -R 10001:10001 ./data
curl -fsSLO https://raw.githubusercontent.com/tanpengsccd/cf-oci/main/docker-compose.yml
docker compose up -d
```

- 查看启动日志与健康状态：
  ```bash
  docker compose ps
  docker compose logs -f cf-oci
  ```
- 若宿主机前方已有 Nginx / Caddy / 1Panel OpenResty 反代，建议将 [docker-compose.yml](../docker-compose.yml) 中的端口映射收紧为仅本机回环监听：
  ```yaml
  ports:
    - "127.0.0.1:${CF_OCI_PORT:-8080}:8080"
  ```
- **1Panel / NAS 用户说明**：在 1Panel「容器 → 编排」直接粘贴 [docker-compose.yml](../docker-compose.yml) 内容，并在宿主机挂载目录执行一次 `chown -R 10001:10001` 即可；随后在「网站 → 反向代理」指向 `127.0.0.1:8080` 并申请 TLS 证书。

### 1.2 启用可选自动追新（`--profile auto-update`）

默认 `docker compose up -d` 保持稳态不自动升级；如需每日凌晨 `04:00` 自动拉取最新镜像并滚动重建，可按需启用内置 `auto-update` profile：

```bash
docker compose --profile auto-update up -d
```

- **镜像选型说明**：Compose 采用活跃维护的 [nicholas-fedor/watchtower](https://github.com/nicholas-fedor/watchtower)（`ghcr.io/nicholas-fedor/watchtower:latest`），已避开已于 2025 年末归档停更的旧版 `containrrr/watchtower`。
- **隔离安全保证**：配置中强制传入 `--label-enable --cleanup`，Watchtower **仅会更新**带有 `com.centurylinklabs.watchtower.enable=true` 标签的 `cf-oci` 容器，**绝不波及**宿主机上的其他业务容器。
- 如仅希望接收新版本推送通知而不自动重启容器，可在宿主机单独部署 [crazy-max/diun](https://github.com/crazy-max/diun) 或 [getwud/wud](https://github.com/getwud/wud)。

---

## 2. 单静态二进制部署（`systemd`）

适用于无 Docker 环境或低内存 VPS（可低至 64 MB 内存平稳运行）。

### 2.1 获取或编译二进制

- **方式 A（推荐）**：前往 [GitHub Releases](https://github.com/tanpengsccd/cf-oci/releases) 下载对应架构归档（`linux_amd64` / `linux_arm64` / `darwin_*` / `windows_amd64`）并核验 `SHA256SUMS.txt`：
  ```bash
  sha256sum -c SHA256SUMS.txt --ignore-missing
  tar xzf cf-oci_*_linux_amd64.tar.gz
  sudo install -m 0755 cf-oci /usr/local/bin/cf-oci
  ```
- **方式 B（从源码编译，需 Go 1.26 + Node 22）**：
  ```bash
  cd web && npm ci && npm run build
  cd .. && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /usr/local/bin/cf-oci ./cmd/server
  ```

### 2.2 配置 `systemd` 服务单元

```bash
sudo useradd --system --home-dir /var/lib/cf-oci --shell /usr/sbin/nologin cfoci
sudo install -d -m 0700 -o cfoci -g cfoci /var/lib/cf-oci
```

创建 `/etc/systemd/system/cf-oci.service`：

```ini
[Unit]
Description=CF-OCI Oracle Cloud Multi-Account Console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=cfoci
Group=cfoci
WorkingDirectory=/var/lib/cf-oci
ExecStart=/usr/local/bin/cf-oci
Restart=on-failure
RestartSec=5s
Environment=OCICORE_ADDR=127.0.0.1:8080
Environment=OCICORE_DATA_DIR=/var/lib/cf-oci
Environment=OCICORE_TRUST_PROXY=true
Environment=OCICORE_LOG_LEVEL=info
Environment=TZ=Asia/Shanghai

# 最小权限与文件系统加固
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/cf-oci

[Install]
WantedBy=multi-user.target
```

启动并验证内置零依赖健康探针（不依赖 `curl`/`wget`，HTTP `200` 退出码为 `0`）：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now cf-oci
/usr/local/bin/cf-oci --healthcheck
```

---

## 3. HTTPS 反向代理配置（Nginx / Caddy）

启用 **WebAuthn Passkey**、**OAuth 2.1 Remote MCP**、**SSE 实时推送**（`/api/events`）以及 **WebSSH / noVNC WebSocket 隧道** 时，必须在前方配置正规域名的 HTTPS 反向代理，并在 CF-OCI 中开启 `OCICORE_TRUST_PROXY=true`。

### 3.1 Caddy（自动签发 HTTPS，推荐）

```caddyfile
oci.example.com {
    reverse_proxy 127.0.0.1:8080 {
        # 关闭缓冲以保证 SSE (/api/events) 实时推送
        flush_interval -1
    }
}
```

### 3.2 Nginx / 1Panel OpenResty

```nginx
server {
    listen 443 ssl http2;
    server_name oci.example.com;

    ssl_certificate     /etc/nginx/certs/oci.example.com.pem;
    ssl_certificate_key /etc/nginx/certs/oci.example.com.key;

    # 允许上传加密备份与 SFTP 文件
    client_max_body_size 128m;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host  $host;

        # WebSocket 支持（WebSSH / noVNC）
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_upgrade;

        # 关闭响应缓冲，避免 SSE 实时事件卡顿
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

> 若 Nginx 主配置尚未定义 `$connection_upgrade`，请在 `http { ... }` 块添加：`map $http_upgrade $connection_upgrade { default upgrade; '' close; }`。

---

## 4. 完整环境变量一览

配置全部通过环境变量注入（向下兼容早期 `OCI_TOOLS_*` 前缀，以 `OCICORE_*` 为优先）：

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `OCICORE_ADDR` | `127.0.0.1:8080` | 监听地址；容器镜像内默认为 `0.0.0.0:8080` |
| `OCICORE_DATA_DIR` | `./data` | 持久化目录，存放 SQLite（`oci-tools.db`）与默认 `master.key` |
| `OCICORE_MASTER_KEY` | 空 | 64 位十六进制主密钥；显式注入后不在数据目录落盘 `master.key` |
| `OCICORE_MASTER_KEY_FILE` | 空 | 指定独立于 `OCICORE_DATA_DIR` 的受限主密钥文件路径（如 Docker Secrets） |
| `OCICORE_SETUP_TOKEN` | 空 | 首次初始化防抢注引导令牌；非回环监听且留空时自动生成写入 `data/setup.token` |
| `OCICORE_SESSION_TTL` | `12h` | 管理员登录会话滑动有效期（最低 `1m`） |
| `OCICORE_TRUST_PROXY` | `false` | 仅在可信反代后开启，用于解析真实客户端 IP、Passkey RPID 与 OAuth Discovery URL |
| `OCICORE_ALLOW_PRIVATE_PROXY` | 回环 `true` / 公网 `false` | 是否允许代理池连接回环/私网地址，默认公网部署关闭防内网探测 |
| `OCICORE_PROXY_ALLOWED_NETS` | 空 | 当禁用私网代理时，逗号分隔显式放行的私网 CIDR（如 `198.51.100.0/24`） |
| `OCICORE_NOTIFY_ALLOWED_NETS` | 空 | 允许 Webhook / SMTP 通知访问的额外内网 CIDR 白名单 |
| `OCICORE_LOG_LEVEL` | `info` | 结构化日志级别：`debug` / `info` / `warn` / `error` |
| `OCICORE_LOG_FORMAT` | `text` | 日志输出格式：`text` 或 `json` |
| `OCICORE_STATIC_DIR` | 空 | 开发调试用外部静态前端目录；留空则使用二进制内置 `embed.FS` 产物 |
| `TZ` | `Asia/Shanghai` | 本地时区（影响审计时间、日志与 Telegram 每日播报） |

---

## 5. 加密备份导出与两阶段 `dry-run` 原子恢复 SOP

CF-OCI 的全部 OCI 账号私钥、Cloudflare 凭据、SSH 连接档案与自动化任务均以 `master.key` 加密存储在 `/data/oci-tools.db` 中。建议在版本升级、迁机或定期运维前按以下流程备份与演练：

### 5.1 导出全量加密备份

1. 进入 **系统设置 → 备份与数据恢复**。
2. 输入高强度**备份加密口令**（独立于面板登录密码，后端经 Argon2id 派生密钥并以 AES-256-GCM 加密整个备份信封，可按需勾选是否包含审计日志）。
3. 点击 **导出加密备份** 并通过 **Tier 2 管理员密码核验**，妥善离线保管 `.json` 密文文件。

### 5.2 两阶段 `dry-run` 原子恢复

1. 在目标 CF-OCI 实例进入 **系统设置 → 备份与数据恢复**，上传密文备份文件并填写导出时的加密口令。
2. 选择恢复策略：**`merge`（增量合并）** 或 **`replace`（全量覆盖）**。
3. **阶段一（无副作用预检 `dry-run`）**：点击 **预检恢复**（`POST /api/backup/import/dry-run`），后端解密并校验信封完整性，逐项列出待恢复数量、键冲突清单与告警，**此时不写入任何数据库表**。
4. **阶段二（原子落库）**：核对预检清单无误后，输入确认词 `RESTORE` 并完成 **Tier 2 管理员密码核验**，后端在单个 SQLite 事务内重新用目标实例的 `master.key` 加密落库；任一步骤失败均自动整事务回滚，保证数据库不损毁。

> **容器卷防误删提示**：宿主机同步或重建容器前，请先通过 `docker inspect cf-oci` 核实 `/data` 挂载路径；严禁对包含 `./data` 的部署目录执行 `rsync --delete`。

---

## 6. 常见排障

- **公网启动首次访问提示需要「初始化引导令牌」**：当 `OCICORE_ADDR` 监听非回环地址（如容器内 `0.0.0.0:8080`）且未设置 `OCICORE_SETUP_TOKEN` 时，CF-OCI 会自动生成一次性引导令牌写入 `/data/setup.token` 防止公网抢注。执行 `cat ./data/setup.token`（或 `docker exec cf-oci cat /data/setup.token`）复制填入即可完成初始化。
- **端口 `8080` 冲突**：在同目录创建 `.env` 写入 `CF_OCI_PORT=18080` 后重新执行 `docker compose up -d`。
- **WebSSH / noVNC 建连立即断开，或页面实时状态不刷新**：检查反代是否透传 `Upgrade` / `Connection` 头（WebSocket）并关闭 `proxy_buffering off`（SSE `/api/events`）。
- **无法注册或使用 WebAuthn Passkey**：浏览器 WebAuthn 规范强制要求 **HTTPS + 有效域名**（本地仅豁免 `localhost`），裸 IP 地址（例如 [http://192.0.2.10:8080](http://192.0.2.10:8080)）无法作为合法 RPID。请配置 HTTPS 域名反代并开启 `OCICORE_TRUST_PROXY=true`。
- **OAuth 2.1 客户端提示发现地址为本机回环**：当客户端读到 [http://127.0.0.1:8080](http://127.0.0.1:8080) 而非公网域名时，通常是因为反代后未开启 `OCICORE_TRUST_PROXY=true` 或反代未转发 `X-Forwarded-Proto: https` 与 `X-Forwarded-Host` 请求头。
