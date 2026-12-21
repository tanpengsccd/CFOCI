<div align="center">

# CF-OCI

**Self-hosted Oracle Cloud (OCI) Multi-Account Operations Console · Web × WebSSH / noVNC × AI MCP × OAuth 2.1**

<sub>Deeply refactored from <a href="https://github.com/jsongmax/oci-core">jsongmax/oci-core</a> (MIT), UX aligned with <a href="https://github.com/tanpengsccd/CF-Server-Monitor">tanpengsccd/CF-Server-Monitor</a>, incorporating practical operational workflows from <a href="https://github.com/Yohann0617/oci-helper">Yohann0617/oci-helper</a>.</sub>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License MIT"></a>
  <img src="https://img.shields.io/badge/Go-1.26%20Single%20Binary-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.26">
  <img src="https://img.shields.io/badge/UI-Vue%203%20%2B%20Tailwind%20v4-059669?style=flat-square&logo=vuedotjs&logoColor=white" alt="Vue 3 + Tailwind v4">
  <a href="docs/DEPLOY.md"><img src="https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-0284C7?style=flat-square&logo=docker&logoColor=white" alt="GHCR Multi-Arch"></a>
  <a href="docs/AI-MCP.md"><img src="https://img.shields.io/badge/MCP%20%2B%20OAuth%202.1-24%20Tools-7C3AED?style=flat-square" alt="MCP + OAuth 2.1"></a>
</p>

<p><a href="README.md">简体中文</a> · <b>English</b> · <a href="#key-highlights">Highlights</a> · <a href="#how-it-works-in-15-seconds">How It Works</a> · <a href="#30-second-quick-start">Quick Start</a> · <a href="docs/DEPLOY.md">Deploy</a> · <a href="docs/AI-MCP.md">AI &amp; MCP</a></p>

<img src="docs/screenshots/hero-overview-split.png" alt="CF-OCI Overview Dashboard (Dark / Light Split)" width="100%">

<sub>Overview dashboard (Dark / Light dual-theme split): cross-account status, regional matrix, real-time SSE, capacity hunter, and Always Free quotas at a glance.</sub>

</div>

## Key Highlights

- **Multi-Account Isolation & Permission Audit**: Paste OCI `config` to auto-parse, run 23-point tri-state IAM permission audits (policy evaluation + live read-only probes + copy-ready remediation), bind strict 1:1 egress proxies, and manage IDCS identity domains.
- **Full-Lifecycle Compute & Network Automation**: Cross-account instance orchestration, scheduled ARM capacity hunting, CIDR-targeted public IP rotation synced to Cloudflare DNS, free AMD 500Mbps NLB unlock, and 9-step automated boot-volume rescue.
- **Native Terminal, Traffic & Bot Control**: Built-in pure-Go WebSSH + SFTP file manager + noVNC rescue console, minute-level (`1m`–`1d`) traffic & 10 TB monthly egress tracking, and bidirectional Telegram Bot commands with daily reports.
- **Tiered Security & Open AI Ecosystem**: Argon2id + TOTP + WebAuthn Passkey, Tier 0/1/2 guardrails, and encrypted backups; ships REST API v1 (OpenAPI 3.1 / uTools compatible) plus Streamable HTTP `/mcp` (24 tools + OAuth 2.1 PKCE zero-secret direct connect).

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

## How It Works in 15 Seconds

```mermaid
flowchart LR
  User["Browser / Claude·Gemini / uTools"] -- "HTTPS · WSS · OAuth 2.1" --> App["CF-OCI Single Binary / Docker Container"]
  App -- "Row-Bound AES-256-GCM" --> DB[("Pure-Go SQLite WAL + master.key")]
  App -- "OCI HTTP Signature (Optional 1:1 Proxy)" --> Cloud["Oracle Cloud / Cloudflare API"]
```

