export function buildOpenApiSpec(origin: string, version: string): Record<string, unknown> {
  const op = (summary: string, tag: string, scope: 'read' | 'full', hasBody: boolean) => {
    const o: Record<string, unknown> = {
      summary,
      tags: [tag],
      'x-cfoci-scope': scope,
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      responses: {
        '200': { description: '成功响应（统一 { ok: true, data: ... } 封装）' },
        '401': { description: '未认证、令牌无效或误传 Refresh Token' },
        '403': { description: '作用域不足或触碰凭据硬隔离红线' },
      },
    };
    if (hasBody) {
      o.requestBody = {
        required: false,
        content: {
          'application/json': {
            schema: { type: 'object' },
          },
        },
      };
    }
    return o;
  };

  return {
    openapi: '3.1.0',
    info: {
      title: 'CFOCI REST API v1',
      version,
      description:
        'CFOCI 多账号 Oracle Cloud 管理面板 REST API v1。支持静态令牌（cfoci_*）与 OAuth 2.1 访问令牌（cfoci_oat.*），严格执行 read/full 作用域分离与凭据修改硬隔离。',
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'cfoci_* / cfoci_oat.*',
        },
        apiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
        },
      },
      schemas: {
        EnvelopeOK: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: true },
            data: {},
          },
          required: ['ok', 'data'],
        },
        EnvelopeError: {
          type: 'object',
          properties: {
            ok: { type: 'boolean', const: false },
            code: { type: 'string' },
            error: { type: 'string' },
          },
          required: ['ok', 'code', 'error'],
        },
      },
    },
    paths: {
      '/api/v1/openapi.json': {
        get: {
          summary: '获取 OpenAPI 3.1 规范文档（公开）',
          tags: ['Meta'],
          security: [],
          responses: {
            '200': { description: 'OpenAPI 3.1 JSON' },
          },
        },
      },
      '/api/v1/me': { get: op('获取当前令牌身份、作用域与面板版本', 'Meta', 'read', false) },
      '/api/v1/overview': {
        get: op('获取跨账号全局概览统计（支持弱 ETag）', 'Meta', 'read', false),
      },
      '/api/v1/accounts': {
        get: op('列出已接入 OCI 账号摘要（私钥永不返回，支持弱 ETag）', 'Accounts', 'read', false),
      },
      '/api/v1/accounts/{id}': {
        get: op('获取单个 OCI 账号详情（脱敏）', 'Accounts', 'read', false),
      },
      '/api/v1/accounts/{id}/check': {
        post: op('对指定账号执行连通性与订阅体检', 'Accounts', 'full', false),
      },
      '/api/v1/accounts/{id}/permissions': {
        get: op('获取指定账号的三态权限体检报告', 'Accounts', 'read', false),
      },
      '/api/v1/accounts/{id}/quota': {
        get: op('查询指定账号的资源配额用量', 'Accounts', 'read', false),
      },
      '/api/v1/instances': {
        get: op('跨账号列出实例缓存（支持单/复数过滤参数与弱 ETag）', 'Instances', 'read', false),
      },
      '/api/v1/instances/{id}': {
        get: op('获取单个实例详情', 'Instances', 'read', false),
        delete: op('终止实例（强制 confirm=true）', 'Instances', 'full', true),
      },
      '/api/v1/instances/sync': {
        post: op('同步全量或指定账号的实例缓存', 'Instances', 'full', true),
      },
      '/api/v1/instances/{id}/action': {
        post: op('执行实例启停/重启电源动作', 'Instances', 'full', true),
      },
      '/api/v1/instances/{id}/change-ip': {
        post: op('更换实例公网 IP', 'Instances', 'full', false),
      },
      '/api/v1/instances/{id}/nlb-500m': {
        post: op('开启或关闭免费 AMD 500Mbps NLB 解锁', 'Instances', 'full', true),
      },
      '/api/v1/instances/{id}/traffic': {
        get: op('查询实例本月出入站流量统计', 'Metrics', 'read', false),
      },
      '/api/v1/network/vcns': {
        get: op('列出指定账号区域的 VCN（支持弱 ETag）', 'Network', 'read', false),
      },
      '/api/v1/network/public-ips': {
        get: op('列出指定账号区域的公网/预留 IP（支持弱 ETag）', 'Network', 'read', false),
      },
      '/api/v1/network/security-lists': {
        get: op('列出指定账号区域的安全列表（支持弱 ETag）', 'Network', 'read', false),
      },
      '/api/v1/network/security-lists/{id}': {
        put: op('更新指定安全列表出入站规则', 'Network', 'full', true),
      },
      '/api/v1/cloudflare/token-check': {
        get: op('执行 Cloudflare API Token 无副作用多维权限体检', 'Cloudflare', 'read', false),
      },
      '/api/v1/cloudflare/dns/sync': {
        post: op('同步 Cloudflare DNS A/AAAA 记录', 'Cloudflare', 'full', true),
      },
      '/api/v1/hunt': {
        get: op('列出抢机守候任务（支持弱 ETag）', 'Automation', 'read', false),
        post: op('新建抢机守候任务，targetCount 或 target_count 为 1–20，默认 1，intervalSeconds 至少 60 秒', 'Automation', 'full', true),
      },
      '/api/v1/hunt/{id}': {
        get: op('查询任务与进度 targetCount、succeededCount、createdInstanceIds', 'Automation', 'read', false),
      },
      '/api/v1/hunt/{id}/clone': {
        post: op('按原任务配置一键克隆新抢机任务，支持 targetCount/displayName/startImmediately', 'Automation', 'full', true),
      },
      '/api/v1/hunt/{id}/{action}': {
        post: op('暂停或恢复抢机守候任务', 'Automation', 'full', false),
      },
      '/api/v1/ip-tasks': {
        get: op('列出按 CIDR 换 IP 等自动化任务（支持弱 ETag）', 'Automation', 'read', false),
        post: op('新建按 CIDR 自动换 IP 任务，intervalSec 默认 60 秒，不足 60 秒按 60 秒保存', 'Automation', 'full', true),
      },
      '/api/v1/ip-tasks/{id}/{action}': {
        post: op(
          '暂停、恢复或立即触发自动换 IP 任务（pause / resume / start / run）',
          'Automation',
          'full',
          false,
        ),
      },
      '/api/v1/capacity': {
        get: op('列出容量监控项（支持弱 ETag）', 'Automation', 'read', false),
        post: op('新增容量监控项', 'Automation', 'full', true),
      },
      '/api/v1/jobs': {
        get: op('列出后台异步作业（支持弱 ETag）', 'Automation', 'read', false),
      },
      '/api/v1/billing': {
        get: op('汇总跨账号月度账单用量', 'Billing', 'read', false),
      },
      '/api/v1/audit-logs': {
        get: op('查询不可变审计日志（支持弱 ETag）', 'Audit', 'read', false),
      },
      '/api/v1/notifications/test': {
        post: op('发送测试通知以验证渠道连通性', 'Notifications', 'full', true),
      },
    },
  };
}
