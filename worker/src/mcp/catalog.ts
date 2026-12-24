export interface McpToolDef {
  name: string;
  title: string;
  scope: 'mcp:read' | 'mcp:full';
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDef {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  template?: boolean;
}

export interface McpPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface McpPromptDef {
  name: string;
  description: string;
  arguments?: McpPromptArgument[];
}

const READ_ANN = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

const writeAnn = (destructive: boolean) => ({
  readOnlyHint: false,
  destructiveHint: destructive,
  idempotentHint: false,
});

/**
 * 全部 24 个注册的 MCP 工具（12 mcp:read + 12 mcp:full），单源供给 /mcp tools/list 与 /api/api-mcp/info。
 */
export const MCP_TOOLS: readonly McpToolDef[] = [
  // ---- 12 只读工具（mcp:read）----
  {
    name: 'cfoci_get_overview',
    title: 'Get Fleet Overview',
    scope: 'mcp:read',
    description: '获取跨账号 OCI 全局概览（账号状态统计、实例生命周期分布与订阅区域列表）。',
    annotations: { ...READ_ANN },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cfoci_list_accounts',
    title: 'List OCI Accounts',
    scope: 'mcp:read',
    description: '列出当前令牌可访问的全部 OCI 账号摘要（绝不包含私钥明文）。',
    annotations: { ...READ_ANN },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cfoci_check_account_permissions',
    title: 'Check Account Permissions',
    scope: 'mcp:read',
    description: '读取或在线探测指定 OCI 账号的三态权限体检报告（已授权/缺失/未知）。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'OCI 账号 ID' },
        refresh: { type: 'boolean', default: false, description: '是否触发在线只读权限复检' },
      },
    },
  },
  {
    name: 'cfoci_list_instances',
    title: 'List Instances',
    scope: 'mcp:read',
    description: '跨账号查询已同步的 OCI 实例列表，支持按账号、区域、生命周期状态与关键字筛选。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: '可选：按账号 ID 筛选' },
        region: { type: 'string', description: '可选：按区域筛选' },
        state: { type: 'string', description: '可选：按状态筛选（如 RUNNING / STOPPED）' },
        search: { type: 'string', description: '可选：按名称、IP 或 OCID 模糊检索' },
        include_terminated: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'cfoci_get_instance',
    title: 'Get Instance Detail',
    scope: 'mcp:read',
    description: '获取单个 OCI 实例的缓存或实时网络/存储详情。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      required: ['instance_id'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
        live: { type: 'boolean', default: false, description: '是否实时拉取远端详情' },
      },
    },
  },
  {
    name: 'cfoci_get_instance_traffic',
    title: 'Get Instance Traffic',
    scope: 'mcp:read',
    description: '查询单个 OCI 实例本自然月（UTC）网卡出入站流量统计。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      required: ['instance_id'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
      },
    },
  },
  {
    name: 'cfoci_get_billing_summary',
    title: 'Get Billing Summary',
    scope: 'mcp:read',
    description: '查询全部或指定 OCI 账号的月度账单用量汇总。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: '可选：仅查指定账号' },
        refresh: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'cfoci_get_quota',
    title: 'Get Account Quota',
    scope: 'mcp:read',
    description: '查询指定 OCI 账号的 ARM OCPU、内存、E2.1.Micro 与块存储免费/服务配额用量。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'OCI 账号 ID' },
        refresh: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'cfoci_list_network_resources',
    title: 'List Network Resources',
    scope: 'mcp:read',
    description: '只读拉取指定账号与区域的 VCN、公网/预留 IP 及安全列表。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      required: ['account_id'],
      properties: {
        account_id: { type: 'string', description: 'OCI 账号 ID' },
        region: { type: 'string', description: '可选：区域名（默认使用账号默认区域）' },
        kind: {
          type: 'string',
          enum: ['all', 'vcns', 'public_ips', 'security_lists'],
          default: 'all',
        },
      },
    },
  },
  {
    name: 'cfoci_list_automation_tasks',
    title: 'List Automation Tasks',
    scope: 'mcp:read',
    description: '列出抢机守候、按 CIDR 自动换 IP、定时升配与容量监控任务。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: '可选：按账号 ID 筛选' },
        kind: {
          type: 'string',
          enum: ['all', 'hunt', 'ip_rotate', 'resize', 'capacity'],
          default: 'all',
        },
      },
    },
  },
  {
    name: 'cfoci_list_jobs',
    title: 'List Background Jobs',
    scope: 'mcp:read',
    description: '列出后台异步作业（实例创建、换 IP、同步、救砖等）及其执行进度。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      properties: {
        active_only: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 300, default: 50 },
      },
    },
  },
  {
    name: 'cfoci_list_audit_logs',
    title: 'List Audit Logs',
    scope: 'mcp:read',
    description: '按操作者来源、账号或动作筛选查询不可变审计日志。',
    annotations: { ...READ_ANN },
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string' },
        actor_kind: { type: 'string', enum: ['session', 'api_token', 'oauth', 'tgbot', 'passkey'] },
        action: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
    },
  },

  // ---- 12 运维写工具（mcp:full）----
  {
    name: 'cfoci_sync_instances',
    title: 'Sync Instances',
    scope: 'mcp:full',
    description: '触发指定账号或全部授权账号的 OCI 实例缓存同步。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      properties: {
        account_id: { type: 'string', description: '可选：指定单个账号 ID，留空则同步全部授权账号' },
      },
    },
  },
  {
    name: 'cfoci_instance_power_action',
    title: 'Instance Power Action',
    scope: 'mcp:full',
    description: '对指定 OCI 实例执行电源操作（START / STOP / SOFTSTOP / RESET / SOFTRESET）。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['instance_id', 'action'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
        action: { type: 'string', enum: ['START', 'STOP', 'SOFTSTOP', 'RESET', 'SOFTRESET'] },
      },
    },
  },
  {
    name: 'cfoci_change_instance_ip',
    title: 'Change Instance Public IP',
    scope: 'mcp:full',
    description: '为指定实例的主网卡更换公网 IPv4 地址。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['instance_id'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
      },
    },
  },
  {
    name: 'cfoci_toggle_amd_500m',
    title: 'Toggle Free AMD 500Mbps NLB',
    scope: 'mcp:full',
    description: '开启或关闭免费 AMD 实例的 500Mbps 网络负载均衡器（NLB）解锁链路（自动执行免费配额校验）。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['instance_id', 'enable'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
        enable: { type: 'boolean', description: 'true 开启 / false 关闭' },
        ssh_port: { type: 'integer', minimum: 1, maximum: 65535, default: 22 },
        allow_paid_fallback: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'cfoci_create_hunt_task',
    title: 'Create Hunt Task',
    scope: 'mcp:full',
    description: '创建抢机任务，可重复提交。同一任务按 target_count 逐台创建并返回进度。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['account_id', 'shape', 'image_id'],
      properties: {
        account_id: { type: 'string' },
        region: { type: 'string' },
        name: { type: 'string' },
        display_name: { type: 'string' },
        shape: { type: 'string' },
        ocpus: { type: 'number', default: 4 },
        memory_in_gbs: { type: 'number', default: 24 },
        image_id: { type: 'string' },
        subnet_id: { type: 'string' },
        auto_create_network: { type: 'boolean', default: true },
        target_count: { type: 'integer', minimum: 1, maximum: 20, default: 1 },
        targetCount: { type: 'integer', minimum: 1, maximum: 20, description: 'target_count 的别名' },
        interval_seconds: { type: 'integer', default: 60, description: '不足 60 秒按 60 秒保存' },
      },
    },
  },
  {
    name: 'cfoci_toggle_hunt_task',
    title: 'Toggle Hunt Task',
    scope: 'mcp:full',
    description: '暂停或恢复指定的 OCI 抢机守候任务。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['task_id', 'action'],
      properties: {
        task_id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume'] },
      },
    },
  },
  {
    name: 'cfoci_create_ip_rotate_task',
    title: 'Create IP Rotate Task',
    scope: 'mcp:full',
    description: '创建一个按目标 CIDR 自动换 IP（支持 Cloudflare DNS 联动）的后台任务。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['account_id', 'instance_id'],
      properties: {
        account_id: { type: 'string' },
        region: { type: 'string' },
        instance_id: { type: 'string' },
        instance_name: { type: 'string' },
        interval_sec: { type: 'integer', default: 60, description: '不足 60 秒按 60 秒保存' },
        spec: { type: 'object', description: '换 IP 规则配置（ipVersion, cidrList, dnsRecord 等）' },
      },
    },
  },
  {
    name: 'cfoci_toggle_ip_rotate_task',
    title: 'Toggle IP Rotate Task',
    scope: 'mcp:full',
    description: '暂停、恢复或立即触发一次指定的按 CIDR 自动换 IP 任务。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['task_id', 'action'],
      properties: {
        task_id: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'run'] },
      },
    },
  },
  {
    name: 'cfoci_sync_cloudflare_dns',
    title: 'Sync Cloudflare DNS',
    scope: 'mcp:full',
    description: '将指定 IPv4/IPv6 地址同步写入 Cloudflare DNS 记录（A/AAAA）。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      required: ['name', 'content'],
      properties: {
        zone_id: { type: 'string', description: '可选：Cloudflare Zone ID，留空按域名自动匹配' },
        name: { type: 'string', description: '完整域名（如 node.example.com）' },
        type: { type: 'string', enum: ['A', 'AAAA'], default: 'A' },
        content: { type: 'string', description: '目标 IP 地址' },
        proxied: { type: 'boolean', default: false },
        ttl: { type: 'integer', default: 1 },
      },
    },
  },
  {
    name: 'cfoci_check_cloudflare_token',
    title: 'Check Cloudflare Token',
    scope: 'mcp:full',
    description: '对面板已保存的 Cloudflare API Token 执行无副作用多维权限体检并刷新状态快照。',
    annotations: writeAnn(false),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'cfoci_terminate_instance',
    title: 'Terminate Instance',
    scope: 'mcp:full',
    description: '不可逆地终止指定 OCI 实例。强制要求传入 confirm: true，否则硬拦截拒绝执行。',
    annotations: writeAnn(true),
    inputSchema: {
      type: 'object',
      required: ['instance_id', 'confirm'],
      properties: {
        instance_id: { type: 'string', description: '实例 OCID' },
        confirm: { type: 'boolean', description: '必须为 true 才允许终止实例' },
        preserve_boot_volume: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'cfoci_send_test_notification',
    title: 'Send Test Notification',
    scope: 'mcp:full',
    description: '向指定或全部已启用通知渠道发送测试消息以验证告警链路连通性。',
    annotations: writeAnn(false),
    inputSchema: {
      type: 'object',
      properties: {
        channel_id: { type: 'string', description: '可选：通知渠道 ID' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
    },
  },
];

/**
 * 全部 5 个注册的 MCP Resources（含 4 静态资源 + 1 实例详情 URI 模板）。
 */
export const MCP_RESOURCES: readonly McpResourceDef[] = [
  {
    uri: 'cfoci://overview',
    name: 'OCI Fleet Overview',
    description: '跨账号 OCI 资产总览、实例状态分布与区域汇总 JSON 快照',
    mimeType: 'application/json',
  },
  {
    uri: 'cfoci://accounts',
    name: 'OCI Accounts',
    description: '当前令牌授权范围内的全部 OCI 账号摘要列表（脱敏，无私钥）',
    mimeType: 'application/json',
  },
  {
    uri: 'cfoci://instances',
    name: 'OCI Instances',
    description: '当前令牌授权范围内的全部 OCI 实例列表',
    mimeType: 'application/json',
  },
  {
    uri: 'cfoci://audit-logs',
    name: 'Audit Logs',
    description: '最近 100 条不可变操作审计日志',
    mimeType: 'application/json',
  },
  {
    uri: 'cfoci://instances/{id}',
    name: 'OCI Instance Detail',
    description: '按实例 OCID 读取单个实例的完整缓存配置与网络信息',
    mimeType: 'application/json',
    template: true,
  },
];

/**
 * 全部 3 个注册的 MCP Prompts。
 */
export const MCP_PROMPTS: readonly McpPromptDef[] = [
  {
    name: 'oci-fleet-health-audit',
    description: '执行跨账号 OCI 资产与实例健康巡检，排查凭据异常、异常关机实例与失败作业。',
    arguments: [{ name: 'account_id', description: '可选：仅巡检指定账号 ID', required: false }],
  },
  {
    name: 'oci-free-tier-quota-review',
    description:
      '审查各 OCI 账号的永久免费额度（ARM OCPU/内存、E2.1.Micro、块存储、月流量与账单）是否存在超额风险。',
    arguments: [{ name: 'account_id', description: '可选：仅审查指定账号 ID', required: false }],
  },
  {
    name: 'oci-network-exposure-audit',
    description:
      '审计指定 OCI 账号与区域的安全列表入站暴露面（0.0.0.0/0 全放通规则、公网 IP 绑定与高危端口）。',
    arguments: [
      { name: 'account_id', description: '目标 OCI 账号 ID', required: true },
      { name: 'region', description: '可选：目标区域名称', required: false },
    ],
  },
];

export const MCP_TOOL_INDEX = new Map<string, McpToolDef>(
  MCP_TOOLS.map((tool) => [tool.name, tool]),
);
