<div align="center">

# CFOCI v3

**自托管甲骨文 Oracle Cloud (OCI) 多账号全栈运维控制台 · Cloudflare Workers · Docker · REST · MCP**

<sub>基于 <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a>（MIT）深度重构，交互体系对标 <a href="https://github.com/tanpengsccd/CFSMX">tanpengsccd/CFSMX</a>，融合 <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a> 实用运维场景。</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <a href="https://github.com/tanpengsccd/CFOCI/releases/latest"><img src="https://img.shields.io/badge/Release-v3.0.0-047857?style=flat-square" alt="Latest Release v3.0.0"></a>
  <img src="https://img.shields.io/badge/Workers-D1%20%2B%20Durable%20Objects-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Workers + D1 + Durable Objects">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFOCI"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a></p>

<p><b>简体中文</b> · <a href="README.en.md">English</a> · <a href="#核心亮点">核心亮点</a> · <a href="#15-秒工作原理">工作原理</a> · <a href="#发布通道与更新策略">发布通道</a> · <a href="#30-秒极速上手">极速上手</a> · <a href="docs/DEPLOY.md">部署指南</a> · <a href="docs/ARCHITECTURE.md">架构白皮书</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a> · <a href="API.md">REST API</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CFOCI v3 账号优先工作台（左暗右亮双主题实景）" width="100%">

<sub>账号优先工作台实景（左暗右亮双主题）：多账号配额态势、实例平铺排序、WebSocket Hibernation 实时推送、抢机守候与两级缓存一屏掌控。</sub>

</div>

## 核心亮点

- **账号优先工作台与实例平铺排序**。按账号一眼掌握剩余 ARM/AMD 配额、磁盘与月出站流量，一键切换跨账号实例平铺表、端口检索、列宽持久化与实例视角防火墙全通。
- **两级缓存与免费额度硬保护**。工作台 Cache-First 秒开、默认手动刷新与 OCI 429 退避冷却（超时沿用缓存不误判账号异常）；严格守卫 Cloudflare Workers 免费版 `<= 50` 子请求、`<= 6` 并发外联与 D1 零全表 SCAN。
- **低耗实时推送与定时运维**。Durable Object 优先走 WebSocket Hibernation（空闲零 GB-s 计费）并自动降级 SSE；支持多台并行抢机、同配置一键再抢、按目标 CIDR 换 IP 与 Cloudflare DNS 联动。
- **分级安全护栏与开放接口**。Tier 0 防自锁死、Tier 1 二次确认与全局延迟撤回、Tier 2 管理员二次验密、TOTP/Passkey；内置 REST API v1（OpenAPI 3.1）与 MCP（OAuth 2.1 PKCE + stdio 桥接，24 项工具）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-instances-split.png" alt="跨账号实例聚合管理实景" width="100%">
      <sub><b>跨账号实例平铺与快捷运维</b> · 多维排序、端口筛选、规格/公网 IP、引导卷与实例防火墙弹窗</sub>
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
  Browser["Web / REST / MCP"] --> App["Worker · Hono (Budget Guard)"]
  Cron["Minute Cron"] --> App
  App --> DB[("D1 · L2 Cache & State")]
  App --> Hub["EventHub · WS Hibernation / SSE"]
  App --> OCI["Oracle Cloud API (Rate-Limit Safe)"]
```

- **运行位置**。在 Cloudflare Workers 免费版全栈运行，或使用 Docker + Miniflare 在自有 VPS/NAS 运行同一份源码。
- **缓存与限速**。L1 浏览器内存 + L2 D1 快照双层缓存，单账号并发信号量与 429 冷却退避，瞬态超时温和沿用旧快照。
- **连接方式**。Worker 端直接签名调用 OCI API，无需在实例安装代理；加密凭据按行隔离，建议首次使用前配置独立 `ENCRYPTION_SECRET` 并单独备份。

## 发布通道与更新策略

| 通道 | 适用对象 | Git 分支 | GitHub Release | Docker 镜像标签 | 推荐升级方式 |
| --- | --- | --- | --- | --- | --- |
| **Stable（正式版，推荐）** | 生产自托管与开源同好 | `main` | [Latest 正式版](https://github.com/tanpengsccd/CFOCI/releases/latest) | `ghcr.io/tanpengsccd/cfoci:latest` · `:3.0.0` · `:3.0` | Cloudflare 一键部署 + `Upstream Sync` 自动快进；Docker `compose pull` |
| **Beta（测试版）** | 尝鲜新特性与前置验证 | `beta` | [Beta 滚动预发布 (`beta-latest`)](https://github.com/tanpengsccd/CFOCI/releases/tag/beta-latest) | `ghcr.io/tanpengsccd/cfoci:beta` · `:sha-xxxxxx` | 手动跟踪 `beta` 分支或拉取 `:beta` 镜像（绝不污染 `:latest`） |

> **Cloudflare Workers 自建提示**：若只跟踪单个生产分支（`main` 或 `beta`），请在 Cloudflare Dashboard 进入 **Settings → Build** 并**关闭 `Non-production branch builds`**，防止非生产分支预览 `wrangler versions upload` 撞 Durable Objects `[[migrations]]` 报假错。

## 30 秒极速上手

**Cloudflare Workers**

1. 点击顶部 **Deploy to Cloudflare** 按钮，核对构建命令 `npm run build` 和部署命令 `npx wrangler deploy`。
2. 公开访问前在 Runtime Secrets 配置 `SETUP_TOKEN` 与 `ENCRYPTION_SECRET`，完成首次管理员注册。
3. 下游仓库可通过 Actions 的 `Upstream Sync`（每日 UTC 00:00 自动或随时手动触发）安全快进追新 `main`。

**Docker / Compose**

[GHCR 镜像工作流](.github/workflows/docker.yml)在 5 路 CI 全绿后自动发布 `linux/amd64` 与 `linux/arm64` 多架构镜像。生产推荐使用 `:latest` 或 `:3.0` 锁定次版本线，尝鲜使用 `:beta`。

```bash
docker compose pull cfoci && docker compose up -d cfoci
```

本地源码构建与详细反代/备份说明见 [部署与运维指南](docs/DEPLOY.md)。打开 [本地控制台](http://localhost:8080) 即可初始化。

<details>
<summary>本地构建与验证（Node.js 22）</summary>

```bash
npm ci && npm --prefix web ci
npm run typecheck:worker
npm run test:worker
npm --prefix web test
npm run build:frontend
node docker/build-worker.mjs
npx wrangler deploy --dry-run
node --test scripts/mcp-stdio-bridge.test.mjs scripts/release-meta.test.mjs
python3 scripts/sanitize.py
```

</details>

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [部署与运维](docs/DEPLOY.md) | Workers、Docker 双通道标签、关非生产构建排坑、自动追新、发版与备份 |
| [架构与安全](docs/ARCHITECTURE.md) | 请求路径、WS Hibernation、D1 缓存、调度与分级安全边界 |
| [AI 与 MCP](docs/AI-MCP.md) | OAuth 2.1、IDE 接入、stdio 桥接与 24 工具清单 |
| [REST API](API.md) | 认证、作用域、ETag 缓存与端点契约 |
| [工程规范](AGENTS.md) | 构建、双通道发布纪律、验收与脱敏红线 |

[MIT 许可证](LICENSE)
