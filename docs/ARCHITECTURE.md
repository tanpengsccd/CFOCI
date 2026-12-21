[← 返回首页 README](../README.md)

# CF-OCI 架构与安全白皮书

本文档详述 CF-OCI 的整体分层架构、后端核心服务模块、分级安全防护模型、前端 UX 工程约束，以及相对上游开源项目的架构演进与致谢说明。

---

## 1. 系统分层架构

CF-OCI 坚持**单二进制零依赖**交付哲学：编译期将 Vue 3 + TypeScript + Tailwind CSS v4 静态产物（含本地自托管 `.woff2` 字体）写入 `internal/web/dist/`，经 `//go:embed all:dist` 打入 Go 1.26 静态二进制（`CGO_ENABLED=0`），运行期仅读写本地 SQLite 数据库（WAL 模式）与受限 `master.key`。

```mermaid
flowchart TB
  subgraph Clients["客户端与生态入口"]
    Browser["Web 控制台 (Vue 3 SPA)"]
    AI["Claude / Gemini / IDE (MCP + OAuth 2.1)"]
    UTools["uTools / CLI / 脚本 (REST API v1)"]
    TG["Telegram Bot 双向指令"]
  end

  subgraph Binary["CF-OCI 单静态二进制 (Go 1.26, CGO_ENABLED=0)"]
    HTTP["HTTP / SSE / WebSocket 网关 (internal/httpapi)"]
    Auth["鉴权与护栏层 (Session + CSRF · Passkey · Tier 0/1/2 · 403 硬隔离)"]
    API["生态适配层 (apiv1 · mcpserver · oauth21)"]
    Services["核心业务引擎 (accountsvc · instancesvc · huntsvc · autosvc · nlbsvc · rescuesvc · terminal · backupsvc)"]
    Crypto["行绑定加密层 (cryptobox: AES-256-GCM + master.key)"]
    Store[("纯 Go SQLite WAL (modernc.org/sqlite)")]
  end

  subgraph External["外部云端与基础设施"]
    OCI["Oracle Cloud REST / Console API"]
    CF["Cloudflare DNS API"]
    Proxy["可选一对一出口代理池 (SOCKS5 / HTTP)"]
  end

  Browser & AI & UTools --> HTTP
  HTTP --> Auth --> API & Services
  TG --> Services
  Services --> Crypto --> Store
  Services --> Proxy --> OCI
  Services --> OCI
  Services --> CF
```

### 关键运行时特性
- **优雅停机排空**：监听 `SIGINT` / `SIGTERM` 后按顺序关闭 SSE 事件总线 → 排空在途 HTTP 请求 → 等待后台任务、实例状态监视器与调度循环收敛 → 安全关闭 SQLite WAL 连接，避免重启损库。
- **断点续跑调度**：抢机（`huntsvc`）、自动换 IP（`autosvc`）与容量监控（`capacitysvc`）均以持久化 `next_at` 驱动，服务重启后原样延续退避窗口，绝不重置退避从而触发 Oracle 限流。

---

## 2. 核心业务模块清单

