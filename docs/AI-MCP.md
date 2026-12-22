[← 返回首页 README](../README.md)

# AI & MCP 接入指南

CFOCI 内置无状态 **Streamable HTTP MCP（`/mcp`，24 个工具 + 5 个 Resources + 3 个 Prompts）**、完整 **OAuth 2.1（PKCE `S256`）** 授权服务、零依赖多站 `stdio` 桥接脚本以及 **uTools** 桌面插件兼容协议，支持网页端 AI、桌面 IDE 与终端 CLI 安全直连。

> 本文档所有示例均已脱敏，统一使用 [https://oci.example.com](https://oci.example.com)、[https://oci-lab.example.com](https://oci-lab.example.com) 与 `demo_token_placeholder`。

---

## 1. 远程客户端通过 OAuth 2.1 直连

Cloudflare 与 Docker 使用相同的 [MCP 路由](../worker/src/mcp/routes.ts)和[工具目录](../worker/src/mcp/catalog.ts)。选择支持动态注册和 PKCE 的远程客户端，代理需转发发现、授权及 MCP 路径。先用只读范围验证连接。

### 接入步骤

1. 在自定义 Remote MCP 连接器中直接填入你的 CFOCI `/mcp` 地址（例如 [https://oci.example.com/mcp](https://oci.example.com/mcp)）。
2. 客户端自动通过以下标准发现与注册端点完成握手（遵循 RFC 9728 / RFC 8414 / RFC 7591 / RFC 7009 + PKCE `S256`）：
   - `GET /.well-known/oauth-protected-resource`（含 `/mcp` 变体）
   - `GET /.well-known/oauth-authorization-server`（含 `/mcp` 与 `openid-configuration` 变体）
   - `POST /oauth/register`（无状态动态客户端注册）
3. 浏览器跳转至 `/oauth/authorize` 授权页：使用管理员密码（及已启用的 TOTP）确认授权，并按最小权限选择：
   - **`mcp:read`**：仅允许只读巡检 12 个查询工具与 5 个 Resources；
   - **`mcp:full`**：开放全部 24 个工具（含实例启停、换 IP、500M 解锁、抢机/换 IP 任务与 Cloudflare DNS 同步）。
4. 授权成功后即可直接对话管理 OCI 资源，**全程无需复制静态 Token**；支持 Refresh Token 自动续期，可随时在后台 **API / MCP 与生态 → OAuth 2.1 授权客户端** 一键吊销（`/oauth/revoke`）。

### 自然语言运维示例

- *「盘点所有 OCI 账号的在线实例、本月出站流量以及距离 10 TB 免费额度还剩多少」*
- *「检查日本区实例的权限体检报告和当前 ARM 配额，看看还能开几核几 GB」*
- *「为东京节点创建一条按目标 CIDR 定时换 IP 任务，并在换 IP 后同步更新 Cloudflare DNS」*
- *「帮我执行一次 `oci-network-exposure-audit`，找出全放行 `0.0.0.0/0` 的高危安全组规则」*

---

## 2. IDE / CLI 客户端接入（Streamable HTTP Bearer Token）

适用于 **Claude Desktop**、**Claude Code**、**Cursor**、**Gemini CLI** 等原生支持 Streamable HTTP 的桌面与命令行客户端：

1. 在管理台 **API / MCP 与生态** 点击「签发新令牌」，选择 `read` 或 `full` 作用域（可选限定 OCI 账号范围）并完成 Tier 2 管理员密码核验，复制单次展示的明文令牌。
2. 将以下配置写入客户端 MCP 配置文件：

```json
{
  "mcpServers": {
    "cfoci": {
      "url": "https://oci.example.com/mcp",
      "headers": {
        "Authorization": "Bearer demo_token_placeholder"
      }
    }
  }
}
```

> 鉴权同时支持 `Authorization: Bearer <token>` 与 `X-API-Key: <token>`。

---

## 3. Stdio 单站 / 多站聚合桥接

仓库内置零额外依赖的 Node.js（≥ 20）桥接脚本 [scripts/mcp-stdio-bridge.mjs](../scripts/mcp-stdio-bridge.mjs)，适用于：
- 仅支持本地 `stdio` 传输协议的 MCP 客户端；
- 同时管理多个独立部署的 CFOCI 实例：自动为所有工具注入可选 `site` 参数，并额外提供 `cfoci_list_sites` 站点列表工具。

### 内置省流与缓存机制

- 本地直接应答 `initialize`、`ping` 与 `notifications/*`，零远端请求开销；
- 默认内存缓存 `tools/list`、`resources/list`、`resources/templates/list`、`prompts/list` 元数据 **10 分钟**（可通过 `--cache-ttl-ms` 调整）。

### 3.1 单站点配置

```json
{
  "mcpServers": {
    "cfoci": {
      "command": "node",
      "args": ["/path/to/cfoci/scripts/mcp-stdio-bridge.mjs"],
      "env": {
        "CFOCI_URL": "https://oci.example.com",
        "CFOCI_API_TOKEN": "demo_token_placeholder"
      }
    }
  }
}
```

单次请求默认超时 30 秒，可通过 `CFOCI_MCP_TIMEOUT_MS` 设置正整数毫秒值。旧版 `CFOCI_TOKEN` 仍可读取。

### 3.2 多站点聚合配置（`CFOCI_SITES` 或 `--config`）

```json
{
  "mcpServers": {
    "cfoci": {
      "command": "node",
      "args": ["/path/to/cfoci/scripts/mcp-stdio-bridge.mjs"],
      "env": {
        "CFOCI_SITES": "[{\"alias\":\"prod\",\"url\":\"https://oci.example.com\",\"token\":\"demo_token_placeholder\"},{\"alias\":\"lab\",\"url\":\"https://oci-lab.example.com\",\"token\":\"demo_token_placeholder\"}]"
      }
    }
  }
}
```

也可将站点清单写入本地文件（JSON 数组或 `{ "sites": [...] }`），通过 `--config /path/to/sites.json` 加载。

---

## 4. MCP 工具、Resources 与 Prompts 全量速查表

### 4.1 只读巡检工具（12 个 · `mcp:read`）

| 工具名 | 说明 |
| :--- | :--- |
| `cfoci_get_overview` | 获取全局跨账号概览、实例状态分布与待处理告警 |
| `cfoci_list_accounts` | 列出所有已接入 OCI 账号摘要（严格脱敏，不含私钥） |
| `cfoci_check_account_permissions` | 获取指定账号的三态权限体检报告与缺权补权建议 |
| `cfoci_list_instances` | 按账号、区域、运行状态或关键词筛选跨账号实例列表 |
| `cfoci_get_instance` | 查询单个实例完整详情（网卡、公私网 IP、IPv6、卷与状态） |
| `cfoci_get_instance_traffic` | 查询指定实例的多粒度（`1m`/`5m`/`1h`/`1d`）或月度流量 |
| `cfoci_get_billing_summary` | 汇总跨账号账单费用与 10 TB 免费出站流量使用进度 |
| `cfoci_get_quota` | 查询账号在指定区域的 OCPU / 内存 / 块存储 / Micro 配额 |
| `cfoci_list_network_resources` | 列出 VCN、子网、安全组规则及公网/预留 IP 清单 |
| `cfoci_list_automation_tasks` | 查询抢机队列、定时升配、按 CIDR 换 IP 与容量守候任务 |
| `cfoci_list_jobs` | 查询后台异步长任务状态与最新执行步骤 |
| `cfoci_list_audit_logs` | 查询不可变面板操作审计日志（支持按操作者来源与动作筛选） |

### 4.2 运维写操作工具（12 个 · `mcp:full`）

| 工具名 | 说明 |
| :--- | :--- |
| `cfoci_sync_instances` | 触发全量或指定账号的 OCI 实例状态同步 |
| `cfoci_instance_power_action` | 执行实例电源控制（`START` / `SOFTSTOP` / `SOFTRESET` / `STOP` / `RESET`） |
| `cfoci_change_instance_ip` | 为实例更换公网 IP（支持临时 IP 与预留 IP 选项） |
| `cfoci_toggle_amd_500m` | 开启或关闭免费 AMD 实例 500Mbps NLB 带宽解锁 |
| `cfoci_create_hunt_task` | 创建定时抢机任务（默认开启只读容量报告预检），interval_seconds 默认 60 秒，不足 60 秒按 60 秒保存 |
| `cfoci_toggle_hunt_task` | 暂停或恢复已有抢机任务 |
| `cfoci_create_ip_rotate_task` | 创建按目标 CIDR 定时换 IP 任务（可选联动 CF DNS），interval_sec 默认 60 秒，不足 60 秒按 60 秒保存 |
| `cfoci_toggle_ip_rotate_task` | 暂停、恢复或立即触发一次定时换 IP 任务 |
| `cfoci_sync_cloudflare_dns` | 将实例当前公网 IP 同步至指定 Cloudflare DNS 记录 |
| `cfoci_check_cloudflare_token` | 对 Cloudflare 主凭据执行无副作用多维只读权限体检 |
| `cfoci_terminate_instance` | 终止指定 OCI 实例（**高危：必须显式传入 `confirm: true`**） |
| `cfoci_send_test_notification` | 向已启用通知渠道发送测试消息验证连通性 |

### 4.3 MCP Resources（5 个只读上下文资源）

| Resource URI | 说明 |
| :--- | :--- |
| cfoci://overview | 实时全局仪表盘与告警摘要快照 |
| cfoci://accounts | 脱敏 OCI 账号与订阅区域清单 |
| cfoci://instances | 全量跨账号实例摘要清单 |
| cfoci://audit-logs | 最近面板操作审计记录 |
| cfoci://instances/{id} | 指定实例的网络、存储与配置详情模板资源 |

### 4.4 MCP Prompts（3 个内置运维审计模板）

| Prompt 名称 | 说明 |
| :--- | :--- |
| `oci-fleet-health-audit` | 跨账号实例健康状态、停机/异常节点与后台失败作业综合巡检 |
| `oci-free-tier-quota-review` | Always Free 4C24G ARM / 200GB 存储 / 10TB 出站流量额度盘点与优化建议 |
| `oci-network-exposure-audit` | VCN 安全组 `0.0.0.0/0` 宽放规则、公网 IP 暴露面与孤立资源安全审计 |

---

## 5. uTools 兼容与安全护栏

- **uTools 插件集成**：REST API v1 显式暴露 `X-CFOCI-Token-Scope`、`ETag` 与 `X-Request-Id` CORS 头，调用 `GET /api/v1/me` 即可验证站点与令牌作用域，详见 [API.md](../API.md)。
- **凭据硬隔离（HTTP `403`）**：无论静态 Token 还是 OAuth 2.1 令牌（含 `mcp:full`），均绝对禁止修改管理员密码、管理 Passkey/Token、读取 OCI 明文私钥或执行备份恢复，服务端统一拦截返回 `403 credential_modification_forbidden`。
- **全量可追溯审计**：每次 MCP 写工具调用（`mcp_*`）与 REST API v1 写操作均记入不可变审计日志，标注操作者来源（`API 令牌` / `OAuth 2.1`）与关联令牌 ID。
