<div align="center">

# CF-OCI

**自托管甲骨文 OCI 多账号全栈运维底座 · Web 控制台 × WebSSH / noVNC × AI MCP × uTools**

<p>
  <img src="https://img.shields.io/badge/Go-1.26%20Single%20Binary-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <img src="https://img.shields.io/badge/Storage-Pure%20Go%20SQLite%20WAL-0F766E?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite WAL">
  <a href="API.md"><img src="https://img.shields.io/badge/REST%20API%20v1-OpenAPI%203.1-0284C7?style=flat-square" alt="REST API v1"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="MIT License"></a>
</p>

<p><a href="#核心能力">核心能力</a> · <a href="#工作原理15-秒看懂">架构原理</a> · <a href="#30-秒极速上手">快速上手</a> · <a href="docs/AI-MCP.md">AI &amp; MCP 接入</a> · <a href="API.md">REST API v1 手册</a></p>

</div>

基于 [jsongmax/oci-core](https://github.com/jsongmax/oci-core) 深度演进，融合 [Yohann0617/oci-helper](https://github.com/Yohann0617/oci-helper) 运维能力，交互体系与 API/MCP 生态对标 [CFSMX](https://github.com/tanpengsccd/CFSMX)。单二进制内嵌前端与纯 Go SQLite（零 CGO），所有 OCI 私钥与数据严格留存在你自己的服务器磁盘。

## 核心能力

| 维度 | 关键特性 |
| :--- | :--- |
| **多账号与权限体检** | 粘贴 OCI `config` 自动解析、三态权限体检（策略解析 + 只读探测 + 一键补权）、单代理单账号防关联隔离、IDCS 身份域管理 |
| **算力、网络与自动化** | 跨账号实例批量生命周期、ARM 定时抢机与升配队列、按目标 CIDR 定时换 IP + Cloudflare DNS 自动同步、免费 AMD 500Mbps NLB 解锁、9 步一键自动救砖 |
| **终端、流量与机器人** | Go 原生 WebSSH + SFTP 在线文件管理 + noVNC 浏览器救砖；ECharts 分钟级（`1m`–`1d`）流量与 10 TB 免费额度监控；Telegram Bot 双向指令与每日播报 |
| **分级安全与 Passkey** | Argon2id + TOTP MFA + **WebAuthn Passkey**；Tier 0 防自锁死、Tier 1 延迟撤回、Tier 2 二次验密、AES-256-GCM 加密全量备份与不可变审计日志 |
| **REST API v1 × MCP × uTools** | 实时 OpenAPI 3.1 + 弱 ETag + uTools 双轨响应头；无状态 Streamable HTTP `/mcp`（24 工具 / 5 Resources / 3 Prompts）、**OAuth 2.1 PKCE** 零密钥直连与零依赖 `stdio` 多站桥接 |

## 工作原理（15 秒看懂）

```mermaid
flowchart LR
  Client["浏览器 / Claude·Gemini MCP / uTools"] -- "HTTPS / WebSocket / OAuth 2.1" --> Panel["你的 CF-OCI 单二进制 / Docker 容器"]
  Panel -- "AES-256-GCM 本地密文库" --> DB[("SQLite WAL + master.key")]
  Panel -- "OCI HTTP Signature（可选独立出口代理）" --> OCI["Oracle Cloud / Cloudflare API"]
```

- **部署在哪里**：单个 ~20 MB 静态 Go 二进制或 Docker 容器即可运行，前端与 SQLite 引擎全部内置，无需外置数据库或 Node 运行时。
- **流量经过谁**：所有界面访问、OCI API 签名、WebSSH/noVNC 隧道与 MCP 调用均直接走**你自己的实例**，零第三方中转与数据上报。
- **如何接入实例与云端**：通过官方 OCI REST HTTP Signature 与可选一对一代理池连接各区域；WebSSH/noVNC 由后端按需建立 SSH/Console 隧道并自动回收。
- **有哪些安全隔离**：私钥经本地 `master.key` 行绑定 AES-256-GCM 加密；Tier 0/1/2 三级防护阻断自锁与误删；所有 API/OAuth 令牌（含 `full`）均硬拦截 `403`，禁止改密、管理 Passkey/Token 与恢复备份。

## 30 秒极速上手

1. **Docker Compose 启动（推荐，默认仅监听回环防公网裸奔）**：
   ```bash
   docker compose up -d --build
   ```
   服务默认绑定 `127.0.0.1:8080`，请在前方挂接 HTTPS 反向代理（如 Nginx / Caddy / 1Panel OpenResty，访问 [https://oci.example.com](https://oci.example.com)）或通过 `ssh -L 8080:127.0.0.1:8080 user@192.0.2.10` 本地转发后打开浏览器完成首次初始化。
2. **添加 OCI 账号与开启防护**：登录后在 **OCI 账号与权限** 粘贴配置并运行权限体检，随后在 **系统设置 → 账号安全与认证** 绑定 TOTP 与 Passkey。
3. **AI / 桌面直连**：在 Claude Web / Gemini Web 填入 [https://oci.example.com/mcp](https://oci.example.com/mcp) 走 OAuth 2.1 零密钥授权，或在 **API / MCP 与生态** 签发令牌接入 IDE 与 uTools。

<details>
<summary>⚙️ 核心环境变量速查</summary>

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `OCICORE_ADDR` | `127.0.0.1:8080` | 监听地址；容器内为 `0.0.0.0:8080` 并映射宿主机 `127.0.0.1:8080` |
| `OCICORE_DATA_DIR` | `./data` | SQLite 数据库与 `master.key` 目录（**请务必持久化并定期加密备份**） |
| `OCICORE_TRUST_PROXY` | `false` | 仅当位于可信反代后开启，避免伪造 `X-Forwarded-For` 绕过限流 |
| `OCICORE_SESSION_TTL` | `12h` | 会话滑动有效期 |
| `OCICORE_SETUP_TOKEN` | 空 | 公网首次初始化防抢注引导令牌 |
| `OCICORE_MASTER_KEY` | 空 | 可选外部注入主密钥，开启后不在磁盘写入 `master.key` |

</details>

<details>
<summary>🤖 IDE / CLI 快速接入 MCP（Streamable HTTP JSON）</summary>

```json
{
  "mcpServers": {
    "cf-oci": {
      "url": "https://oci.example.com/mcp",
      "headers": {
        "Authorization": "Bearer cfoci_demo_token_placeholder"
      }
    }
  }
}
```

仅支持 `stdio` 或需同时聚合多个 CF-OCI 实例时，使用内置零依赖桥接脚本 [scripts/mcp-stdio-bridge.mjs](scripts/mcp-stdio-bridge.mjs)（`node scripts/mcp-stdio-bridge.mjs`），完整步骤见 [docs/AI-MCP.md](docs/AI-MCP.md)。

</details>

<details>
<summary>🛠️ 本地源码构建（Go 1.26 + Node 22）</summary>

```bash
cd web && npm ci && npm test && npm run build
cd .. && CGO_ENABLED=0 go build -o cf-oci ./cmd/server
./cf-oci
```

</details>

## 子文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [REST API v1 完整手册](API.md) | 全部 `/api/v1/*` 端点、Bearer / `X-API-Key` 双轨认证、弱 ETag、uTools 响应头、403 凭据硬隔离与 OpenAPI 3.1 |
| [AI &amp; MCP 接入指南](docs/AI-MCP.md) | Claude Web / Gemini Web OAuth 2.1 直连、IDE JSON 配置、`mcp-stdio-bridge.mjs` 单/多站桥接与 24 工具 / 5 Resources / 3 Prompts 速查 |
| [容量守候与抢机说明](docs/CAPACITY-HUNTER.md) | 只读容量报告预检、退避策略与风控说明 |
| [前端设计参考](docs/FRONTEND-DESIGN.md) | 界面结构、交互约定与响应式说明 |

---

致谢 [jsongmax/oci-core](https://github.com/jsongmax/oci-core)、[Yohann0617/oci-helper](https://github.com/Yohann0617/oci-helper)、[tanpengsccd/CFSMX](https://github.com/tanpengsccd/CFSMX) 及 Go / Vue / Tailwind / ECharts / xterm.js / SimpleWebAuthn 开源社区 · 基于 [MIT License](LICENSE) 开源。
