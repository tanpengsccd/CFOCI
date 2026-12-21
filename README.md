<div align="center">

# CF-OCI

**自托管甲骨文 Oracle Cloud (OCI) 多账号全栈运维控制台 · Web × WebSSH / noVNC × AI MCP × OAuth 2.1**

<sub>基于 <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a>（MIT）深度重构，交互体系对标 <a href="https://github.com/tanpengsccd/CF-Server-Monitor">tanpengsccd/CF-Server-Monitor</a>，融合 <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a> 实用运维场景。</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <img src="https://img.shields.io/badge/Go-1.26%20Single%20Binary-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="#核心亮点">核心亮点</a> · <a href="#15-秒工作原理">工作原理</a> · <a href="#30-秒极速上手">极速上手</a> · <a href="docs/DEPLOY.md">部署指南</a> · <a href="docs/ARCHITECTURE.md">架构白皮书</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a> · <a href="API.md">REST API</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CF-OCI 总览仪表盘（左暗右亮双主题实景）" width="100%">

<sub>总览仪表盘实景（左暗右亮双主题）：跨账号态势、区域分布矩阵、实时 SSE、抢机守候与配额用量一屏掌控。</sub>

</div>

## 核心亮点

- **多账号零关联与权限闭环**：粘贴 OCI `config` 自动解析、23 项三态权限体检（策略解析 + 只读探测 + 一键补权）、单代理单账号隔离与 IDCS 身份域治理。
- **全周期算力与网络自动化**：跨账号实例生命周期、ARM 定时抢机与容量守候、按目标 CIDR 自动换 IP 联动 Cloudflare DNS、免费 AMD 500Mbps NLB 解锁与 9 步安全自动救砖。
- **原生终端、监控与机器人**：Go 原生 WebSSH + SFTP 文件管理 + noVNC 浏览器救砖、分钟级（`1m`–`1d`）流量与 10 TB 免费额度分析、Telegram Bot 双向指令与每日播报。
- **分级安全与开放 AI 生态**：Argon2id + TOTP + WebAuthn Passkey、Tier 0/1/2 安全护栏与加密备份；内置 REST API v1（OpenAPI 3.1 / uTools 兼容）与 Streamable HTTP `/mcp`（24 工具 + OAuth 2.1 PKCE 零密钥直连）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-instances-split.png" alt="跨账号实例聚合管理实景" width="100%">
      <sub><b>跨账号实例聚合管理</b> · 状态筛选、规格与公网 IPv4/IPv6、引导卷与快捷电源操作</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-apimcp-split.png" alt="API / MCP 与 OAuth 2.1 控制台实景" width="100%">
      <sub><b>API / MCP 与 OAuth 2.1 控制台</b> · 24 工具、静态令牌、零密钥客户端与 403 凭据硬隔离</sub>
    </td>
  </tr>
</table>

## 15 秒工作原理

```mermaid
flowchart LR
  User["浏览器 / Claude·Gemini / uTools"] -- "HTTPS · WSS · OAuth 2.1" --> App["CF-OCI 单二进制 / Docker 容器"]
  App -- "AES-256-GCM 行绑定加密" --> DB[("纯 Go SQLite WAL + master.key")]
  App -- "OCI HTTP Signature（可选独立代理）" --> Cloud["Oracle Cloud / Cloudflare API"]
```

- **部署在哪里**：单个静态 Go 二进制或官方 Docker 容器即可运行，前端与纯 Go SQLite 全部内置，零外置数据库与运行时依赖。
- **访问经不经过第三方**：所有 Web 控制、API 签名、WebSSH/noVNC 隧道与 MCP 请求均直连你的实例，零第三方中转与隐私上报。
- **如何对接 OCI 与 Cloudflare**：后端按标准 OCI HTTP Signature 直连（或走一对一独立代理）各区域，并对 Cloudflare 主凭据提供无副作用多维只读体检。
- **如何保障凭据与高危操作安全**：私钥由本地 `master.key` 加密落盘；Tier 0/1/2 防自锁、延迟撤回与二次验密层层兜底；全部 API/OAuth 令牌均硬拦截 `403` 禁止触碰凭据与恢复。

