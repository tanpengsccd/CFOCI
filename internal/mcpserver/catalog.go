// Package mcpserver 实现无状态 Streamable HTTP /mcp 端点（JSON-RPC 2.0，24 Tools + 5 Resources + 3 Prompts）。
package mcpserver

// ToolDef 是单个 MCP 工具的单源定义（同时供给 /mcp tools/list 与 /api/api-mcp/info）。
type ToolDef struct {
	Name        string         `json:"name"`
	Title       string         `json:"title"`
	Scope       string         `json:"scope"` // "mcp:read" | "mcp:full"
	Description string         `json:"description"`
	Annotations map[string]any `json:"annotations,omitempty"`
	InputSchema map[string]any `json:"inputSchema"`
}

// ResourceDef 是单个 MCP Resource 的单源定义。
type ResourceDef struct {
	URI         string `json:"uri"`
	Name        string `json:"name"`
	Description string `json:"description"`
	MimeType    string `json:"mimeType"`
	Template    bool   `json:"-"`
}

// PromptArgument 定义 Prompt 的输入参数。
type PromptArgument struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Required    bool   `json:"required"`
}

// PromptDef 是单个 MCP Prompt 的单源定义。
type PromptDef struct {
	Name        string           `json:"name"`
	Description string           `json:"description"`
	Arguments   []PromptArgument `json:"arguments,omitempty"`
}

