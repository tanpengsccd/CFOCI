# AGENTS.md — CFOCI 协作与工程规范

本文件为 CFOCI 仓库的根级协作约束，面向所有人类贡献者与 AI Coding Agent。

## 1. 项目定位与技术栈

CFOCI v3 是基于 TypeScript 的 Oracle Cloud 多账号运维控制台。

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
npm --prefix web test            # 含 150 条前端单测 + ipv6-fix / capacity-topbar-v3 / qa-systemic-gates 全仓静态 AST 门禁
npm run build:frontend
node docker/build-worker.mjs
npx wrangler deploy --dry-run
node --test scripts/mcp-stdio-bridge.test.mjs scripts/release-meta.test.mjs
python3 scripts/sanitize.py
```

使用独立空目录启动集成环境，在另一个终端执行双套 Playwright E2E（`smoke.spec.ts` 功能烟雾 + `geometry-all-routes.spec.ts` 全站 28 路由 × 7 视口真实几何门禁）。禁止将测试指向生产数据。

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
- **单轴左侧三级导航与单人管理员直觉排版**：面向单人自托管运维管理员，禁止顶栏 + 侧栏双轴割裂导航；层级清晰、分区边界明确，杜绝控件/按钮因异步加载乱跳（CLS 抖动）、依赖关系混乱或视觉分割不清；主控区单屏至多 `1` 枚 Primary 主行动按钮。
- **低调克制配色 + 醒目异常提示**：主界面遵循中性低饱和度克制配色，仅在真实错误、限流、过期、危操作等异常场景以高对比醒目语义色突出呈现，绝不喧宾夺主。
- **复杂功能内嵌引导与全站强依赖门禁**：涉及多步或前置依赖的复杂能力（抢机、9 步救砖、NLB 500M、防失联安全组、Passkey/MCP/Telegram Bot）须在入口提供简明步骤/前提引导；凡外部前置条件未满足（如未添加账号、未配置 Cloudflare 凭据、未配置通知渠道），严禁使用裸 `:disabled` 静默置灰，必须统一使用 `LockedControlGuard` 或可折叠门禁说明解锁路径。
- **切页与切子标签零白屏（0ms 面包屑 + 顶部醒目快闪进度条）**：点击任意左侧菜单、快捷入口或页内子标签的第 `0ms`，顶部面包屑必须基于乐观路由/子标签状态立刻切换至目标路径并附带克制加载提示，视口最顶层（`position: fixed; top: 0; height: 3px; z-index: 9999`）必须同步亮起高可见度翡翠绿快速流光进度条（统一覆盖路由分包加载、子标签异步加载与前台业务 API，自动排除静默心跳/后台轮询），主内容区同步渲染等结构骨架屏，严禁出现无提示白屏等待或 `mode="out-in"` 造成的空帧。
- **一次性配置解析框自动清空与级联依赖全量清除（设计与 QA 强制门禁）**：凡属一次性粘贴/导入解析类窗口（如添加 OCI 账号的 OCI config 解析框），解析回填成功后必须按「① 先原子清空全部下游字段、已选文件/私钥及 `<input type="file">.value` 与所有旧校验/401 报错 → ② 仅回填新配置真实存在的非空字段（缺失项保持空白，绝不继承上一实体旧值）→ ③ 立即清空一次性解析框并给内联反馈」三步执行；全站任意表单/弹窗/筛选器在切换上游实体（账号/区域/实例/Zone/安全列表/渠道类型/备份文件）或修改上游凭据时，必须同步原子清空下游缓存、子项选择与旧报错横幅，并纳入单测与 Playwright E2E 回归验收。
- **即时交互反馈、防白屏与高延迟可观测**：点击与提交必须立即呈现禁用/加载反馈，严禁页面切换白屏或无响应；对 OCI 云端探测、权限体检、IPv6 分配、救砖与批量操作等高延迟链路须明确展示阶段进度、耗时/超时、完整排障原因（保留 `step`/`ociCode`/`hint` 绝不截断）与缓存降级状态；搜索筛选、刷新与高频按钮须施加防抖/节流与冷却保护，防止重复请求轰炸。

### 3.2 后端健壮性、OCI 限速、Workers 免费额度与分级安全护栏
- **OCI API 限速与 Cloudflare Workers 免费额度硬约束**：
  - 单请求出站子请求硬顶 `<= 50`（所有聚合/批量/Cron/DO 路径统一挂 `SubrequestBudget` 记账，预留动态成本，超预算优雅返回 `pendingRefresh` / `budget_skipped` / `budget_exceeded` 而绝不崩溃或锁空冷却）；
  - 单请求并发出站连接硬顶 `<= 6`（单账号 FIFO 信号量 `<= 2`，跨账号并发 `<= 2`，总外联 `<= 4`）；热路径 JS CPU 远低于 `10ms`；
  - D1 零隐式全表 `SCAN` 与临时排序（由 `EXPLAIN QUERY PLAN` 自动化单测门禁守护），迁移脚本与运行期 `ensureSchema` 保持 100% 幂等兼容；
  - Durable Object 优先走 WebSocket Hibernation（空闲零 GB-s 计费），降级 SSE 设连接上限与有界生命周期滚转，DO `alarm()` 本地直推事件严禁自重入 `stub.fetch('/broadcast')`；
  - 工作台采用 Cache-First 两级持久化缓存，仅硬鉴权 `401` 标账号异常，超时/`429`/`5xx` 字段级沿用快照标 `partial` 或进入退避冷却。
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

## 6. 双通道开源发布纪律

本仓库采用 **Beta 滚动测试通道 + Main 正式稳定通道** 双轨发布体系，所有贡献者与 AI Agent 必须严格遵守：

1. **先推 `beta`、严禁直推 `main`**：所有新功能与修复先合入/推送至 `beta` 分支完成实测验证，未经维护者明确放行严禁直接合并或推送 `main`。
2. **CI 5 路全绿硬门控**：Docker 镜像构建（`.github/workflows/docker.yml`）与 GitHub Release 发布（`.github/workflows/release.yml`）仅作为可复用工作流由 `.github/workflows/ci.yml`（5 路门禁全绿后）或 `.github/workflows/promote-release.yml` 受控触发，禁止绕过 CI 直接发镜。
3. **滚动 `beta-latest` 零冲突、零邮件轰炸**：`beta` 分支自动更新单一滚动标签 `beta-latest`（严禁创建与 `beta` 分支同名的 Git Tag），并通过 `gh release edit` 原地更新 Pre-release，避免反复建删向 Watch 用户轰炸邮件。
4. **预发布严禁污染 `:latest` 与 `:X.Y`**：`beta` 分支仅发布 `:beta` 与 `:sha-xxxxxx`；预发布标签（`vX.Y.Z-...`）仅发布 `:beta`、`:X.Y.Z-...` 与 `:sha-xxxxxx`，严禁任何情况下覆写 `:latest` 或 `:major.minor`。
5. **一键晋升正式版**：正式发版统一通过 `Promote Release (Beta → Main)` 完成 Semver 校验、祖先防分叉检查、全链路 CI 复检、快进合入 `main`、原子打标 `vX.Y.Z` 及 `Latest` Release 发布；若包含 `.github/workflows/` 改动且无 `RELEASE_PAT`，遵循自动创建的 Release PR 合并后以 `source=main` 重跑完成发版。
6. **Workflow 安全红线**：所有第三方 GitHub Actions `uses:` 必须钉死完整 40 位 commit SHA；顶层权限锁定 `contents: read`，仅发镜 job 授予 `packages: write`，仅发版/晋升 job 授予 `contents: write`（及 PR 兜底所需的 `pull-requests: write`）。
7. **部署变绿后强制线上回归验证**：凡推送发布至 Beta 或生产环境且部署流水线变绿后，**严禁仅以“部署绿灯”宣告完工**，必须立即在真实线上环境执行端到端回归验证（覆盖本次核心痛点、切页/子标签零白屏与进度条、一次性解析框与级联清除、核心写操作与 Console/Network 零报错）并留存验真结果后方可汇报交付。
