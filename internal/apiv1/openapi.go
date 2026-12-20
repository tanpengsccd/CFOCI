package apiv1

import (
	"encoding/json"
	"net/http"

	"ocicore/internal/oauth21"
)

// handleOpenAPI 实时生成合法的 OpenAPI 3.1.0 JSON 规范文档（公开接口）。
func (s *Server) handleOpenAPI(w http.ResponseWriter, r *http.Request) {
	origin := oauth21.CanonicalOrigin(r, s.trustProxy)

	op := func(summary, tag, scope string, hasBody bool) map[string]any {
		o := map[string]any{
			"summary": summary,
			"tags":    []string{tag},
			"x-cfoci-scope": scope,
			"security": []map[string][]string{
				{"bearerAuth": {}},
				{"apiKeyAuth": {}},
			},
			"responses": map[string]any{
				"200": map[string]any{"description": "成功响应（统一 { ok: true, data: ... } 封装）"},
				"401": map[string]any{"description": "未认证、令牌无效或误传 Refresh Token"},
				"403": map[string]any{"description": "作用域不足或触碰凭据硬隔离红线"},
			},
		}
		if hasBody {
			o["requestBody"] = map[string]any{
				"required": false,
				"content": map[string]any{
					"application/json": map[string]any{
						"schema": map[string]any{"type": "object"},
					},
				},
			}
		}
		return o
	}

	spec := map[string]any{
		"openapi": "3.1.0",
		"info": map[string]any{
			"title":       "CF-OCI REST API v1",
			"version":     s.version(),
			"description": "CF-OCI 多账号 Oracle Cloud 管理面板 REST API v1。支持静态令牌（cfoci_*）与 OAuth 2.1 访问令牌（cfoci_oat.*），严格执行 read/full 作用域分离与凭据修改硬隔离。",
		},
		"servers": []map[string]any{
			{"url": origin},
		},
		"components": map[string]any{
			"securitySchemes": map[string]any{
				"bearerAuth": map[string]any{
					"type":         "http",
					"scheme":       "bearer",
					"bearerFormat": "cfoci_* / cfoci_oat.*",
				},
				"apiKeyAuth": map[string]any{
					"type": "apiKey",
					"in":   "header",
					"name": "X-API-Key",
				},
			},
			"schemas": map[string]any{
				"EnvelopeOK": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"ok":   map[string]any{"type": "boolean", "const": true},
						"data": map[string]any{},
					},
					"required": []string{"ok", "data"},
				},
				"EnvelopeError": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"ok":    map[string]any{"type": "boolean", "const": false},
						"code":  map[string]any{"type": "string"},
						"error": map[string]any{"type": "string"},
					},
					"required": []string{"ok", "code", "error"},
				},
			},
		},
		"paths": map[string]any{
			"/api/v1/openapi.json": map[string]any{
				"get": map[string]any{
					"summary":  "获取 OpenAPI 3.1 规范文档（公开）",
					"tags":     []string{"Meta"},
					"security": []any{},
					"responses": map[string]any{
						"200": map[string]any{"description": "OpenAPI 3.1 JSON"},
					},
				},
			},
			"/api/v1/me":                         map[string]any{"get": op("获取当前令牌身份、作用域与面板版本", "Meta", "read", false)},
			"/api/v1/overview":                   map[string]any{"get": op("获取跨账号全局概览统计（支持弱 ETag）", "Meta", "read", false)},
			"/api/v1/accounts":                   map[string]any{"get": op("列出已接入 OCI 账号摘要（私钥永不返回，支持弱 ETag）", "Accounts", "read", false)},
			"/api/v1/accounts/{id}":              map[string]any{"get": op("获取单个 OCI 账号详情（脱敏）", "Accounts", "read", false)},
			"/api/v1/accounts/{id}/check":        map[string]any{"post": op("对指定账号执行连通性与订阅体检", "Accounts", "full", false)},
			"/api/v1/accounts/{id}/permissions":  map[string]any{"get": op("获取指定账号的三态权限体检报告", "Accounts", "read", false)},
			"/api/v1/accounts/{id}/quota":        map[string]any{"get": op("查询指定账号的资源配额用量", "Accounts", "read", false)},
			"/api/v1/instances":                  map[string]any{"get": op("跨账号列出实例缓存（支持过滤与弱 ETag）", "Instances", "read", false)},
			"/api/v1/instances/{id}": map[string]any{
				"get":    op("获取单个实例详情", "Instances", "read", false),
				"delete": op("终止实例（强制 confirm=true）", "Instances", "full", true),
			},
			"/api/v1/instances/sync":             map[string]any{"post": op("同步全量或指定账号的实例缓存", "Instances", "full", true)},
			"/api/v1/instances/{id}/action":      map[string]any{"post": op("执行实例启停/重启电源动作", "Instances", "full", true)},
			"/api/v1/instances/{id}/change-ip":   map[string]any{"post": op("更换实例公网 IP", "Instances", "full", false)},
			"/api/v1/instances/{id}/nlb-500m":    map[string]any{"post": op("开启或关闭免费 AMD 500Mbps NLB 解锁", "Instances", "full", true)},
			"/api/v1/instances/{id}/traffic":     map[string]any{"get": op("查询实例本月出入站流量统计", "Metrics", "read", false)},
			"/api/v1/network/vcns":               map[string]any{"get": op("列出指定账号区域的 VCN（支持弱 ETag）", "Network", "read", false)},
			"/api/v1/network/public-ips":         map[string]any{"get": op("列出指定账号区域的公网/预留 IP（支持弱 ETag）", "Network", "read", false)},
			"/api/v1/network/security-lists":     map[string]any{"get": op("列出指定账号区域的安全列表（支持弱 ETag）", "Network", "read", false)},
			"/api/v1/network/security-lists/{id}": map[string]any{"put": op("更新指定安全列表出入站规则", "Network", "full", true)},
			"/api/v1/cloudflare/token-check":     map[string]any{"get": op("执行 Cloudflare API Token 无副作用多维权限体检", "Cloudflare", "read", false)},
			"/api/v1/cloudflare/dns/sync":        map[string]any{"post": op("同步 Cloudflare DNS A/AAAA 记录", "Cloudflare", "full", true)},
			"/api/v1/hunt": map[string]any{
				"get":  op("列出抢机守候任务（支持弱 ETag）", "Automation", "read", false),
				"post": op("新建抢机守候任务", "Automation", "full", true),
			},
			"/api/v1/hunt/{id}/{action}": map[string]any{"post": op("暂停或恢复抢机守候任务", "Automation", "full", false)},
			"/api/v1/ip-tasks": map[string]any{
				"get":  op("列出按 CIDR 换 IP 等自动化任务（支持弱 ETag）", "Automation", "read", false),
				"post": op("新建按 CIDR 自动换 IP 任务", "Automation", "full", true),
			},
			"/api/v1/ip-tasks/{id}/{action}": map[string]any{"post": op("暂停、恢复或立即触发自动换 IP 任务（pause / resume / start / run）", "Automation", "full", false)},
			"/api/v1/capacity": map[string]any{
				"get":  op("列出容量监控项（支持弱 ETag）", "Automation", "read", false),
				"post": op("新增容量监控项", "Automation", "full", true),
			},
			"/api/v1/jobs":               map[string]any{"get": op("列出后台异步作业（支持弱 ETag）", "Automation", "read", false)},
			"/api/v1/billing":            map[string]any{"get": op("汇总跨账号月度账单用量", "Billing", "read", false)},
			"/api/v1/audit-logs":         map[string]any{"get": op("查询不可变审计日志（支持弱 ETag）", "Audit", "read", false)},
			"/api/v1/notifications/test": map[string]any{"post": op("发送测试通知以验证渠道连通性", "Notifications", "full", true)},
		},
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(spec)
}