func readAnn() map[string]any {
	return map[string]any{"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true}
}

func writeAnn(destructive bool) map[string]any {
	return map[string]any{"readOnlyHint": false, "destructiveHint": destructive, "idempotentHint": false}
}

// Tools 返回全部 24 个注册的 MCP 工具（12 mcp:read + 12 mcp:full）。
func Tools() []ToolDef {
	return []ToolDef{
		// ---- 12 只读工具（mcp:read）----
		{
			Name:        "cfoci_get_overview",
			Title:       "Get Fleet Overview",
			Scope:       "mcp:read",
			Description: "获取跨账号 OCI 全局概览（账号状态统计、实例生命周期分布与订阅区域列表）。",
			Annotations: readAnn(),
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "cfoci_list_accounts",
			Title:       "List OCI Accounts",
			Scope:       "mcp:read",
			Description: "列出当前令牌可访问的全部 OCI 账号摘要（绝不包含私钥明文）。",
			Annotations: readAnn(),
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "cfoci_check_account_permissions",
			Title:       "Check Account Permissions",
			Scope:       "mcp:read",
			Description: "读取或在线探测指定 OCI 账号的三态权限体检报告（已授权/缺失/未知）。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"account_id"},
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "OCI 账号 ID"},
					"refresh":    map[string]any{"type": "boolean", "default": false, "description": "是否触发在线只读权限复检"},
				},
			},
		},
		{
			Name:        "cfoci_list_instances",
			Title:       "List Instances",
			Scope:       "mcp:read",
			Description: "跨账号查询已同步的 OCI 实例列表，支持按账号、区域、生命周期状态与关键字筛选。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"account_id":         map[string]any{"type": "string", "description": "可选：按账号 ID 筛选"},
					"region":             map[string]any{"type": "string", "description": "可选：按区域筛选"},
					"state":              map[string]any{"type": "string", "description": "可选：按状态筛选（如 RUNNING / STOPPED）"},
					"search":             map[string]any{"type": "string", "description": "可选：按名称、IP 或 OCID 模糊检索"},
					"include_terminated": map[string]any{"type": "boolean", "default": false},
				},
			},
		},
		{
			Name:        "cfoci_get_instance",
			Title:       "Get Instance Detail",
			Scope:       "mcp:read",
			Description: "获取单个 OCI 实例的缓存或实时网络/存储详情。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id"},
				"properties": map[string]any{
					"instance_id": map[string]any{"type": "string", "description": "实例 OCID"},
					"live":        map[string]any{"type": "boolean", "default": false, "description": "是否实时拉取远端详情"},
				},
			},
		},
		{
			Name:        "cfoci_get_instance_traffic",
			Title:       "Get Instance Traffic",
			Scope:       "mcp:read",
			Description: "查询单个 OCI 实例本自然月（UTC）网卡出入站流量统计。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id"},
				"properties": map[string]any{
					"instance_id": map[string]any{"type": "string", "description": "实例 OCID"},
				},
			},
		},
		{
			Name:        "cfoci_get_billing_summary",
			Title:       "Get Billing Summary",
			Scope:       "mcp:read",
			Description: "查询全部或指定 OCI 账号的月度账单用量汇总。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "可选：仅查指定账号"},
					"refresh":    map[string]any{"type": "boolean", "default": false},
				},
			},
		},
		{
			Name:        "cfoci_get_quota",
			Title:       "Get Account Quota",
			Scope:       "mcp:read",
			Description: "查询指定 OCI 账号的 ARM OCPU、内存、E2.1.Micro 与块存储免费/服务配额用量。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"account_id"},
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "OCI 账号 ID"},
					"refresh":    map[string]any{"type": "boolean", "default": false},
				},
			},
		},
		{
			Name:        "cfoci_list_network_resources",
			Title:       "List Network Resources",
			Scope:       "mcp:read",
			Description: "只读拉取指定账号与区域的 VCN、公网/预留 IP 及安全列表。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"account_id"},
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "OCI 账号 ID"},
					"region":     map[string]any{"type": "string", "description": "可选：区域名（默认使用账号默认区域）"},
					"kind":       map[string]any{"type": "string", "enum": []string{"all", "vcns", "public_ips", "security_lists"}, "default": "all"},
				},
			},
		},
		{
			Name:        "cfoci_list_automation_tasks",
			Title:       "List Automation Tasks",
			Scope:       "mcp:read",
			Description: "列出抢机守候、按 CIDR 自动换 IP、定时升配与容量监控任务。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "可选：按账号 ID 筛选"},
					"kind":       map[string]any{"type": "string", "enum": []string{"all", "hunt", "ip_rotate", "resize", "capacity"}, "default": "all"},
				},
			},
		},
		{
			Name:        "cfoci_list_jobs",
			Title:       "List Background Jobs",
			Scope:       "mcp:read",
			Description: "列出后台异步作业（实例创建、换 IP、同步、救砖等）及其执行进度。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"active_only": map[string]any{"type": "boolean", "default": false},
					"limit":       map[string]any{"type": "integer", "minimum": 1, "maximum": 300, "default": 50},
				},
			},
		},
		{
			Name:        "cfoci_list_audit_logs",
			Title:       "List Audit Logs",
			Scope:       "mcp:read",
			Description: "按操作者来源、账号或动作筛选查询不可变审计日志。",
			Annotations: readAnn(),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string"},
					"actor_kind": map[string]any{"type": "string", "enum": []string{"session", "api_token", "oauth", "tgbot"}},
					"action":     map[string]any{"type": "string"},
					"limit":      map[string]any{"type": "integer", "minimum": 1, "maximum": 500, "default": 50},
				},
			},
		},

		// ---- 12 运维写工具（mcp:full）----
		{
			Name:        "cfoci_sync_instances",
			Title:       "Sync Instances",
			Scope:       "mcp:full",
			Description: "触发指定账号或全部授权账号的 OCI 实例缓存同步。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"account_id": map[string]any{"type": "string", "description": "可选：指定单个账号 ID，留空则同步全部授权账号"},
				},
			},
		},
		{
			Name:        "cfoci_instance_power_action",
			Title:       "Instance Power Action",
			Scope:       "mcp:full",
			Description: "对指定 OCI 实例执行电源操作（START / STOP / SOFTSTOP / RESET / SOFTRESET）。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id", "action"},
				"properties": map[string]any{
					"instance_id": map[string]any{"type": "string", "description": "实例 OCID"},
					"action":      map[string]any{"type": "string", "enum": []string{"START", "STOP", "SOFTSTOP", "RESET", "SOFTRESET"}},
				},
			},
		},
		{
			Name:        "cfoci_change_instance_ip",
			Title:       "Change Instance Public IP",
			Scope:       "mcp:full",
			Description: "为指定实例的主网卡更换公网 IPv4 地址。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id"},
				"properties": map[string]any{
					"instance_id": map[string]any{"type": "string", "description": "实例 OCID"},
				},
			},
		},
		{
			Name:        "cfoci_toggle_amd_500m",
			Title:       "Toggle Free AMD 500Mbps NLB",
			Scope:       "mcp:full",
			Description: "开启或关闭免费 AMD 实例的 500Mbps 网络负载均衡器（NLB）解锁链路（自动执行免费配额校验）。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id", "enable"},
				"properties": map[string]any{
					"instance_id":         map[string]any{"type": "string", "description": "实例 OCID"},
					"enable":              map[string]any{"type": "boolean", "description": "true 开启 / false 关闭"},
					"ssh_port":            map[string]any{"type": "integer", "minimum": 1, "maximum": 65535, "default": 22},
					"allow_paid_fallback": map[string]any{"type": "boolean", "default": false},
				},
			},
		},
		{
			Name:        "cfoci_create_hunt_task",
			Title:       "Create Hunt Task",
			Scope:       "mcp:full",
			Description: "创建一个新的 OCI 容量守候（抢机）后台任务。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"account_id", "shape", "image_id"},
				"properties": map[string]any{
					"account_id":          map[string]any{"type": "string"},
					"region":              map[string]any{"type": "string"},
					"name":                map[string]any{"type": "string"},
					"display_name":        map[string]any{"type": "string"},
					"shape":               map[string]any{"type": "string"},
					"ocpus":               map[string]any{"type": "number", "default": 4},
					"memory_in_gbs":       map[string]any{"type": "number", "default": 24},
					"image_id":            map[string]any{"type": "string"},
					"subnet_id":           map[string]any{"type": "string"},
					"auto_create_network": map[string]any{"type": "boolean", "default": true},
					"interval_seconds":    map[string]any{"type": "integer", "default": 60},
				},
			},
		},
		{
			Name:        "cfoci_toggle_hunt_task",
			Title:       "Toggle Hunt Task",
			Scope:       "mcp:full",
			Description: "暂停或恢复指定的 OCI 抢机守候任务。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id", "action"},
				"properties": map[string]any{
					"task_id": map[string]any{"type": "string"},
					"action":  map[string]any{"type": "string", "enum": []string{"pause", "resume"}},
				},
			},
		},
		{
			Name:        "cfoci_create_ip_rotate_task",
			Title:       "Create IP Rotate Task",
			Scope:       "mcp:full",
			Description: "创建一个按目标 CIDR 自动换 IP（支持 Cloudflare DNS 联动）的后台任务。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"account_id", "instance_id"},
				"properties": map[string]any{
					"account_id":    map[string]any{"type": "string"},
					"region":        map[string]any{"type": "string"},
					"instance_id":   map[string]any{"type": "string"},
					"instance_name": map[string]any{"type": "string"},
					"interval_sec":  map[string]any{"type": "integer", "default": 60},
					"spec":          map[string]any{"type": "object", "description": "换 IP 规则配置（ipVersion, cidrList, dnsRecord 等）"},
				},
			},
		},
		{
			Name:        "cfoci_toggle_ip_rotate_task",
			Title:       "Toggle IP Rotate Task",
			Scope:       "mcp:full",
			Description: "暂停、恢复或立即触发一次指定的按 CIDR 自动换 IP 任务。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"task_id", "action"},
				"properties": map[string]any{
					"task_id": map[string]any{"type": "string"},
					"action":  map[string]any{"type": "string", "enum": []string{"pause", "resume", "run"}},
				},
			},
		},
		{
			Name:        "cfoci_sync_cloudflare_dns",
			Title:       "Sync Cloudflare DNS",
			Scope:       "mcp:full",
			Description: "将指定 IPv4/IPv6 地址同步写入 Cloudflare DNS 记录（A/AAAA）。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"name", "content"},
				"properties": map[string]any{
					"zone_id": map[string]any{"type": "string", "description": "可选：Cloudflare Zone ID，留空按域名自动匹配"},
					"name":    map[string]any{"type": "string", "description": "完整域名（如 node.example.com）"},
					"type":    map[string]any{"type": "string", "enum": []string{"A", "AAAA"}, "default": "A"},
					"content": map[string]any{"type": "string", "description": "目标 IP 地址"},
					"proxied": map[string]any{"type": "boolean", "default": false},
					"ttl":     map[string]any{"type": "integer", "default": 1},
				},
			},
		},
		{
			Name:        "cfoci_check_cloudflare_token",
			Title:       "Check Cloudflare Token",
			Scope:       "mcp:full",
			Description: "对面板已保存的 Cloudflare API Token 执行无副作用多维权限体检并刷新状态快照。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		},
		{
			Name:        "cfoci_terminate_instance",
			Title:       "Terminate Instance",
			Scope:       "mcp:full",
			Description: "不可逆地终止指定 OCI 实例。强制要求传入 confirm: true，否则硬拦截拒绝执行。",
			Annotations: writeAnn(true),
			InputSchema: map[string]any{
				"type":     "object",
				"required": []string{"instance_id", "confirm"},
				"properties": map[string]any{
					"instance_id":          map[string]any{"type": "string", "description": "实例 OCID"},
					"confirm":              map[string]any{"type": "boolean", "description": "必须为 true 才允许终止实例"},
					"preserve_boot_volume": map[string]any{"type": "boolean", "default": false},
				},
			},
		},
		{
			Name:        "cfoci_send_test_notification",
			Title:       "Send Test Notification",
			Scope:       "mcp:full",
			Description: "向指定或全部已启用通知渠道发送测试消息以验证告警链路连通性。",
			Annotations: writeAnn(false),
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"channel_id": map[string]any{"type": "string", "description": "可选：通知渠道 ID"},
					"title":      map[string]any{"type": "string"},
					"body":       map[string]any{"type": "string"},
				},
			},
		},
	}
}

