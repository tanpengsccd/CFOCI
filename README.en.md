<div align="center">

# CFOCI v3

**Self-hosted Oracle Cloud (OCI) Multi-Account Operations Console · Cloudflare Workers · Docker · REST · MCP**

<sub>Deeply refactored from <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a> (MIT), UX aligned with <a href="https://github.com/tanpengsccd/CFSMX">tanpengsccd/CFSMX</a>, incorporating practical operational workflows from <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a>.</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <a href="https://github.com/tanpengsccd/CFOCI/releases/latest"><img src="https://img.shields.io/badge/Release-v3.0.0-047857?style=flat-square" alt="Latest Release v3.0.0"></a>
  <img src="https://img.shields.io/badge/Workers-D1%20%2B%20Durable%20Objects-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Workers + D1 + Durable Objects">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="https://deploy.workers.cloudflare.com/?url=https://github.com/tanpengsccd/CFOCI"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a></p>

<p><a href="README.md">简体中文</a> · <b>English</b> · <a href="#key-highlights">Highlights</a> · <a href="#how-it-works-in-15-seconds">How It Works</a> · <a href="#release-channels--update-policy">Release Channels</a> · <a href="#30-second-quick-start">Quick Start</a> · <a href="docs/DEPLOY.md">Deploy</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CFOCI v3 Account-First Workbench (Dark / Light Split)" width="100%">

<sub>Account-first workbench (Dark / Light split): cross-account quota headroom, flat sortable instance fleet, WebSocket Hibernation live stream, capacity hunter, and two-tier cache at a glance.</sub>

</div>

## Key highlights

- **Account-first workbench & sortable fleet**. Track remaining ARM/AMD quotas, boot volumes, and monthly egress per account, or switch to a flat cross-account table with port search, resizable columns, and instance-centric firewall controls.
- **Two-tier cache & Workers Free guards**. Cache-first instant loads, manual refresh by default, per-account OCI concurrency semaphores, and 429 cooldown backoff (transient timeouts keep cached data without false error alerts); strict `<= 50` subrequest budget, `<= 6` outbound connections, and zero D1 full-table scans.
- **Hibernated live updates & scheduled ops**. Durable Objects use WebSocket Hibernation (zero idle GB-s) with automatic SSE fallback; parallel multi-instance hunting, one-click clone-and-hunt, CIDR-targeted IP rotation, and Cloudflare DNS sync.
- **Tiered guardrails & open integrations**. Tier 0 self-lockout protection, Tier 1 confirmation + delayed undo, Tier 2 admin re-verification, TOTP/Passkey; REST API v1 (OpenAPI 3.1) and MCP (OAuth 2.1 PKCE + stdio bridge, 24 tools).

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-instances-split.png" alt="Cross-Account Instance Management" width="100%">
      <sub><b>Cross-Account Instance Fleet</b> · Multi-column sorting, port filter, shapes, IPv4/IPv6, boot volumes &amp; firewall modal</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/feature-apimcp-split.png" alt="API / MCP and OAuth 2.1 Console" width="100%">
      <sub><b>API / MCP &amp; OAuth 2.1 Console</b> · 24 tools, scoped tokens, zero-secret AI clients &amp; HTTP 403 credential isolation</sub>
    </td>
  </tr>
</table>

## How it works in 15 seconds

```mermaid
flowchart LR
  Browser["Web / REST / MCP"] --> App["Worker · Hono (Budget Guard)"]
  Cron["Minute Cron"] --> App
  App --> DB[("D1 · L2 Cache & State")]
  App --> Hub["EventHub · WS Hibernation / SSE"]
  App --> OCI["Oracle Cloud API (Rate-Limit Safe)"]
```

- **Runtime**. Deploy directly on Cloudflare Workers Free tier or self-host the exact same codebase via Docker + Miniflare.
- **Caching & rate limits**. L1 browser memory + L2 D1 snapshots with per-account semaphores and 429 cooldown backoff keep OCI APIs calm and responsive.
- **Connectivity & secrets**. The Worker signs OCI API requests directly with no instance agent; credentials use per-row AES-256-GCM encryption—set an explicit `ENCRYPTION_SECRET` before first use and back it up separately.

## Release channels & update policy

| Channel | Audience | Git Branch | GitHub Release | Docker Image Tags | Recommended Update Path |
| --- | --- | --- | --- | --- | --- |
| **Stable (Recommended)** | Production & community users | `main` | [Latest Release](https://github.com/tanpengsccd/CFOCI/releases/latest) | `ghcr.io/tanpengsccd/cfoci:latest` · `:3.0.0` · `:3.0` | Cloudflare Deploy button + `Upstream Sync` fast-forward; Docker `compose pull` |
| **Beta (Pre-release)** | Early adopters & staging | `beta` | [Rolling Beta (`beta-latest`)](https://github.com/tanpengsccd/CFOCI/releases/tag/beta-latest) | `ghcr.io/tanpengsccd/cfoci:beta` · `:sha-xxxxxx` | Track `beta` branch or pull `:beta` image (never mutates `:latest`) |

> **Cloudflare Workers note**: When tracking a single branch (`main` or `beta`), open Cloudflare Dashboard **Settings → Build** and **disable `Non-production branch builds`** so preview `wrangler versions upload` runs do not falsely fail on Durable Objects `[[migrations]]`.

## 30-second quick start

**Cloudflare Workers**

1. Click **Deploy to Cloudflare** above and confirm build command `npm run build` and deploy command `npx wrangler deploy`.
2. Set runtime secrets `SETUP_TOKEN` and `ENCRYPTION_SECRET` before public exposure, then register the first admin.
3. Downstream repos stay current via GitHub Actions `Upstream Sync` (runs daily at 00:00 UTC or manually anytime, fast-forward only).

**Docker / Compose**

The [GHCR image workflow](.github/workflows/docker.yml) publishes `linux/amd64` and `linux/arm64` images only after all 5 CI gates pass. Use `:latest` or `:3.0` for production, or `:beta` for preview builds.

```bash
docker compose pull cfoci && docker compose up -d cfoci
```

See the [deployment guide](docs/DEPLOY.md) for local builds, reverse proxy headers, and backup/restore. Open the [local console](http://localhost:8080) to initialize.

<details>
<summary>Build and verify locally with Node.js 22</summary>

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

## Documentation

| Guide | Contents |
| --- | --- |
| [Deployment](docs/DEPLOY.md) | Workers, Docker channel tags, disabling non-prod builds, upstream sync & release flow |
| [Architecture](docs/ARCHITECTURE.md) | Routing, WS Hibernation, D1 cache, scheduler & security tiers |
| [AI and MCP](docs/AI-MCP.md) | OAuth 2.1, IDE clients, stdio bridge & 24-tool catalog |
| [REST API](API.md) | Auth, scopes, ETag caching & endpoint contracts |
| [Contributing](AGENTS.md) | Build, dual-channel release rules, QA & privacy gates |

[MIT License](LICENSE)
