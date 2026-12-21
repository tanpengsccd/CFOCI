[← 返回首页 README](../README.md)

# API 文档索引

> 本文件原为上游早期内部接口草稿，现已收敛至仓库根目录的单一权威手册，以避免双份文档分叉。

- **CF-OCI REST API v1 与控制面接口权威手册**：请查阅根目录 [API.md](../API.md)。
- **实时 OpenAPI 3.1 规范**：服务启动后可直接拉取 `GET /api/v1/openapi.json`（公开可读，无需鉴权）。
- **AI / Streamable HTTP MCP / OAuth 2.1 接入指南**：请查阅 [AI-MCP.md](AI-MCP.md)。

## Web 控制面核心约定速查

- **会话与 CSRF**：Web 管理台 `/api/*` 写操作（`POST` / `PATCH` / `PUT` / `DELETE`）使用 HttpOnly Cookie 会话并强制校验 `X-OCI-Tools: 1` 请求头；高危凭据与权限操作走 Tier 2 管理员密码核验。
- **实时事件流（SSE）**：`GET /api/events` 推送实时状态变更（不补发历史事件，断线重连后前端自动拉取最新快照）。
- **示例地址规范**：所有文档与测试示例统一遵循脱敏与 RFC 2606 / RFC 5737 约定（[https://oci.example.com](https://oci.example.com)、`192.0.2.x` / `198.51.100.x` / `203.0.113.x`、`user@example.com`）。