- **Where it runs**: A single ~27 MB static Go binary or official Docker container with the Vue 3 UI and pure-Go SQLite embedded—zero external database or Node.js runtime required.
- **Where traffic goes**: All browser sessions, OCI API signatures, WebSSH/noVNC tunnels, and MCP tool calls talk directly to your own host with zero third-party relay or telemetry.
- **How OCI & Cloudflare connect**: Signs official OCI REST requests directly (or through dedicated 1:1 egress proxies) and validates Cloudflare tokens via side-effect-free multi-dimensional read-only probes.
- **How credentials stay protected**: Private keys are encrypted on disk with a local `master.key`; Tier 0/1/2 guardrails prevent self-lockout and accidental deletion; all API/OAuth tokens receive a hard `HTTP 403` on credential and restore routes.

> See [Architecture & Security Whitepaper](docs/ARCHITECTURE.md) for module breakdown, security tiers, and frontend engineering invariants.

## 30-Second Quick Start

```bash
# 1. Download official Compose file and prepare non-root data directory (uid 10001)
curl -fsSLO https://raw.githubusercontent.com/tanpengsccd/cf-oci/main/docker-compose.yml
mkdir -p ./data && chown -R 10001:10001 ./data

# 2. Pull the multi-arch GHCR image (amd64 / arm64) and start in background
docker compose up -d
```

3. Open [http://localhost:8080](http://localhost:8080) to finish initial admin setup (for production, place behind an HTTPS reverse proxy and set `OCICORE_TRUST_PROXY=true` to unlock Passkey and OAuth 2.1; see [Deployment Guide](docs/DEPLOY.md)).

<details>
<summary>⚙️ Common Environment Variables, Auto-Update & Local Build / Shortcuts</summary>

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CF_OCI_PORT` | `8080` | Host port mapping in Compose |
| `OCICORE_TRUST_PROXY` | `false` | Set `true` behind Nginx / Caddy / 1Panel HTTPS reverse proxy |
| `OCICORE_MASTER_KEY` | empty | Optional 64-hex external master key (avoids writing `master.key` to `/data`) |
| `OCICORE_SETUP_TOKEN` | empty | Bootstrap token preventing public first-run takeover |
| `TZ` | `Asia/Shanghai` | Timezone for logs, schedules, and daily Telegram reports |

- **Optional auto-update** (updates only labeled `cf-oci` containers, leaving other host services untouched): `docker compose --profile auto-update up -d`
- **Build from source** (Go 1.26 + Node 22): `cd web && npm ci && npm run build && cd .. && CGO_ENABLED=0 go build -o cf-oci ./cmd/server && ./cf-oci`
- **Shortcuts**: `⌘K` / `Ctrl+K` opens the global command palette; `Esc` dismisses drawers and modals layer by layer.

</details>

## Documentation

| Document | Overview |
| :--- | :--- |
| [Deployment & Operations Guide](docs/DEPLOY.md) | Docker Compose / 1Panel, optional Watchtower auto-update, `systemd` binary setup, Nginx/Caddy templates, full env vars, and encrypted backup/restore |
| [Architecture & Security Whitepaper](docs/ARCHITECTURE.md) | Single-binary layering, Go service modules, Tier 0/1/2 guardrails, HTTP 403 isolation, UX standards, and upstream comparison |
| [AI &amp; MCP Integration Guide](docs/AI-MCP.md) | Claude Web / Gemini Web OAuth 2.1 direct connect, IDE Streamable HTTP JSON, `stdio` multi-site bridge, and 24-tool catalog |
| [REST API v1 Reference](API.md) | All `/api/v1/*` endpoints, Bearer / `X-API-Key` auth, weak ETag, uTools headers, and live OpenAPI 3.1 (index at [docs/API.md](docs/API.md)) |
| [Engineering Guidelines](AGENTS.md) | Build & test commands, engineering invariants, skill routing, and pre-commit sanitization gate |

---

Credits to [jsongmax/oci-core](https://github.com/jsongmax/oci-core), [Yohann0617/oci-helper](https://github.com/Yohann0617/oci-helper), [tanpengsccd/CF-Server-Monitor](https://github.com/tanpengsccd/CF-Server-Monitor), and the Go / Vue / Tailwind / ECharts / xterm.js / SimpleWebAuthn communities · Released under the [MIT License](LICENSE).