| 模块包 | 职责与核心能力 |
| :--- | :--- |
| `internal/accountsvc` & `internal/permsvc` | 多租户 OCI `config` 解析、连通性逐项探测、**23 项三态权限体检**（IAM 策略解析 + 只读接口探测 + 一键补权语句生成）与 IDCS 身份域治理 |
| `internal/proxypool` & `internal/ociconn` | 单代理单账号防关联隔离池、按租户与全局并发限流器、公网监听默认禁连私网网段的 SSRF 防护 |
| `internal/instancesvc` & `internal/netsvc` | 跨账号实例聚合同步、电源过渡态实时监视与 SSE 推送、引导卷/块存储扩缩容、VCN/子网/公网 IPv4 & IPv6 与安全组规则管理（支持 `?dry_run=true` 预校验） |
| `internal/huntsvc` & `internal/capacitysvc` | ARM 定时抢机与升配队列（默认先执行只读容量报告预检、按 `OutOfCapacity` / `Throttled` / `QuotaExceeded` 分类退避）与独立容量守候雷达 |
| `internal/autosvc` & `internal/cfclient` | 按目标 CIDR 定时换 IP 调度引擎，联动 Cloudflare 主凭据无副作用多维只读体检与 DNS A/AAAA 记录自动同步 |
| `internal/nlbsvc` | 免费 AMD Micro 实例 500Mbps Network Load Balancer 带宽一键解锁与回收 |
| `internal/rescuesvc` | **9 步安全自动救砖 / 缩小引导卷**流水线：状态备份 → 停机 → 分离引导卷 → 挂载至辅助节点修复/重装 → 回挂 → 启动复核，每步记录可追踪作业日志 |
| `internal/terminal` | Go 原生 **WebSSH**（`golang.org/x/crypto/ssh` + `xterm.js`）、**SFTP** 在线文件浏览/编辑/上传下载（`pkg/sftp`）与 **OCI Console noVNC** 浏览器救砖隧道（WebSocket 代理 + 空闲超时回收） |
| `internal/billingsvc` | 跨账号费用汇总（按币种隔离绝不混加）、分钟级（`1m` / `5m` / `1h` / `1d`）流量监测与每月 10 TB 免费出站流量进度追踪 |
| `internal/tgbot` & `internal/notify` | Telegram Bot 长轮询 / Webhook 双向运维指令、定时每日播报，以及多渠道事件通知订阅矩阵 |
| `internal/backupsvc` & `internal/cryptobox` | 基于 `Argon2id` + `AES-256-GCM` 的加密全量备份信封导出与两阶段 `dry-run` 原子事务恢复；数据库内所有敏感凭据均行绑定加密落盘 |
| `internal/apiv1` / `internal/mcpserver` / `internal/oauth21` / `internal/webauthn` | REST API v1 + 实时 OpenAPI 3.1 + 弱 ETag + uTools 双轨头；无状态 Streamable HTTP `/mcp`（24 工具 / 5 Resources / 3 Prompts）；标准 OAuth 2.1 PKCE（`S256`）动态注册与授权；WebAuthn Passkey 无密码登录 |

---

## 3. 分级安全模型与凭据隔离

CF-OCI 持有多个 Oracle Cloud 租户的控制凭据，安全模型以**保险箱**为设计原点，实施四层硬约束：

### 3.1 Tier 0 — 防自锁死（数据库事务硬拦截）
- 在 SQLite `IMMEDIATE` 事务内校验目标用户与当前管理员身份，硬拦截针对**当前登录管理员自身**或**系统最后一个活跃管理员**的封禁、删除与降权请求，返回结构化 `HTTP 422`，彻底消除误操作导致的控制面自锁。

### 3.2 Tier 1 — 结构化二次确认与全局延迟撤回
- 终止实例、删除账号、解绑/释放预留 IP、清空规则等破坏性操作禁止静默一键执行，前端统一走结构化确认弹窗（列明目标对象与影响范围，不可逆操作要求键入确认词），确认后进入由全局设置变量 `admin_action_delay_secs`（默认 `10s`，可配 `0–60s`）驱动的跨页浮动撤回条；
- 安全组规则与加密备份导入等高影响接口提供无副作用 `dry-run` 预校验，先审差异再执行。

### 3.3 Tier 2 — 管理员二次验密与不可变审计
- 签发/吊销静态 API Token 或 OAuth 授权、注册/删除 Passkey、修改登录密码、修改全局延迟撤回秒数、更新 Telegram Bot 凭据以及导出/恢复加密备份，强制通过 `POST /api/auth/verify-password` 核验当前管理员密码；
- 全部写操作（含 Web 会话、API Token、OAuth 2.1、Telegram Bot）统一落盘**不可变审计日志**，精确记录操作者来源（`actor_kind`）、关联令牌 ID、来源 IP 与操作结果。

