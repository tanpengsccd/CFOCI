# AGENTS.md — CF-OCI 协作与工程规范

本文件为 CF-OCI 仓库的根级协作约束，面向所有人类贡献者与 AI Coding Agent。

## 1. 项目定位与技术栈

CF-OCI v2 是基于 TypeScript 的 Oracle Cloud 多账号运维控制台。

- [Worker](worker/src/index.ts)统一装配 Hono 面板、REST v1、OAuth 2.1、MCP、Passkey 和 Cron。
- [Vue 前端](web/README.md)由 Vite 构建至根目录 dist，Cloudflare Assets 与 Docker 共用。
- [部署配置](wrangler.toml)使用 DB（D1）、EVENT_HUB（Durable Object）与 ASSETS。Docker 通过 [Miniflare](docker/server.mjs) 运行同一 Worker，持久化目录为 /data。
- [架构](docs/ARCHITECTURE.md)与[部署手册](docs/DEPLOY.md)需和运行时同步。

## 2. 标准构建与验证命令

使用 Node.js 22，从仓库根目录执行。

```bash
npm ci
npm --prefix web ci
npm run typecheck:worker
npm run test:worker
npm --prefix web test
npm run build:frontend
node docker/build-worker.mjs
npx wrangler deploy --dry-run
node --test scripts/mcp-stdio-bridge.test.mjs
python3 scripts/sanitize.py
```

使用独立空目录启动集成环境，在另一个终端执行 Playwright。禁止将测试指向生产数据。

```bash
HOST=127.0.0.1 PORT=18112 DATA_DIR="$(mktemp -d)" node docker/server.mjs
# 另一终端
curl -fsS http://127.0.0.1:18112/api/health
E2E_BASE_URL=http://127.0.0.1:18112 npm --prefix web run test:e2e
```

## 3. 不可违背的工程与 UX 不变量

### 3.1 前端视觉、主题与资源约束
- **零外部 CDN 与零 Base64 内联字体**：构建产物 `dist/` 严禁包含 `fonts.googleapis.com`、`fonts.gstatic.com`、`cdn.jsdelivr.net`、`unpkg.com` 及 `data:font/woff`。
- **Dark Reader 官方双态锁**：浅色主题下页面必须保持 `0` 个 `meta[name="darkreader-lock"]`；深色主题下必须精确存在 `1` 个 `meta[name="darkreader-lock"]`。
- **单轴左侧三级导航**：禁止顶栏 + 侧栏双轴割裂导航；主控区单屏至多 `1` 枚 Primary 主行动按钮。
- **全站强依赖锁定与门禁**：凡外部前置条件未满足（如未添加账号、未配置 Cloudflare 凭据、未配置通知渠道），严禁使用裸 `:disabled` 静默置灰，必须统一使用 `LockedControlGuard` 或可折叠门禁说明解锁路径。

### 3.2 后端健壮性与分级安全护栏
- **Tier 0（防自锁死）**：在 D1 原子写入内硬拦截针对当前管理员自身或系统最后一个活跃管理员的封禁、删除与降权，返回结构化 `422`。
- **Tier 1（高危二次确认 + 延迟撤回）**：高危/破坏性操作必须走确认弹窗并支持全局延迟撤回（`admin_action_delay_secs`），安全组规则等高影响接口支持 `?dry_run=true` 无副作用预校验。
- **Tier 2（管理员二次验密）**：凭据签发/吊销、Passkey 管理、加密备份导出/恢复、密码变更与权限调整须强制校验当前管理员密码（`POST /api/auth/verify-password`）并落不可变审计日志。
- **API / OAuth / MCP 凭据写隔离**：所有 API Token 与 OAuth 令牌（含 `full` 作用域）严禁修改密码、管理 Passkey/Token 或恢复备份，统一硬返回 `403 credential_modification_forbidden`。

### 3.3 契约与构建同步
- 任何前端页面、路由或后端 API / MCP 契约变更，必须同步更新对应 Worker / Vitest / Node 单元测试。
- 修改 `web/` 后必须执行 根目录 `npm run build:frontend` 更新静态资源，禁止提交 dist 或 docker/dist。

## 4. 强制触发 Skill 清单

执行对应类型任务前，须先按规范通读并严格落实以下 Skill（不省略子参考文档）：

| 任务场景 | 必用 Skill |
| :--- | :--- |
| 前端 UI / 管理后台 / 设置页 / 配色 / 导航 / 交互动效 | `web-ux-engineering-standards`（含 `references/color-contrast-and-tokens.md`、`references/overlays-navigation-and-mobile.md`）、`impeccable`、`emil-design-eng` |
| 后端 API / 状态机 / `dry-run` 预校验 / 鉴权审计 / 迁移 | `backend-robustness-engineering` |
| Docker / Compose / GHCR / CI / Release 多平台交付 | `multi-platform-deploy-engineering` |
| README 与开源文档体系 / 视觉截图 | `readme-visual-craft` |
| Web 前端交付真机视觉与交互验收 | `ego-browser` |

## 5. 提交前脱敏红线门禁

每次 `git commit` 与 `git push` 之前，必须执行 `git diff --cached | grep '^+'` 全量自检：

- **严禁提交**：真实个人域名、真实公网 IP、真实 OCI OCID、私钥原文（`BEGIN PRIVATE KEY` / `BEGIN RSA PRIVATE KEY`）、API 指纹、个人邮箱/手机号、真实 Token/Webhook URL 或本机用户绝对路径。
- **统一占位符**：域名使用 `example.com` / `oci.example.com`（RFC 2606）；IPv4 使用 `192.0.2.x` / `198.51.100.x` / `203.0.113.x`（RFC 5737）；密钥与令牌示例统一使用 `demo_token_placeholder`。