// Resources 返回全部 5 个注册的 MCP Resources（含实例详情 URI 模板）。
func Resources() []ResourceDef {
	return []ResourceDef{
		{
			URI:         "cfoci://overview",
			Name:        "OCI Fleet Overview",
			Description: "跨账号 OCI 资产总览、实例状态分布与区域汇总 JSON 快照",
			MimeType:    "application/json",
		},
		{
			URI:         "cfoci://accounts",
			Name:        "OCI Accounts",
			Description: "当前令牌授权范围内的全部 OCI 账号摘要列表（脱敏，无私钥）",
			MimeType:    "application/json",
		},
		{
			URI:         "cfoci://instances",
			Name:        "OCI Instances",
			Description: "当前令牌授权范围内的全部 OCI 实例列表",
			MimeType:    "application/json",
		},
		{
			URI:         "cfoci://audit-logs",
			Name:        "Audit Logs",
			Description: "最近 100 条不可变操作审计日志",
			MimeType:    "application/json",
		},
		{
			URI:         "cfoci://instances/{id}",
			Name:        "OCI Instance Detail",
			Description: "按实例 OCID 读取单个实例的完整缓存配置与网络信息",
			MimeType:    "application/json",
			Template:    true,
		},
	}
}

// Prompts 返回全部 3 个注册的 MCP Prompts。
func Prompts() []PromptDef {
	return []PromptDef{
		{
			Name:        "oci-fleet-health-audit",
			Description: "执行跨账号 OCI 资产与实例健康巡检，排查凭据异常、异常关机实例与失败作业。",
			Arguments: []PromptArgument{
				{Name: "account_id", Description: "可选：仅巡检指定账号 ID", Required: false},
			},
		},
		{
			Name:        "oci-free-tier-quota-review",
			Description: "审查各 OCI 账号的永久免费额度（ARM OCPU/内存、E2.1.Micro、块存储、月流量与账单）是否存在超额风险。",
			Arguments: []PromptArgument{
				{Name: "account_id", Description: "可选：仅审查指定账号 ID", Required: false},
			},
		},
		{
			Name:        "oci-network-exposure-audit",
			Description: "审计指定 OCI 账号与区域的安全列表入站暴露面（0.0.0.0/0 全放通规则、公网 IP 绑定与高危端口）。",
			Arguments: []PromptArgument{
				{Name: "account_id", Description: "目标 OCI 账号 ID", Required: true},
				{Name: "region", Description: "可选：目标区域名称", Required: false},
			},
		},
	}
}
