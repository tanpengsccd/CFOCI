<div align="center">

# CFOCI v2

**自托管甲骨文 Oracle Cloud (OCI) 多账号全栈运维控制台 · Cloudflare Workers · Docker · REST · MCP**

<sub>基于 <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a>（MIT）深度重构，交互体系对标 <a href="https://github.com/tanpengsccd/CFSMX">tanpengsccd/CFSMX</a>，融合 <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a> 实用运维场景。</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <img src="https://img.shields.io/badge/Workers-D1%20%2B%20Durable%20Objects-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Workers + D1 + Durable Objects">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFOCI"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a></p>

<p><b>简体中文</b> · <a href="README.en.md">English</a> · <a href="#核心亮点">核心亮点</a> · <a href="#15-秒工作原理">工作原理</a> · <a href="#30-秒极速上手">极速上手</a> · <a href="docs/DEPLOY.md">部署指南</a> · <a href="docs/ARCHITECTURE.md">架构白皮书</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a> · <a href="API.md">REST API</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CFOCI 总览仪表盘（左暗右亮双主题实景）" width="100%">

<sub>总览仪表盘实景（左暗右亮双主题）：跨账号态势、区域分布矩阵、实时 SSE、抢机守候与配额用量一屏掌控。</sub>

</div>

## 核心亮点

- **跨账号巡检**。按区域查看实例、规格与公网 IP，核对权限、流量、配额和账单。
- **定时运维**。跟踪容量、管理抢机队列，按目标 CIDR 换 IP 并联动 Cloudflare DNS。
- **权限隔离**。用 TOTP 或 Passkey 保护登录。为脚本和 AI 单独签发只读或运维令牌。
- **开放接口**。REST API v1 提供 OpenAPI 3.1 描述。MCP 支持 OAuth 2.1 PKCE 和本地 stdio 桥接。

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
  Browser["Web / REST / MCP"] --> App["Worker · Hono"]
  Cron --> App
  App --> DB[("D1")]
  App --> Hub["EventHub · SSE"]
  App --> OCI["Oracle Cloud API"]
```

- **运行位置**。在 Cloudflare 运行 Worker，或在自己的服务器用 Docker 和 Miniflare 运行同一份代码。
- **数据位置**。云端写入你账号下的 D1。容器把数据库和事件状态写入挂载的数据目录。
- **连接方式**。后端签名请求 OCI API，无需在实例安装代理。旧版 WebSSH、SFTP 和 noVNC 隧道未迁移。
- **密钥管理**。凭据按行加密。生产环境请在首次使用前设置独立主密钥并单独备份。

## 30 秒极速上手

**Cloudflare**

1. 点击顶部部署按钮，核对构建命令 `npm run build` 和部署命令 `npx wrangler deploy`。
2. 公开访问前设置 `SETUP_TOKEN` 与 `ENCRYPTION_SECRET`，完成首次管理员注册。
3. 添加 OCI 账号，先做权限检查，再同步实例。

**Docker**

在 v2 源码根目录执行以下命令。首次启动前请按[部署指南](docs/DEPLOY.md)设置密钥或限制访问。

[GHCR 镜像构建流程](.github/workflows/docker.yml)发布多个标签。默认使用 `ghcr.io/tanpengsccd/cfoci:latest`。测试用 `:beta`，生产可用 `:2.0` 锁定次版本线，固定补丁版本请指定完整版本号。

```bash
docker build -t cfoci:local .
docker run -d --name cfoci -p 127.0.0.1:8080:8080 -v cfoci-data:/data cfoci:local
```

打开[本地控制台](http://localhost:8080)初始化。使用已发布的 v2 镜像时也可用 [Compose](docker-compose.yml)。

<details>
<summary>本地构建与验证（Node.js 22）</summary>

```bash
npm ci
npm run build
npm run typecheck:worker
npm run test:worker
npm --prefix web test
npx wrangler deploy --dry-run
```

</details>

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [部署与运维](docs/DEPLOY.md) | Workers、Docker、自动更新、备份与排障 |
| [架构与安全](docs/ARCHITECTURE.md) | 请求路径、存储、调度与权限边界 |
| [AI 与 MCP](docs/AI-MCP.md) | OAuth、IDE、stdio 和工具清单 |
| [REST API](API.md) | 认证、作用域、缓存与端点 |
| [工程规范](AGENTS.md) | 构建、验收与脱敏 |

[MIT 许可证](LICENSE)
