# AGENTS.md — CF-OCI 协作与工程规范

本文件为 CF-OCI 仓库的根级协作约束，面向所有人类贡献者与 AI Coding Agent。

## 1. 项目定位与技术栈

CF-OCI 是自托管的甲骨文 Oracle Cloud (OCI) 多账号全栈运维控制台，单二进制交付、零外置数据库依赖：

- **后端**：Go 1.26（`module ocicore`，`CGO_ENABLED=0` 静态单二进制），入口 `cmd/server/`，HTTP 接口层 `internal/httpapi/`。
- **前端**：Vue 3 + TypeScript + Vite 6 + Tailwind CSS v4（`web/`），编译产物自动输出至 `internal/web/dist/` 并通过 `//go:embed all:dist` 内嵌进 Go 二进制。
- **存储与加密**：纯 Go SQLite（`modernc.org/sqlite`，WAL 模式），敏感凭据使用本地 `master.key` 行绑定 AES-256-GCM 加密。
- **生态接口**：
  - REST API v1（`/api/v1/*` + OpenAPI 3.1 + 弱 ETag + uTools 双轨响应头）
  - OAuth 2.1 PKCE（`/.well-known/*` + `/oauth/*`）
  - Streamable HTTP MCP（`/mcp`）与零依赖 `stdio` 多站桥接脚本（`scripts/mcp-stdio-bridge.mjs`）
  - 原生 WebSSH / SFTP / OCI Console noVNC 隧道与 Telegram Bot 双向指令引擎

## 2. 标准构建与验证命令

本机或 CI 环境中 Go 工具链统一显式指定 `GOPROXY`：

```bash
# 后端静态检查、全量测试与零 CGO 静态构建
GOPROXY=https://proxy.golang.org,direct go vet ./...
GOPROXY=https://proxy.golang.org,direct go test -count=1 ./...
CGO_ENABLED=0 go build -o cf-oci ./cmd/server

# 前端单元测试与构建（自动同步输出至 internal/web/dist/）
cd web && npm test && npm run build

# 前端端到端冒烟（配置 Playwright 后执行）
cd web && npm run test:e2e

# MCP stdio 桥接脚本单元测试
node --test scripts/mcp-stdio-bridge.test.mjs
```

内置零依赖健康检查（容器 `HEALTHCHECK` 与本地排障均不依赖 `curl`/`wget`）：

```bash
./cf-oci --healthcheck
# 可选覆盖探测地址：
./cf-oci --healthcheck --healthcheck-url http://127.0.0.1:8080/api/health
```

## 3. 不可违背的工程与 UX 不变量

### 3.1 前端视觉、主题与资源约束
- **零外部 CDN 与零 Base64 内联字体**：构建产物 `internal/web/dist/` 严禁包含 `fonts.googleapis.com`、`fonts.gstatic.com`、`cdn.jsdelivr.net`、`unpkg.com` 及 `data:font/woff`。
- **Dark Reader 官方双态锁**：浅色主题下页面必须保持 `0` 个 `meta[name="darkreader-lock"]`；深色主题下必须精确存在 `1` 个 `meta[name="darkreader-lock"]`。
- **单轴左侧三级导航**：禁止顶栏 + 侧栏双轴割裂导航；主控区单屏至多 `1` 枚 Primary 主行动按钮。
- **全站强依赖锁定与门禁**：凡外部前置条件未满足（如未添加账号、未配置 Cloudflare 凭据、未开启 WebSSH），严禁使用裸 `:disabled` 静默置灰，必须统一使用 `LockedControlGuard` 或可折叠门禁说明解锁路径。

### 3.2 后端健壮性与分级安全护栏
- **Tier 0（防自锁死）**：在 SQLite `IMMEDIATE` 事务内硬拦截针对当前管理员自身或系统最后一个活跃管理员的封禁、删除与降权，返回结构化 `422`。
- **Tier 1（高危二次确认 + 延迟撤回）**：高危/破坏性操作必须走确认弹窗并支持全局延迟撤回（`admin_action_delay_secs`），安全组规则等高影响接口支持 `?dry_run=true` 无副作用预校验。
- **Tier 2（管理员二次验密）**：凭据签发/吊销、Passkey 管理、加密备份导出/恢复、密码变更与权限调整须强制校验当前管理员密码（`POST /api/auth/verify-password`）并落不可变审计日志。
- **API / OAuth / MCP 凭据写隔离**：所有 API Token 与 OAuth 令牌（含 `full` 作用域）严禁修改密码、管理 Passkey/Token 或恢复备份，统一硬返回 `403 credential_modification_forbidden`。

### 3.3 契约与构建同步
- 任何前端页面、路由或后端 API / MCP 契约变更，必须同步更新对应 Go / Vitest / Node 单元测试。
- 修改 `web/` 后必须执行 `npm run build` 更新嵌入目录 `internal/web/dist/`，避免单二进制内嵌陈旧产物。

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
