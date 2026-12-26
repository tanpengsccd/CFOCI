[← 返回首页](../README.md) · [架构](ARCHITECTURE.md) · [接口](API.md)

# CFOCI v3 部署与运维

Cloudflare Workers 与 Docker 共用[同一 Worker](../worker/src/index.ts)。选择一种运行方式即可。旧版 Go v1 数据库与密钥文件不能直接挂载给 v3；已有 v2 部署在升级至 v3 时，D1 / SQLite 会在启动阶段自动幂等补齐新增表与索引，升级前仍建议先导出加密备份留存。

> 首次访问者可以创建管理员。上线前设置 `SETUP_TOKEN` 或限制入口只允许自己访问。生产环境应在写入第一条凭据前设置 `ENCRYPTION_SECRET`，并将它与数据库分开备份。直接更换主密钥会导致旧凭据无法解密。

## 发布通道选择（Stable vs Beta）

| 通道 | 分支 / 标签 | GitHub Release | Docker 镜像标签 | 适用场景 |
| --- | --- | --- | --- | --- |
| **Stable（正式版）** | `main` / `vX.Y.Z` | [Latest 正式版](https://github.com/tanpengsccd/CFOCI/releases/latest) | `:latest` · `:3.0.0` · `:3.0` · `:sha-xxxxxx` | 公开同好与生产自托管（默认推荐） |
| **Beta（测试版）** | `beta` / `vX.Y.Z-beta.N` | [Beta 滚动预发布 (`beta-latest`)](https://github.com/tanpengsccd/CFOCI/releases/tag/beta-latest) | `:beta` · `:3.1.0-beta.1`（仅预发布 Tag）· `:sha-xxxxxx` | 尝鲜新功能与前置自用验证（绝不污染 `:latest` 与 `:X.Y`） |

所有镜像与 Release 均受 [CI 工作流](../.github/workflows/ci.yml) 5 路门禁（`worker` / `frontend` / `mcp-bridge` / `sanitize` / `docker-smoke`）全绿前置保护。

## Cloudflare Workers

新部署使用 Worker `cfoci` 和 D1 `cfoci-db`。已有部署请先备份，保留原 Worker、域名与 `DB` 绑定的数据库 ID，核对密钥后再升级，避免自动创建空库。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFOCI)

1. 按[部署按钮说明](https://developers.cloudflare.com/workers/platform/deploy-buttons/)授权创建仓库（默认拉取上游 `main` 正式分支）。
2. 选 Node.js 22。项目根目录构建命令为 `npm run build`，部署命令为 `npx wrangler deploy`。前者安装前端依赖并生成静态资源至 `dist/`，同时自动读取 `WORKERS_CI_BRANCH` 与 `WORKERS_CI_COMMIT_SHA` 注入构建版本与通道信息。
3. 核对 [Wrangler 配置](../wrangler.toml)。为 `DB` 创建或绑定 D1 数据库，保留 `EVENT_HUB` 的 SQLite Durable Object 迁移、`ASSETS` 绑定和每分钟 Cron。配置文件预留 D1 自动创建，未写入账号专属 ID。
4. 在 Worker 运行时 **Variables and Secrets** 中设置两个独立随机 Secret（`ENCRYPTION_SECRET` 与 `SETUP_TOKEN`，可在本机分别执行 `openssl rand -hex 32` 生成）。若部署在 `beta` 分支并希望 `/api/health` 同时输出 `"channel": "beta"`，可额外添加纯文本变量 `CFOCI_CHANNEL=beta`。
5. 用自己的站点替换[健康检查示例](https://oci.example.com/api/health)中的域名，确认返回 HTTP 200、`ok: true`、`version` 与 `channel`。打开首页完成首次注册，再登录添加 OCI 账号。

### 单分支关闭 Non-production branch builds（重要避坑）

Cloudflare Workers Builds 默认会为非生产分支执行 `wrangler versions upload` 预览构建。由于 CFOCI 在 `wrangler.toml` 中声明了 Durable Objects `[[migrations]]`（`EventHub`），预览上传命令会触发 Cloudflare 平台限制导致构建报假错。

- 请前往 Cloudflare Dashboard → 对应 Worker → **Settings → Build** → **Branch control**；
- 将生产分支固定为 `main`（稳定同好）或 `beta`（尝鲜测试）；
- **关闭 `Non-production branch builds`**，即可彻底消除预览构建误报。

本地预检使用 Node.js 22，在仓库根目录运行以下命令。使用前核对[平台限额](https://developers.cloudflare.com/workers/platform/limits/)（v3 已内置 `<= 50` 子请求统一预算、`<= 6` 出站连接与 WebSocket Hibernation 保护）。

```bash
npm ci
npm run build
npx wrangler deploy --dry-run
npm run dev
```

本地 Worker 默认监听[开发地址](http://localhost:8787)。开发密钥放入本地 `.dev.vars`，避免复用生产密钥。

### 跟进上游（Upstream Sync）

[同步工作流](../.github/workflows/sync.yml)在下游 Fork 与一键克隆仓中每天 UTC 00:00 自动执行，也可随时在仓库 **Actions** 页面手动点击 **Run workflow** 追新。工作流仅执行安全的 `git merge --ff-only` 快进同步上游 `main`，绝不强推覆盖本地改动。若上游改动了 `.github/workflows/` 导致默认 `GITHUB_TOKEN` 无权写入，按日志提示在 GitHub 页面点击一次 **Sync fork** 或在本地使用具备 `workflow` 权限的凭据快进推送一次即可恢复自动追新。同步完成后 Cloudflare Workers Builds 会自动触发上线。

## Docker Compose

升级已有实例时，沿用原数据卷和 `ENCRYPTION_SECRET`，先拉取新镜像再重建容器。

[Compose 编排](../docker-compose.yml)默认拉取 `ghcr.io/tanpengsccd/cfoci:latest`（稳定正式版）。若需尝鲜测试通道，可将 `image` 改为 `ghcr.io/tanpengsccd/cfoci:beta`。测试本地未发布分支时，可在源码根目录取消 `build: .` 的注释并运行 `docker compose up -d --build --pull never`。

### GHCR 双通道镜像标签对照表

| 镜像标签 | 来源 | 是否推进 `:latest` | 建议用途 |
| --- | --- | --- | --- |
| `ghcr.io/tanpengsccd/cfoci:latest` | `main` 分支 / 正式 `vX.Y.Z` 标签 | 是 | 生产默认最新正式版 |
| `ghcr.io/tanpengsccd/cfoci:3.0.0` | `main` 分支 / 正式 `v3.0.0` 标签 | 是 | 锁定精确补丁版本 |
| `ghcr.io/tanpengsccd/cfoci:3.0` | `main` 分支 / 正式 `v3.0.x` 标签 | 是 | 锁定次版本线自动收补丁 |
| `ghcr.io/tanpengsccd/cfoci:beta` | `beta` 分支 / `vX.Y.Z-beta.N` 标签 | **否（严格隔离）** | 滚动测试版（面板内自动显式标注 `Beta` 徽标） |
| `ghcr.io/tanpengsccd/cfoci:3.1.0-beta.1` | 显式预发布标签 `v3.1.0-beta.1` | **否（严格隔离）** | 固定某一预发布快照 |
| `ghcr.io/tanpengsccd/cfoci:sha-xxxxxx` | 每次通过 CI 的构建 | 否 | 精确回滚至指定提交 |

1. 在编排中取消两个密钥环境变量的注释，在本地受限的 `.env` 中赋值。默认端口映射会监听所有地址，宿主机反代时改成 `127.0.0.1:8080:8080`。
2. 默认使用 Docker 命名卷 `cfoci_data:/data`（自动继承镜像内非 root `node` 用户 `UID 1000:1000` 属主，避免 Linux 宿主机 `EACCES` 权限错误）。若改用宿主机目录挂载（`./data:/data`），首次启动前务必执行 `mkdir -p ./data && chown -R 1000:1000 ./data`；升级已有实例前核对实际挂载并备份。
3. 使用已发布镜像时执行以下命令，再访问[本地控制台](http://localhost:8080)。

```bash
docker compose config --quiet
docker compose pull cfoci
docker compose up -d cfoci
docker compose ps
curl -fsS http://127.0.0.1:8080/api/health
```

[镜像构建工作流](../.github/workflows/docker.yml)面向 `linux/amd64` 与 `linux/arm64`。1Panel 或 NAS 可导入同一编排，使用命名卷或按 `1000:1000` 赋权后的持久磁盘目录挂载 `/data`。HTTPS 反代需保留原始 `Host`、透传 `Upgrade` / `Connection` 头以支持 WebSocket Hibernation 实时推送，并为降级 SSE 关闭响应缓冲。使用与登录一致的域名访问 Passkey 和 OAuth。

### 容器变量

| 名称 | 默认值 | 用途 |
| --- | --- | --- |
| `CFOCI_PORT` | `8080` | Compose 宿主机端口 |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | 容器内监听地址与端口 |
| `DATA_DIR` | `/data` | D1 和 Durable Objects 的持久化根目录 |
| `ENCRYPTION_SECRET` | 未设置 | 缺省时自动生成主密钥存入 D1，数据库副本也会包含密钥 |
| `SETUP_TOKEN` | 未设置 | 首次注册引导口令 |
| `CFOCI_DISABLE_CRON` | 未设置 | 设为 `1` 可暂停容器内分钟调度，适合恢复演练 |
| `APP_VERSION` | 镜像构建注入 | 覆盖对外展示与健康接口版本号（默认读取 `package.json`） |
| `CFOCI_CHANNEL` | `stable` / 镜像注入 | 显式声明运行通道（`stable` 或 `beta`） |
| `CFOCI_COMMIT_SHA` | 镜像构建注入 | 7 位提交短哈希，未设置时前端与接口自动省略 |

### 更新与恢复

- 手动升级前导出加密备份，记录镜像版本。需要文件级副本时先停止服务，复制完整数据目录，保留原卷。
- 可选自动更新使用 `docker compose --profile auto-update up -d`。[Watchtower](https://github.com/nicholas-fedor/watchtower) 每天上海时间 04:00 检查带启用标签的容器。它会访问宿主机 Docker socket，仅在信任该权限时启用。
- 恢复前用 `POST /api/backup/import/dry-run` 核对格式、口令、导入模式与对象数量。确认后在面板输入 `RESTORE` 并完成管理员验密。先在隔离实例核对账号、任务及解密结果，再切换流量。

## 维护者发版指南（Promote Release）

上游仓库采用「`beta` 滚动验证 → 一键 `Promote Release` 晋升 `main` 正式发版」双轨机制：

1. **日常迭代（Beta 通道）**：功能与修复先推送至 `beta`。CI 5 路全绿后自动推送 `ghcr.io/tanpengsccd/cfoci:beta` 并原地更新滚动预发布 `beta-latest`（不删不重建，零 Watch 邮件轰炸）。
2. **正式晋升（Stable 通道）**：待 `beta` 实测验收通过后，前往 GitHub Actions 运行 **Promote Release (Beta → Main)**（[promote-release.yml](../.github/workflows/promote-release.yml)）：
   - 填写目标正式版本号 `version`（严格 `X.Y.Z`，如 `3.0.0`），可先勾选 `dry_run=true` 演练预览；
   - 正式执行时自动校验 Semver、确认 `origin/main` 为 `origin/beta` 祖先、跑通全部 5 路 CI 门禁、必要时同步升版 `package.json` 并过脱敏门禁、原子推送 `beta` + `main` + `vX.Y.Z` 标签，随后自动构建正式多架构镜像（`:latest` / `:X.Y.Z` / `:X.Y`）并发布 `Latest` Release。
   - **Workflow 文件改动兜底**：若 `origin/main..origin/beta` 包含 `.github/workflows/` 修改且未配置 `RELEASE_PAT`，工作流不会硬报错，而是自动创建/复用 `beta → main` Release PR；合并 PR 后以 `source=main` 重跑一次即可完成打标、发镜与正式发布。

## 常见问题

- 首页空白时检查构建日志和静态资源目录，确认构建发生在部署前。
- Cloudflare 非生产分支报 Durable Objects 迁移错误时，按上文关闭 `Non-production branch builds`。
- 健康检查失败时检查 D1 绑定或数据目录写权限。容器日志可用 `docker compose logs --tail 80 cfoci` 查看。
- 初始化提示口令错误时检查运行时 `SETUP_TOKEN`。已有数据解密失败时先恢复原主密钥，避免继续写入。
- MCP 返回 HTML 时检查代理是否转发 `/mcp`、`/oauth/*` 和 `/.well-known/*`，并核对[接入指南](AI-MCP.md)。
