[← 返回首页 README](README.md)

# CF-OCI REST API v1 完整手册

CF-OCI 提供面向脚本、自动化平台、uTools 桌面插件与第三方集成的 **REST API v1（`/api/v1/*`）** 以及实时生成的 **OpenAPI 3.1 规范（`/api/v1/openapi.json`）**，并与无状态 Streamable HTTP `/mcp`（详见 [AI & MCP 接入指南](docs/AI-MCP.md)）共用同一套细粒度令牌与安全护栏体系。

> 本文档示例均已脱敏，统一使用 [https://oci.example.com](https://oci.example.com)、`198.51.100.x` 与 `demo_token_placeholder`。

---

v2 在 Cloudflare 和 Docker 中共用 [REST 路由表](worker/src/apiv1/routes.ts)。使用站点根地址拼接路径。`GET /api/health` 用于探活，`GET /api/v1/me` 用于验证令牌。未知 API 返回 JSON 404。

## 1. 认证方式、令牌类型与作用域

### 1.1 双轨认证请求头

所有受保护的 `/api/v1/*` 端点同时接受以下任一请求头：

```http
Authorization: Bearer demo_token_placeholder
```

或：

```http
X-API-Key: demo_token_placeholder
```

### 1.2 令牌前缀规范

| 令牌类型 | 前缀格式 | 用途说明 |
| :--- | :--- | :--- |
| 静态 API Token | `cfoci_<random>` | 在管理台「API / MCP 与生态」签发（需 Tier 2 管理员验密），明文仅签发时返回一次 |
| OAuth 2.1 Access Token | `cfoci_oat.<payload>.<sig>` | 通过 OAuth 2.1 PKCE 流程签发，可作为 Bearer 访问 `/mcp` 与 `/api/v1/*` |
| OAuth 2.1 Refresh Token | `cfoci_ort.<payload>.<sig>` | 仅用于 `/oauth/token` 刷新令牌，**拒绝**直接作为 Bearer 访问业务接口 |

### 1.3 作用域（Scope）与账号白名单

- **`read`**（OAuth：`mcp:read`）：只读巡检全部已授权账号（脱敏摘要）、实例、网络、存储、流量、账单、配额、容量监控、任务队列与审计日志。
- **`full`**（OAuth：`mcp:full`）：包含全部 `read` 权限，并允许执行常规云资源运维写操作（实例启停/重启/换 IP/500M NLB 开关、安全组规则更新、抢机/换 IP/容量任务管理、Cloudflare DNS 同步与测试通知）。
- **可选账号范围限制（`accountIds`）**：签发静态令牌时可限定特定 OCI 账号 ID 列表；留空表示授权访问全部账号。

---

## 2. 统一响应格式、弱 ETag 与 uTools 兼容

### 2.1 响应封包

成功响应统一封装为：

```json
{
  "ok": true,
  "data": { }
}
```

错误响应统一返回结构化 JSON：

```json
{
  "ok": false,
  "code": "credential_modification_forbidden",
  "error": "API/OAuth 令牌禁止修改管理员凭据、管理令牌、导出私钥或执行系统恢复"
}
```

### 2.2 弱 ETag 条件请求

只读列表与概览端点返回弱 `ETag`（例如 `ETag: W/"a1b2c3..."`）。客户端携带 `If-None-Match` 轮询时，若数据未变化直接返回 `304 Not Modified`，显著节省带宽与序列化开销。

### 2.3 uTools 桌面插件兼容协议

- **CORS 暴露响应头**：服务端通过 `Access-Control-Expose-Headers` 显式暴露：
  - `X-CFOCI-Token-Scope`：标明当前令牌作用域（`read` 或 `full`）
  - `ETag`：弱条件缓存标识
  - `X-Request-Id`：单次请求追踪 ID
- **一键测通端点**：`GET /api/v1/me` 返回当前令牌作用域、名称、账号限定范围、过期时间、面板版本与能力摘要，供 uTools 配置页零侵入完成连通性与权限探测。

---

## 3. 安全护栏与凭据硬隔离（HTTP `403`）

为防止令牌泄漏造成接管控制面，所有静态 API Token 与 OAuth 2.1 Token（**即使具备 `full` 作用域**）均受到服务端硬隔离拦截，访问以下高危凭据路由一律返回 `HTTP 403`（`code: "credential_modification_forbidden"`）：

- 修改管理员登录密码、TOTP 双因子认证配置与会话吊销
- 注册、重命名或删除 WebAuthn Passkey
- 签发或吊销静态 API Token / OAuth 客户端授权
- 读取或导出 OCI 账号明文私钥、导出/恢复全量加密备份

此外，所有通过 `/api/v1/*` 触发的写操作均自动写入不可变审计日志（`actor_kind = api_token` 或 `oauth`，并关联 `token_id`），高危终止实例接口强制要求显式传入 `confirm=true`。

---

## 4. OpenAPI 3.1 实时规范

无需认证即可拉取最新 OpenAPI 3.1 JSON，用于导入 Postman、Swagger UI、Dify、n8n 或自定义 GPTs Actions：

```bash
curl -sS "https://oci.example.com/api/v1/openapi.json"
```

---

## 5. REST API v1 全部端点清单

### 5.1 元信息与概览

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/api/v1/openapi.json` | 公开 | 实时生成的 OpenAPI 3.1 规范 JSON |
| `GET` | `/api/v1/me` | `read` | 当前令牌身份、作用域、过期时间与面板版本（uTools 自检） |
| `GET` | `/api/v1/overview` | `read` | 全局跨账号概览、实例状态统计与待关注告警（支持弱 ETag） |

### 5.2 账号与权限

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/api/v1/accounts` | `read` | 已配置 OCI 账号脱敏列表（永不返回私钥，支持弱 ETag） |
| `GET` | `/api/v1/accounts/{id}` | `read` | 单个账号详情与已订阅区域 |
| `POST` | `/api/v1/accounts/{id}/check` | `full` | 立即执行账号凭据连通性复检 |
| `GET` | `/api/v1/accounts/{id}/permissions` | `read` | 查询账号三态权限体检报告（策略解析 + 只读探测） |
| `GET` | `/api/v1/accounts/{id}/quota` | `read` | 查询账号在目标区域的资源配额与用量 |

### 5.3 实例生命周期与网络操作

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/api/v1/instances` | `read` | 跨账号实例列表（支持 `accountId`/`accountIds`、`region`/`regions`、`state`/`states`、`search` 筛选与弱 ETag） |
| `GET` | `/api/v1/instances/{id}` | `read` | 实例详情（含主/附属网卡、IPv4/IPv6、引导卷与块存储） |
| `POST` | `/api/v1/instances/sync` | `full` | 触发后台全量或单账号实例同步任务 |
| `POST` | `/api/v1/instances/{id}/action` | `full` | 执行电源动作（`START` / `SOFTSTOP` / `SOFTRESET` / `STOP` / `RESET`） |
| `POST` | `/api/v1/instances/{id}/change-ip` | `full` | 为实例更换公网 IP（支持临时 IP 与预留 IP 选项） |
| `POST` | `/api/v1/instances/{id}/nlb-500m` | `full` | 开启或关闭免费 AMD 500Mbps NLB 带宽解锁 |
| `DELETE` | `/api/v1/instances/{id}?confirm=true` | `full` | 终止实例（必须显式传 `confirm=true`） |

### 5.4 网络与 Cloudflare DNS

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/api/v1/network/vcns` | `read` | 查询指定账号与区域的 VCN 列表 |
| `GET` | `/api/v1/network/public-ips` | `read` | 查询临时与预留公网 IP 清单 |
| `GET` | `/api/v1/network/security-lists` | `read` | 查询安全组（Security Lists）入站/出站规则 |
| `PUT` | `/api/v1/network/security-lists/{id}` | `full` | 整体更新安全组入站/出站规则 |
| `GET` | `/api/v1/cloudflare/token-check` | `read` | 无副作用多维只读体检 Cloudflare 主凭据权限 |
| `POST` | `/api/v1/cloudflare/dns/sync` | `full` | 将实例公网 IP 同步至指定 Cloudflare DNS 记录 |

### 5.5 自动化任务（抢机 / 换 IP / 容量 / 作业）

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` / `POST` | `/api/v1/hunt` | `read` / `full` | 列出或创建定时抢机任务，intervalSeconds 默认 60 秒，不足 60 秒按 60 秒保存 |
| `POST` | `/api/v1/hunt/{id}/{action}` | `full` | 控制抢机任务（`pause` / `resume`） |
| `GET` / `POST` | `/api/v1/ip-tasks` | `read` / `full` | 列出或创建按目标 CIDR 定时换 IP 任务，intervalSec 默认 60 秒，不足 60 秒按 60 秒保存 |
| `POST` | `/api/v1/ip-tasks/{id}/{action}` | `full` | 控制换 IP 任务（`pause` / `resume` / `start` / `run`） |
| `GET` / `POST` | `/api/v1/capacity` | `read` / `full` | 列出或新增只读容量守候监控 |
| `GET` | `/api/v1/jobs` | `read` | 查询后台异步作业队列与执行步骤 |

### 5.6 流量、账单、审计与通知

| 方法 | 路径 | Scope | 说明 |
| :--- | :--- | :---: | :--- |
| `GET` | `/api/v1/instances/{id}/traffic` | `read` | 查询实例多粒度（`1m` / `5m` / `1h` / `1d`）或月度出入站流量 |
| `GET` | `/api/v1/billing` | `read` | 聚合跨账号费用明细与 10 TB 免费出站流量进度 |
| `GET` | `/api/v1/audit-logs` | `read` | 查询不可变面板操作审计日志（支持按账号、动作筛选） |
| `POST` | `/api/v1/notifications/test` | `full` | 向已启用的通知渠道发送一条连通性测试消息 |

---

## 6. 控制面会话专用接口（Passkey 与令牌治理）

以下接口**仅接受 Web 管理员会话（含 `X-OCI-Tools: 1` CSRF 头）**，特权写操作强制走 Tier 2 管理员密码校验（`admin_password`），并硬拦截所有 API / OAuth Token：

| 分组 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **Passkey 登录** | `GET /api/auth/passkey/status`、`POST /api/auth/passkey/login/options`、`POST /api/auth/passkey/login/verify` | 公开登录探测与 WebAuthn 断言校验 |
| **Passkey 管理** | `GET /api/passkeys`、`POST /api/passkeys/register/options`、`POST /api/passkeys/register/verify`、`PATCH /api/passkeys/{id}`、`DELETE /api/passkeys/{id}` | 已绑定通行密钥管理（注册/删除走 Tier 2 验密） |
| **Token 治理** | `GET /api/tokens`、`POST /api/tokens`、`DELETE /api/tokens/{id}`、`GET /api/api-mcp/info` | 静态令牌与 OAuth 授权查询、签发、吊销及 MCP 元数据 |

---

管理操作使用面板会话并携带 `X-OCI-Tools: 1`。`POST /api/auth/verify-password` 成功后返回的 `verified_until` 为 Unix 秒，`ttl_seconds` 为 300。令牌管理也支持 `/api/api-mcp/tokens`，OAuth 授权管理使用 `/api/api-mcp/oauth-clients`。示例见[集成测试](worker/test/integration-full.test.ts)。

## 7. 快速调用示例（curl）

```bash
# 1. 自检令牌身份与响应头（验证 X-CFOCI-Token-Scope）
curl -i -H "Authorization: Bearer demo_token_placeholder" \
  "https://oci.example.com/api/v1/me"

# 2. 使用弱 ETag 条件拉取实例列表
curl -i -H "X-API-Key: demo_token_placeholder" \
  -H 'If-None-Match: W/"demo-etag"' \
  "https://oci.example.com/api/v1/instances"

# 3. 触发实例重启（需 full 作用域）
curl -sS -X POST \
  -H "Authorization: Bearer demo_token_placeholder" \
  -H "Content-Type: application/json" \
  -d '{"action":"SOFTRESET"}' \
  "https://oci.example.com/api/v1/instances/demo-instance/action"
```
