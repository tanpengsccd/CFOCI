[← 返回首页](../README.md) · [部署指南](DEPLOY.md)

# CF-OCI v2 架构与安全

[Worker 入口](../worker/src/index.ts)在两种运行环境下共享 Hono 路由、数据库访问和调度逻辑。Cloudflare 直接加载 TypeScript 入口。Docker 由 [esbuild 脚本](../docker/build-worker.mjs)打包，再由 [Node 入口](../docker/server.mjs)启动 Miniflare。

```mermaid
flowchart LR
  Browser["浏览器"] --> Assets["ASSETS · Vue"]
  Browser --> Panel["面板 API · Cookie"]
  Client["脚本 / AI"] --> Eco["REST v1 / MCP / OAuth"]
  Panel --> App["Hono · Worker"]
  Eco --> App
  Cron["分钟调度"] --> App
  App --> D1[("DB · D1")]
  App --> Events["EVENT_HUB · Durable Object"]
  Events -- SSE --> Browser
  App --> Cloud["OCI / Cloudflare API"]
```

## 一次请求经过哪里

1. [静态路由](../wrangler.toml)优先把 `/api/*`、`/mcp`、`/.well-known/*` 和 `/oauth/*` 交给 Worker。静态页面和本地字体由 Assets 提供。
2. [协议入口](../worker/src/eco/registerEcoRoutes.ts)先隔离令牌与管理凭据，再处理 Passkey、REST、MCP 与 OAuth。各协议自行处理预检。
3. [面板入口](../worker/src/routes/registerOpsRoutes.ts)为业务写操作检查 CSRF，按路由校验会话。未知接口返回 JSON 404，避免客户端将首页当成数据解析。
4. [OCI 客户端](../worker/src/oci/)使用 WebCrypto 为区域 API 请求签名。无需在目标实例安装代理。v2 未提供旧版 WebSSH、SFTP 和 noVNC 隧道。

## 数据和调度

| 组件 | 职责 |
| --- | --- |
| [D1](../worker/src/db/schema.ts) | 幂等建表，保存用户、会话、账号、实例、任务与审计数据。结构与 [SQL](../migrations/0001_init.sql) 同步 |
| [EventHub](../worker/src/durable/eventHub.ts) | 汇聚事件，已登录浏览器通过 `GET /api/events` 订阅 SSE |
| [Cron](../worker/src/cron/scheduler.ts) | 处理定时任务。容器按分钟调用同一 scheduled 入口，上一轮未完成时跳过本轮 |
| [前端](../web/README.md) | Vue 3 单页应用，Vite 输出静态资源。宣传图独立存放在[文档目录](screenshots/) |

容器在挂载卷中分别保存 D1 与 Durable Object 状态。收到 SIGTERM 或 SIGINT 时停止调度、等待运行中的任务，再释放 Miniflare。云端与本地存储彼此独立。

## 权限与凭据

- [登录密码](../worker/src/crypto/password.ts)使用带随机盐的 PBKDF2-SHA256。面板支持 TOTP 和 WebAuthn Passkey。
- [加密层](../worker/src/crypto/cryptobox.ts)使用 HKDF-SHA256 派生密钥，并以 AES-256-GCM 绑定行上下文。未设置独立密钥时，自动生成的密钥与密文同库存储。
- [用户管理](../worker/src/routes/users.ts)保护当前管理员和最后一名活跃管理员。高危操作需要确认，凭据管理需管理员二次验密。
- [API 令牌](../worker/src/apiv1/auth.ts)分 read 与 full 两级，可限制账号。即使同时携带有效面板 Cookie，令牌访问受保护的凭据路径仍返回 403。
- [备份恢复](../worker/src/routes/backup.ts)先预检，再确认并验密。恢复演练应使用独立数据库并关闭任务调度。

接口契约见 [REST API](../API.md) 和 [MCP 指南](AI-MCP.md)。跨模块验证见[集成测试](../worker/test/integration-full.test.ts)。
