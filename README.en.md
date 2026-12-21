<div align="center">

# CF-OCI v2

**Self-hosted Oracle Cloud (OCI) Multi-Account Operations Console · Cloudflare Workers · Docker · REST · MCP**

<sub>Deeply refactored from <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a> (MIT), UX aligned with <a href="https://github.com/tanpengsccd/CF-Server-Monitor">tanpengsccd/CF-Server-Monitor</a>, incorporating practical operational workflows from <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a>.</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <img src="https://img.shields.io/badge/Workers-D1%20%2B%20Durable%20Objects-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Workers + D1 + Durable Objects">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/cf-oci"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a></p>

<p><a href="README.md">简体中文</a> · <b>English</b> · <a href="#key-highlights">Highlights</a> · <a href="#how-it-works-in-15-seconds">How It Works</a> · <a href="#30-second-quick-start">Quick Start</a> · <a href="docs/DEPLOY.md">Deploy</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CF-OCI Overview Dashboard (Dark / Light Split)" width="100%">

<sub>Overview dashboard (Dark / Light dual-theme split): cross-account status, regional matrix, real-time SSE, capacity hunter, and Always Free quotas at a glance.</sub>

</div>

## Key highlights

- **Fleet view**. Filter instances by region and check permissions, traffic, quotas and billing across accounts.
- **Scheduled operations**. Monitor capacity, queue launches and rotate IPs by CIDR with Cloudflare DNS updates.
- **Access controls**. Protect sign-in with TOTP or passkeys and issue separate read or full tokens for scripts and AI clients.
- **Integrations**. Use REST API v1 with OpenAPI 3.1, or connect an MCP client via OAuth 2.1 PKCE or the local stdio bridge.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-instances-split.png" alt="Cross-Account Instance Management" width="100%">
      <sub><b>Cross-Account Instance Fleet</b> · Filters, shapes, IPv4/IPv6, boot volumes, and quick power controls</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-apimcp-split.png" alt="API / MCP and OAuth 2.1 Console" width="100%">
      <sub><b>API / MCP &amp; OAuth 2.1 Console</b> · 24 tools, scoped tokens, zero-secret AI clients, and HTTP 403 credential isolation</sub>
    </td>
  </tr>
</table>

## How it works in 15 seconds

```mermaid
flowchart LR
  Browser["Web / REST / MCP"] --> App["Worker · Hono"]
  Cron --> App
  App --> DB[("D1")]
  App --> Hub["EventHub · SSE"]
  App --> OCI["Oracle Cloud API"]
```

- **Runtime**. Run the Worker on Cloudflare or run the same code on your server with Docker and Miniflare.
- **Storage**. Cloud deployments use D1 in your account. Containers persist database and event state on a mounted volume.
- **Connectivity**. The Worker signs OCI requests directly. No instance agent is required. Legacy WebSSH, SFTP and noVNC tunnels are unavailable.
- **Secrets**. Credentials use per-row encryption. Set a separate encryption secret before first use and back it up separately.

## 30-second quick start

**Cloudflare**

1. Use the deploy button above. Check the build command `npm run build` and deploy command `npx wrangler deploy`.
2. Set `SETUP_TOKEN` and `ENCRYPTION_SECRET` before public access. Register the first administrator.
3. Add an OCI account, check permissions and sync instances.

**Docker**

From the v2 source directory, follow the [deployment guide](docs/DEPLOY.md) to set secrets or restrict access before starting.

```bash
docker build -t cf-oci:local .
docker run -d --name cf-oci -p 127.0.0.1:8080:8080 -v cf-oci-data:/data cf-oci:local
```

Open the [local console](http://localhost:8080) to initialize it. [Compose](docker-compose.yml) is also available for published v2 images.

<details>
<summary>Build and verify locally with Node.js 22</summary>

```bash
npm ci
npm run build
npm run typecheck:worker
npm run test:worker
npm --prefix web test
npx wrangler deploy --dry-run
```

</details>

## Documentation

| Guide | Contents |
| --- | --- |
| [Deployment](docs/DEPLOY.md) | Workers, Docker, updates, backups and troubleshooting |
| [Architecture](docs/ARCHITECTURE.md) | Request routing, storage, scheduling and access controls |
| [AI and MCP](docs/AI-MCP.md) | OAuth, IDE clients, stdio and tool catalog |
| [REST API](API.md) | Authentication, scopes, caching and endpoints |
| [Contributing](AGENTS.md) | Build, testing and privacy checks |

[MIT License](LICENSE)