> 深入阅读模块架构、安全分级与前端工程约定，请参阅 [完整架构与安全白皮书](docs/ARCHITECTURE.md)。

## 30 秒极速上手

```bash
# 1. 下载官方 Compose 编排文件并创建数据目录（容器以非 root uid 10001 运行）
curl -fsSLO https://raw.githubusercontent.com/tanpengsccd/cf-oci/main/docker-compose.yml
mkdir -p ./data && chown -R 10001:10001 ./data

# 2. 拉取 GHCR 多架构镜像（amd64 / arm64）并后台启动
docker compose up -d
```

3. 浏览器打开 [http://localhost:8080](http://localhost:8080) 完成管理员首次初始化（生产建议挂接 HTTPS 反向代理并开启 `OCICORE_TRUST_PROXY=true` 以启用 Passkey 与 OAuth 2.1，详见 [部署指南](docs/DEPLOY.md)）。

<details>
<summary>⚙️ 常用环境变量、自动追新与本地编译 / 快捷键速查</summary>

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CF_OCI_PORT` | `8080` | 宿主机映射端口（Compose） |
| `OCICORE_TRUST_PROXY` | `false` | 位于 Nginx / Caddy / 1Panel 反代后设为 `true` |
| `OCICORE_MASTER_KEY` | 空 | 64 位十六进制外置主密钥（启用后不写盘 `master.key`） |
| `OCICORE_SETUP_TOKEN` | 空 | 公网首次初始化防抢注引导令牌 |
| `TZ` | `Asia/Shanghai` | 日志时间、每日播报与定时调度时区 |

- **可选自动追新**（仅更新显式打标的 `cf-oci` 容器，不波及宿主机其他服务）：`docker compose --profile auto-update up -d`
- **本地源码编译**（Go 1.26 + Node 22）：`cd web && npm ci && npm run build && cd .. && CGO_ENABLED=0 go build -o cf-oci ./cmd/server && ./cf-oci`
- **高频快捷键**：`⌘K` / `Ctrl+K` 唤起全局命令面板与设置定位；`Esc` 逐层关闭弹窗/右侧抽屉。

</details>

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [部署与运维手册](docs/DEPLOY.md) | Docker Compose / 1Panel、可选 Watchtower 自动追新、单二进制 `systemd`、Nginx/Caddy 反代、完整环境变量、加密备份与排障 |
| [架构与安全白皮书](docs/ARCHITECTURE.md) | 单二进制分层架构、核心服务模块、Tier 0/1/2 安全模型、403 凭据硬隔离、UX 工程规范与上游演进对比 |
| [AI &amp; MCP 接入指南](docs/AI-MCP.md) | Claude Web / Gemini Web OAuth 2.1 零密钥直连、IDE Streamable HTTP、`stdio` 多站桥接与 24 工具速查 |
| [REST API v1 手册](API.md) | 全部 `/api/v1/*` 端点、双轨认证、弱 ETag、uTools 响应头与实时 OpenAPI 3.1（索引页见 [docs/API.md](docs/API.md)） |
| [工程协作规范](AGENTS.md) | 构建验证命令、工程不变量、Skill 路由与提交前脱敏红线 |

---

致谢 [jsongmax/oci-core](https://github.com/jsongmax/oci-core)、[Yohann0617/oci-helper](https://github.com/Yohann0617/oci-helper)、[tanpengsccd/CF-Server-Monitor](https://github.com/tanpengsccd/CF-Server-Monitor) 及 Go / Vue / Tailwind / ECharts / xterm.js / SimpleWebAuthn 开源社区 · 基于 [MIT License](LICENSE) 开源。
