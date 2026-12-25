[← 返回首页](../README.md) · [架构](ARCHITECTURE.md) · [接口](API.md)

# CFOCI v2 部署与运维

Cloudflare 和 Docker 共用[同一 Worker](../worker/src/index.ts)。选择一种运行方式即可。旧版数据库和密钥文件不能直接挂载给 v2。升级前保存原环境和备份，在独立目录验证新版本。

> 首次访问者可以创建管理员。上线前设置 `SETUP_TOKEN` 或限制入口只允许自己访问。生产环境应在写入第一条凭据前设置 `ENCRYPTION_SECRET`，并将它与数据库分开备份。直接换密钥会导致旧凭据无法解密。

## Cloudflare Workers

新部署使用 Worker `cfoci` 和 D1 `cfoci-db`。已有 v2 部署请先备份，保留原 Worker、域名和 DB 绑定的数据库 ID，核对密钥后再升级，避免自动创建空库。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFOCI)

1. 按[部署按钮说明](https://developers.cloudflare.com/workers/platform/deploy-buttons/)授权创建仓库。按钮使用上游默认分支，部署前确认所选代码为 v2。
2. 选 Node.js 22。项目根目录构建命令为 `npm run build`，部署命令为 `npx wrangler deploy`。前者安装前端依赖并生成静态资源。
3. 核对 [Wrangler 配置](../wrangler.toml)。为 `DB` 创建或绑定 D1 数据库，保留 `EVENT_HUB` 的 SQLite Durable Object 迁移、`ASSETS` 绑定和每分钟 Cron。配置文件预留 D1 自动创建，未写入账号专属 ID。
4. 在 Worker 运行时的 Secrets 中设置两个独立随机值。可在本机分别执行 `openssl rand -hex 32` 生成。只在构建环境设置无法传给请求处理器。
5. 用自己的站点替换[健康检查示例](https://oci.example.com/api/health)中的域名，确认 HTTP 200 和 `ok: true`。打开首页完成首次注册，再登录添加账号。

本地预检使用 Node.js 22，在仓库根目录运行以下命令。使用前检查[平台限额](https://developers.cloudflare.com/workers/platform/limits/)，尤其是定时任务、CPU 时间和子请求。

```bash
npm ci
npm run build
npx wrangler deploy --dry-run
npm run dev
```

本地 Worker 默认监听[开发地址](http://localhost:8787)。开发密钥放入本地 `.dev.vars`，避免复用生产密钥。

### 跟进上游

[同步工作流](../.github/workflows/sync.yml)在下游仓库每天 UTC 00:00 执行，也可在 Actions 手动触发。仅快进更新 main。分叉或历史无关时需手动合并，工作流不会强推。若默认令牌不能写入工作流文件，请检查权限并手动同步一次。同步后检查 Workers Builds 日志和健康端点。

## Docker Compose

升级已有 v2 实例时，沿用原数据卷和密钥，先停旧服务，再启动新服务。将原端口设置转到 `CFOCI_PORT`。

[Compose 编排](../docker-compose.yml)默认使用 GHCR 的 latest 标签。先确认镜像已发布为 v2。测试未发布的分支时，可在源码根目录取消 `build: .` 的注释，换成本地镜像标签，再使用 `docker compose up -d --build --pull never`。

1. 在编排中取消两个密钥环境变量的注释，在本地受限的 `.env` 中赋值。默认端口映射会监听所有地址，宿主机反代时改成 `127.0.0.1:8080:8080`。
2. 默认使用 Docker 命名卷 `cfoci_data:/data`（自动继承镜像内非 root `node` 用户 `UID 1000:1000` 属主，避免 Linux 宿主机 `EACCES` 权限错误）。若改用宿主机目录挂载（`./data:/data`），首次启动前务必执行 `mkdir -p ./data && chown -R 1000:1000 ./data`；升级已有实例前核对实际挂载并备份。
3. 使用已发布镜像时执行以下命令，再访问[本地控制台](http://localhost:8080)。

[GHCR 镜像构建流程](../.github/workflows/docker.yml)发布多个标签。默认使用 `ghcr.io/tanpengsccd/cfoci:latest`。测试用 `:beta`，生产可用 `:2.0` 锁定次版本线，固定补丁版本请指定完整版本号。

```bash
docker compose config --quiet
docker compose pull cfoci
docker compose up -d cfoci
docker compose ps
curl -fsS http://127.0.0.1:8080/api/health
```

[镜像构建工作流](../.github/workflows/docker.yml)面向 linux/amd64 与 linux/arm64。1Panel 或 NAS 可导入同一编排，使用命名卷或按 `1000:1000` 赋权后的持久磁盘目录挂载 `/data`。HTTPS 反代需保留原始 `Host`、透传 `Upgrade` / `Connection` 头以支持 WebSocket 实时推送，并为降级 SSE 关闭响应缓冲。使用与登录一致的域名访问 Passkey 和 OAuth。

### 容器变量

| 名称 | 默认值 | 用途 |
| --- | --- | --- |
| `CFOCI_PORT` | 8080 | Compose 宿主机端口 |
| `HOST` / `PORT` | 0.0.0.0 / 8080 | 容器内监听地址与端口 |
| `DATA_DIR` | /data | D1 和 Durable Objects 的持久化根目录 |
| `ENCRYPTION_SECRET` | 未设置 | 缺省时自动生成主密钥存入 D1，数据库副本也会包含密钥 |
| `SETUP_TOKEN` | 未设置 | 首次注册引导口令 |
| `CFOCI_DISABLE_CRON` | 未设置 | 设为 `1` 可暂停容器内分钟调度，适合恢复演练 |

### 更新与恢复

- 手动升级前导出加密备份，记录镜像版本。需要文件级副本时先停止服务，复制完整数据目录。保留原卷。
- 可选自动更新使用 `docker compose --profile auto-update up -d`。[Watchtower](https://github.com/nicholas-fedor/watchtower) 每天上海时间 04:00 检查带启用标签的容器。它会访问宿主机 Docker socket，仅在信任该权限时启用。
- 恢复前用 `POST /api/backup/import/dry-run` 核对格式、口令、导入模式与对象数量。确认后在面板输入 `RESTORE` 并完成管理员验密。先在隔离实例核对账号、任务及解密结果，再切换流量。

## 常见问题

- 首页空白时检查构建日志和静态资源目录，确认构建发生在部署前。
- 健康检查失败时检查 D1 绑定或数据目录写权限。容器日志可用 `docker compose logs --tail 80 cfoci` 查看。
- 初始化提示口令错误时检查运行时 `SETUP_TOKEN`。已有数据解密失败时先恢复原主密钥，避免继续写入。
- MCP 返回 HTML 时检查代理是否转发 `/mcp`、`/oauth/*` 和 `/.well-known/*`，并核对[接入指南](AI-MCP.md)。