### 3.4 API / OAuth / MCP 强制凭据写隔离（`HTTP 403`）
- 无论静态 API Token 还是 OAuth 2.1 令牌（**即使拥有 `full` / `mcp:full` 作用域**），服务端均在路由中间件层硬拦截任何访问密码修改、TOTP 管理、Passkey 管理、Token 治理、私钥导出与备份恢复的请求，统一返回：
  ```json
  {
    "ok": false,
    "code": "credential_modification_forbidden",
    "error": "API/OAuth 令牌禁止修改管理员凭据、管理令牌或执行系统恢复"
  }
  ```
- 静态令牌明文仅在签发响应中返回一次，数据库仅存单向哈希；OAuth Refresh Token 拒绝直接作为 Bearer 访问业务接口。

---

## 4. 前端 UX 工程原则

前端界面与交互体系对标 [tanpengsccd/CF-Server-Monitor](https://github.com/tanpengsccd/CF-Server-Monitor)，在 CI 与 E2E 中强制固化以下不变量：

- **零外链资源与本地自托管字体**：采用 `@fontsource-variable/geist` 与 `@fontsource-variable/jetbrains-mono` 将 `.woff2` 随构建打包进 `internal/web/dist/assets/`，CI 强制校验零 `fonts.googleapis.com` / `cdn.jsdelivr.net` / `unpkg.com` 外链及零 Base64 内联 `data:font/woff`。
- **三态主题与 Dark Reader 官方双态锁**：支持跟随系统 / 浅色 / 深色三态即时切换；深色模式下精确注入 `1` 份 `<meta name="darkreader-lock">`，浅色模式下自动清除为 `0` 份，避免浏览器插件二次反色破坏对比度。
- **单轴左侧三级导航 + 全局 `⌘K`**：以单源路由注册表（`web/src/lib/navigation.ts`）同时驱动左侧三级导航、顶部全路径可点击面包屑与 `⌘K / Ctrl+K` 命令面板，主视口单屏至多保留 `1` 枚实心 Primary 行动按钮。
- **全站 `LockedControlGuard` 强锁定与折叠门禁**：凡前置依赖未就绪（如未接入 OCI 账号、未通过 Cloudflare 只读权限体检、未开启终端总闸），严禁使用静默裸 `:disabled` 置灰，统一通过 `LockedControlGuard` 施加真实键盘阻断（`disabled` / `inert`）并外显缺权状态芯片与一键解锁引导。
- **高频表单安全模板复用与防抖浮层**：详情与编辑统一走单层右侧 Sheet（禁止弹窗叠弹窗）；底部撤回条、保存条与 Toast 统一交由 `BottomStack` 协调；高频新建表单在复用上次常规参数时强制清空私钥/令牌、去重实例名并按目标环境复位拓扑敏感开关。

---

## 5. 上游项目对比与致谢

CF-OCI 站在优秀开源社区的肩膀上演进，谨向以下项目及作者致谢：

| 参考项目 | 授权与定位 | CF-OCI 的继承与演进 |
| :--- | :--- | :--- |
| [jsongmax/oci-core](https://github.com/jsongmax/oci-core) | MIT · Go + Vue 轻量 OCI 多账号面板 | 继承其纯 Go 单二进制、零 CGO SQLite、OCI 签名引擎、配额/账单与多账号身份色体系；在此基础上重构单轴 CFSMX 交互架构，新增 Wave 2–6 全套网络/救砖/终端/AI MCP/OAuth 2.1/Passkey/备份与分级安全护栏 |
| [Yohann0617/oci-helper](https://github.com/Yohann0617/oci-helper) | 开源 · 经典甲骨文运维助手 | 吸收其贴近一线运维的核心场景（自动换 IP 联动 Cloudflare DNS、免费 AMD 500Mbps NLB 解锁、自动救砖、Telegram Bot 双向控制），全部用纯 Go 无外部依赖重写并接入统一审计与安全门禁 |
| [tanpengsccd/CF-Server-Monitor](https://github.com/tanpengsccd/CF-Server-Monitor) | 开源 · 现代化单轴运维监控面板 | 对齐其视觉语义 Token、三态主题与 Dark Reader 协议、单轴三级导航、`LockedControlGuard` 权限门禁以及 REST API v1 + Streamable HTTP MCP + OAuth 2.1 + uTools 生态标准 |
