/**
 * 单源导航与路由元数据注册表（CFOCI v3 极简 5 项单轴左侧导航 + 全路径可点击面包屑 + ⌘K 命令面板 + 100% v2 路由兼容）。
 */

export type SettingsSectionId = 'general' | 'auth' | 'integrations' | 'maintenance'

export interface NavLeafItem {
  id: string
  path: string
  query?: Record<string, string>
  routeName: string
  icon: string
  labelZh: string
  labelEn: string
  keywords?: string
  badgeKey?: 'accounts' | 'instances' | 'jobs' | 'tasks'
  waveTag?: 'W2' | 'W3' | 'W4'
}

export interface NavNode {
  id: string
  kind: 'link' | 'group'
  icon: string
  labelZh: string
  labelEn: string
  /** 仅 kind === 'link' 拥有 */
  path?: string
  routeName?: string
  keywords?: string
  badgeKey?: 'accounts' | 'instances' | 'jobs' | 'tasks'
  waveTag?: 'W2' | 'W3' | 'W4'
  /** 仅 kind === 'group' 拥有 */
  defaultPath?: string
  defaultQuery?: Record<string, string>
  children?: NavLeafItem[]
}

export interface BreadcrumbSegment {
  label: string
  to?: { path: string; query?: Record<string, string> }
  current?: boolean
}

export interface CommandCatalogItem {
  id: string
  titleZh: string
  titleEn: string
  groupZh: string
  groupEn: string
  pathZh: string
  pathEn: string
  keywords: string
  icon: string
  badgeType: 'page' | 'setting' | 'action'
  to?: { path: string; query?: Record<string, string> }
  action?: 'add-account' | 'new-hunt' | 'toggle-privacy'
  settingId?: string
}

export const SETTINGS_SECTIONS: NavLeafItem[] = [
  {
    id: 'settings-general',
    path: '/settings',
    query: { section: 'general' },
    routeName: 'settings',
    icon: 'tabler:adjustments-horizontal',
    labelZh: '常规与策略',
    labelEn: 'General & Policy',
    keywords: 'policy terminate bulk delay undo theme appearance language density sync interval privacy 常规 安全 策略 延迟 撤回 主题 外观 语言'
  },
  {
    id: 'settings-auth',
    path: '/settings',
    query: { section: 'auth' },
    routeName: 'settings',
    icon: 'tabler:shield-lock',
    labelZh: '安全与认证',
    labelEn: 'Security & Auth',
    keywords: 'totp mfa 2fa password passkey webauthn sessions revoke tier0 tier2 密码 改密码 两步验证 认证 会话 通行密钥 面容 指纹'
  },
  {
    id: 'settings-integrations',
    path: '/settings',
    query: { section: 'integrations' },
    routeName: 'settings',
    icon: 'tabler:plug-connected',
    labelZh: '外部集成',
    labelEn: 'Integrations',
    keywords: 'cloudflare notify notification telegram bot webhook daily report 通知 日报 外部集成 推送 告警'
  },
  {
    id: 'settings-maintenance',
    path: '/settings',
    query: { section: 'maintenance' },
    routeName: 'settings',
    icon: 'tabler:database-export',
    labelZh: '备份与日志',
    labelEn: 'Backup & Logs',
    keywords: 'backup restore export import audit log jobs 备份 导入 恢复 审计 日志 后台任务'
  }
]

/** CFOCI v3 极简 5 项单轴左侧导航（对齐 R2 Stitch 视觉稿） */
export const NAV_TREE: NavNode[] = [
  {
    kind: 'link',
    id: 'workspace',
    path: '/',
    routeName: 'workspace',
    icon: 'tabler:server-2',
    labelZh: '账号与机器',
    labelEn: 'Accounts & Fleet',
    keywords: 'dashboard overview accounts instances fleet workbench 首页 工作台 账号 机器 实例 总览',
    badgeKey: 'instances'
  },
  {
    kind: 'link',
    id: 'tasks',
    path: '/tasks',
    routeName: 'tasks',
    icon: 'tabler:list-check',
    labelZh: '任务队列',
    labelEn: 'Task Queue',
    keywords: 'hunt tasks queue batch clone ip rotate resize rescue jobs capacity 抢机 批量抢机 任务队列 自动换ip 换IP 改配 升配 救砖',
    badgeKey: 'tasks'
  },
  {
    kind: 'link',
    id: 'api-mcp',
    path: '/api-mcp',
    routeName: 'api-mcp',
    icon: 'tabler:plug-connected',
    labelZh: 'API / MCP',
    labelEn: 'API / MCP',
    keywords: 'oauth token claude cursor utools gemini mcp openapi api 令牌 接入'
  },
  {
    kind: 'link',
    id: 'notifications',
    path: '/notifications',
    routeName: 'notifications',
    icon: 'tabler:bell',
    labelZh: '通知',
    labelEn: 'Notifications',
    keywords: 'notify notification telegram bot webhook cloudflare dns alert daily report 通知 渠道 机器人 告警 日报'
  },
  {
    kind: 'link',
    id: 'settings',
    path: '/settings',
    routeName: 'settings',
    icon: 'tabler:settings',
    labelZh: '系统设置',
    labelEn: 'Settings',
    keywords: 'settings policy auth passkey totp password backup audit billing iam cloud shell 设置 策略 密码 备份 审计'
  }
]

type Segment = [value: string, zh: string, en: string, keywords?: string]
export const pageSegments: Record<string, Segment[]> = {
  '/instances': [
    ['list', '实例列表', 'Instance List', 'compute vm instance 主机 实例'],
    ['console', 'Cloud Shell / 控制台救砖', 'Cloud Shell & Rescue Console', 'cloud shell serial console ssh vnc terminal rescue 串口 终端 救砖 控制台']
  ],
  '/network': [
    ['rules', '安全组规则', 'Security Rules', 'firewall ingress egress port 放行端口 端口 443 80 22 入站 出站 防火墙 cidr'],
    ['ip', '公网与预留 IP', 'Public & Reserved IPs', 'public ip reserved ipv4 ipv6 公网 预留'],
    ['cloudflareDns', 'Cloudflare DNS', 'Cloudflare DNS', 'ddns dns 域名 解析'],
    ['storage', '块存储与卷', 'Block Storage & Volumes', 'boot volume block 引导卷 硬盘 卷']
  ],
  '/tasks': [
    ['hunt', '抢机队列', 'Hunt Queue', 'arm amd always free capacity availability domain 抢机 刷机 容量守候 库存 可用区'],
    ['ip-rotate', '自动换 IP / DDNS', 'IP Rotation / DDNS', 'ip rotate ddns cidr 换ip 换IP 自动换ip 轮换'],
    ['resize', '定时升配', 'Resize Queue', 'reshape arm amd 升配 弹性'],
    ['capacity', '容量雷达', 'Capacity Radar', 'arm amd availability domain ad stock 库存 可用区 容量'],
    ['jobs', '后台作业与救砖', 'Background Jobs', 'job queue rescue launch 任务 作业 救砖']
  ],
  '/hunt': [
    ['hunt', '抢机队列', 'Hunt Queue', 'arm amd always free capacity availability domain 抢机 刷机 容量守候 库存 可用区'],
    ['ip-rotate', '自动换 IP / DDNS', 'IP Rotation / DDNS', 'ip rotate ddns cidr 换ip 换IP 自动换ip 轮换'],
    ['resize', '定时升配', 'Resize Queue', 'reshape arm amd 升配 弹性'],
    ['capacity', '容量雷达', 'Capacity Radar', 'arm amd availability domain ad stock 库存 可用区 容量'],
    ['jobs', '后台作业与救砖', 'Background Jobs', 'job queue rescue launch 任务 作业 救砖']
  ],
  '/accounts': [
    ['accounts', 'OCI 账号与权限', 'OCI Accounts & IAM', 'add account import config pem 添加账号 导入 配置 密钥 权限 iam'],
    ['inventory', '配额与闲置清理', 'Quotas & Cleanup', 'always free quota ocpu arm amd 免费额度 配额 盘点 孤儿卷 清理 inventory'],
    ['traffic', '流量与账单', 'Traffic & Billing', '10tb egress bandwidth free traffic usage cost billing 10TB 免费流量 出站 流量 账单 费用']
  ]
}
export const infrastructure: Segment[] = [
  ['vcn', 'VCN', 'VCN'], ['subnet', '子网', 'Subnets'], ['ipv6', 'IPv6 前缀', 'IPv6 Prefixes']
]
export const sectionAliases: Record<string, string> = {
  cloudflare: 'integrations', notify: 'integrations', backup: 'maintenance', audit: 'maintenance', jobs: 'maintenance'
}

export function currentSegment(path: string, tab: unknown) {
  const options = pageSegments[path] || []
  return options.find(([id]) => id === tab) ||
    (path === '/network' && infrastructure.find(([id]) => id === tab)) || options[0]
}

const VALID_SETTINGS_SECTIONS = new Set<string>(SETTINGS_SECTIONS.map(s => s.query?.section || ''))

export function normalizeSettingsSection(raw: unknown): SettingsSectionId {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'policy' || s === 'appearance' || s === 'about') return 'general'
  if (s === 'security') return 'auth'
  if (Object.hasOwn(sectionAliases, s)) return sectionAliases[s] as SettingsSectionId
  if (VALID_SETTINGS_SECTIONS.has(s)) return s as SettingsSectionId
  return 'general'
}

export function isLeafActive(
  leaf: NavLeafItem,
  path: string,
  query: Record<string, unknown> = {}
): boolean {
  if (leaf.path === '/settings') {
    if (path !== '/settings') return false
    const sec = normalizeSettingsSection(query.section)
    return leaf.query?.section === sec
  }
  return path === leaf.path || path.startsWith(`${leaf.path}/`)
}

export function isNavNodeActive(node: NavNode, path: string): boolean {
  if (node.id === 'workspace') {
    return path === '/' || path === '/overview' || path === '/accounts' || path === '/instances' || path === '/network'
  }
  if (node.id === 'tasks') {
    return path === '/tasks' || path === '/hunt'
  }
  if (node.path) {
    return path === node.path || path.startsWith(`${node.path}/`)
  }
  return false
}

export function findActiveNavContext(
  path: string,
  query: Record<string, unknown> = {}
): { group: NavNode | null; leaf: NavLeafItem | null; link: NavNode | null } {
  if (path === '/settings') {
    const settingsNode = NAV_TREE.find(n => n.id === 'settings') ?? null
    const sec = normalizeSettingsSection(query.section)
    const leaf = SETTINGS_SECTIONS.find(s => s.query?.section === sec) ?? SETTINGS_SECTIONS[0] ?? null
    return { group: settingsNode, leaf, link: settingsNode }
  }
  for (const node of NAV_TREE) {
    if (isNavNodeActive(node, path)) {
      return { group: null, leaf: null, link: node }
    }
  }
  return { group: null, leaf: null, link: null }
}

const LEGACY_TOP_LABELS: Record<string, [zh: string, en: string]> = {
  '/accounts': ['账号与配额', 'Accounts & Quotas'],
  '/instances': ['实例', 'Instances'],
  '/network': ['网络与存储', 'Network & Storage']
}

export function resolveBreadcrumbs(
  path: string,
  query: Record<string, unknown> = {},
  lang: 'zh-CN' | 'en' = 'zh-CN'
): BreadcrumbSegment[] {
  const isEn = lang === 'en'
  const root: BreadcrumbSegment = {
    label: 'CFOCI',
    to: { path: '/' }
  }

  if (path === '/login') {
    return [{ label: isEn ? 'Sign in' : '登录', current: true }]
  }

  if (path === '/' || path === '/overview') {
    if (query.view === 'flat') {
      return [
        root,
        { label: isEn ? 'Accounts & Fleet' : '账号与机器', to: { path: '/' } },
        { label: isEn ? 'Flat Table' : '实例平铺', current: true }
      ]
    }
    return [root, { label: isEn ? 'Accounts & Fleet' : '账号与机器', current: true }]
  }

  if (path === '/settings') {
    const sec = normalizeSettingsSection(query.section)
    const leaf = SETTINGS_SECTIONS.find(s => s.query?.section === sec) ?? SETTINGS_SECTIONS[0]!
    return [
      root,
      { label: isEn ? 'Settings' : '系统设置', to: { path: '/settings', query: { section: 'general' } } },
      { label: isEn ? leaf.labelEn : leaf.labelZh, current: true }
    ]
  }

  if (path === '/notifications') {
    return [root, { label: isEn ? 'Notifications' : '通知', current: true }]
  }

  if (path === '/api-mcp') {
    const tab = String(query.tab ?? '')
    const subLabels: Record<string, [zh: string, en: string]> = {
      tokens: ['API 令牌管理', 'API Tokens'],
      oauth: ['OAuth 2.1 授权客户端', 'OAuth 2.1 Clients'],
      guide: ['快速接入与工具清单', 'Quick Connect & Catalog']
    }
    if (Object.hasOwn(subLabels, tab)) {
      const pair = subLabels[tab]!
      return [
        root,
        { label: 'API / MCP', to: { path: '/api-mcp' } },
        { label: isEn ? pair[1] : pair[0], current: true }
      ]
    }
    return [root, { label: 'API / MCP', current: true }]
  }

  if (path === '/tasks' || path === '/hunt') {
    const label = isEn ? 'Task Queue' : '任务队列'
    const segment = currentSegment(path, query.tab)
    if (segment) {
      return [root, { label, to: { path: '/tasks' } }, { label: segment[isEn ? 2 : 1], current: true }]
    }
    return [root, { label, current: true }]
  }

  const legacy = LEGACY_TOP_LABELS[path]
  if (legacy) {
    const label = isEn ? legacy[1] : legacy[0]
    const segment = currentSegment(path, query.tab)
    if (path === '/instances' && (query.tab === 'console' || query.instanceId)) {
      return [root, { label, to: { path } }, { label: isEn ? 'Cloud Shell & Rescue Console' : 'Cloud Shell / 控制台救砖', current: true }]
    }
    if (path === '/instances') return [root, { label, current: true }]
    if (path === '/network' && query.tab === 'ip' && (query.ip === 'publicIp' || query.ip === 'reservedIp')) {
      const sub = query.ip === 'reservedIp'
        ? (isEn ? 'Reserved IPs' : '预留 IP')
        : (isEn ? 'Public IPs' : '公网 IP')
      return [root, { label, to: { path } }, { label: sub, current: true }]
    }
    if (segment) return [root, { label, to: { path } }, { label: segment[isEn ? 2 : 1], current: true }]
    return [root, { label, current: true }]
  }

  return [root, { label: path, current: true }]
}

/**
 * 0ms 乐观面包屑解析：
 * - 路由跳转分包下载期间优先使用 pendingRoute，确保用户点击菜单第 0ms 顶栏面包屑即指向目标页；
 * - 若页内局部子标签上报了 subTab 且与当前生效路径一致，则 0ms 反映到末级面包屑。
 */
export function resolveOptimisticBreadcrumbs(
  current: { path: string; query?: Record<string, unknown> },
  pending: { path: string; query?: Record<string, unknown> } | null | undefined,
  lang: 'zh-CN' | 'en' = 'zh-CN',
  subTab?: { path: string; zh: string; en: string } | null
): BreadcrumbSegment[] {
  const effective = pending ?? current
  const base = resolveBreadcrumbs(effective.path, effective.query ?? {}, lang)
  if (!pending && subTab && subTab.path === effective.path) {
    const label = lang === 'en' ? subTab.en : subTab.zh
    const last = base[base.length - 1]
    if (label && last && last.label !== label) {
      return [
        ...base.slice(0, -1),
        { label: last.label, to: { path: effective.path } },
        { label, current: true }
      ]
    }
  }
  return base
}

/**
 * 窄屏面包屑可见性分级（保证隐藏父节点时同步隐藏其紧随的 `/` 分隔符，绝不出现孤立前导 `/`）：
 */
export function breadcrumbTier(idx: number, total: number): 'root' | 'mid' | 'leaf' {
  if (idx >= total - 1) return 'leaf'
  return idx === 0 ? 'root' : 'mid'
}

export function resolveVisibleBreadcrumbTokens(
  segments: BreadcrumbSegment[],
  compact: boolean
): Array<{ kind: 'segment'; segment: BreadcrumbSegment } | { kind: 'sep' }> {
  const visible = compact
    ? segments.filter((_, idx) => breadcrumbTier(idx, segments.length) === 'leaf')
    : segments
  const tokens: Array<{ kind: 'segment'; segment: BreadcrumbSegment } | { kind: 'sep' }> = []
  visible.forEach((segment, idx) => {
    if (idx > 0) tokens.push({ kind: 'sep' })
    tokens.push({ kind: 'segment', segment })
  })
  return tokens
}

export function resolveDocumentTitle(opts: {
  name: unknown
  path: string
  query?: Record<string, unknown>
  bare?: boolean
  setupRequired?: boolean
  lang?: 'zh-CN' | 'en'
  fallbackLabel?: string
}): string {
  const lang = opts.lang ?? 'zh-CN'
  if (opts.name === 'login' || opts.bare || opts.path === '/login') {
    const label = opts.setupRequired
      ? (lang === 'en' ? 'Initial setup' : '首次设置')
      : (lang === 'en' ? 'Sign in' : '登录')
    return `${label} · CFOCI`
  }
  const crumbs = resolveBreadcrumbs(opts.path, opts.query ?? {}, lang)
  const leaf = crumbs[crumbs.length - 1]?.label || opts.fallbackLabel || ''
  return leaf ? `${leaf} · CFOCI` : 'CFOCI'
}

/** ⌘K 全局命令面板静态页面与设置项索引（与 NAV_TREE 及全部 v2 兼容路由同源） */
export function buildCommandCatalog(): CommandCatalogItem[] {
  const items: CommandCatalogItem[] = []

  for (const node of NAV_TREE) {
    if (node.path) {
      items.push({
        id: `nav:${node.id}`,
        titleZh: node.labelZh,
        titleEn: node.labelEn,
        groupZh: '导航视图',
        groupEn: 'Navigation',
        pathZh: node.labelZh,
        pathEn: node.labelEn,
        keywords: node.keywords || '',
        icon: node.icon,
        badgeType: 'page',
        to: { path: node.path }
      })
    }
  }

  for (const child of SETTINGS_SECTIONS) {
    items.push({
      id: `nav:${child.id}`,
      titleZh: child.labelZh,
      titleEn: child.labelEn,
      groupZh: '系统设置',
      groupEn: 'Settings',
      pathZh: `系统设置 / ${child.labelZh}`,
      pathEn: `Settings / ${child.labelEn}`,
      keywords: child.keywords || '',
      icon: child.icon,
      badgeType: 'setting',
      to: { path: child.path, query: child.query }
    })
  }

  // 快捷动作（绝不直接触发破坏性写入）
  items.push(
    {
      id: 'action:add-account',
      titleZh: '添加 OCI 账号',
      titleEn: 'Add OCI Account',
      groupZh: '快捷动作',
      groupEn: 'Quick Actions',
      pathZh: '打开接入向导 · 粘贴 ~/.oci/config 或私钥导入',
      pathEn: 'Open onboarding wizard · Paste ~/.oci/config or PEM key',
      keywords: 'add account import oci config pem key 添加账号 新建账号 接入账号 导入 配置 密钥',
      icon: 'tabler:key',
      badgeType: 'action',
      action: 'add-account'
    },
    {
      id: 'action:new-hunt',
      titleZh: '新建抢机任务',
      titleEn: 'New Hunt Task',
      groupZh: '快捷动作',
      groupEn: 'Quick Actions',
      pathZh: '打开创建与循环抢机弹窗 · 支持同配置连抢多台',
      pathEn: 'Open launch & repeatable hunt modal · Target 1–20 instances',
      keywords: 'new hunt task capacity arm amd always free availability domain 新建抢机 抢机任务 容量守候 刷机 库存 可用区',
      icon: 'tabler:radar-2',
      badgeType: 'action',
      action: 'new-hunt'
    },
    {
      id: 'action:toggle-privacy',
      titleZh: '切换隐私脱敏模式（防窥打码）',
      titleEn: 'Toggle Privacy Mask Mode',
      groupZh: '快捷动作',
      groupEn: 'Quick Actions',
      pathZh: '一键显隐全站公网 IP、邮箱与 OCID',
      pathEn: 'Mask or reveal public IPs, emails and OCIDs across the console',
      keywords: 'privacy mask hide ip conceal 防窥 隐私 脱敏 打码 隐藏ip 显示ip',
      icon: 'tabler:eye-off',
      badgeType: 'action',
      action: 'toggle-privacy'
    }
  )

  // 全部 v2 兼容分段入口（保证 36 个新手词与所有高级工具 100% 召回）
  const segmentGroups: Array<{ path: string; icon: string; zh: string; en: string; entries: Segment[] }> = [
    { path: '/instances', icon: 'tabler:server-2', zh: '实例', en: 'Instances', entries: pageSegments['/instances'] || [] },
    { path: '/network', icon: 'tabler:network', zh: '网络与存储', en: 'Network & Storage', entries: [...(pageSegments['/network'] || []), ...infrastructure] },
    { path: '/tasks', icon: 'tabler:list-check', zh: '任务队列', en: 'Task Queue', entries: pageSegments['/tasks'] || [] },
    { path: '/accounts', icon: 'tabler:key', zh: '账号与配额', en: 'Accounts & Quotas', entries: pageSegments['/accounts'] || [] }
  ]

  for (const grp of segmentGroups) {
    for (const [tab, titleZh, titleEn, keywords = ''] of grp.entries) {
      if (grp.path === '/instances' && tab === 'list') continue
      items.push({
        id: 'segment:' + tab,
        titleZh,
        titleEn,
        groupZh: grp.zh,
        groupEn: grp.en,
        pathZh: `${grp.zh} / ${titleZh}`,
        pathEn: `${grp.en} / ${titleEn}`,
        keywords,
        icon: grp.icon,
        badgeType: 'page',
        to: { path: grp.path, query: { tab } }
      })
    }
  }

  const settingsSubEntries: Segment[] = [
    ['cloudflare', 'Cloudflare 凭据', 'Cloudflare Credentials', 'cf token dns zone 域名'],
    ['notify', '通知渠道', 'Notifications', 'telegram webhook email push 通知 告警 推送'],
    ['backup', '加密备份与恢复', 'Encrypted Backup & Restore', 'backup restore export import 备份 导入 恢复'],
    ['audit', '面板审计日志', 'Panel Audit Logs', 'audit log export 审计 日志 记录']
  ]
  for (const [tab, titleZh, titleEn, keywords = ''] of settingsSubEntries) {
    const section = sectionAliases[tab]
    if (!section) continue
    const parent = SETTINGS_SECTIONS.find(s => s.query?.section === section)!
    items.push({
      id: 'segment:' + tab,
      titleZh,
      titleEn,
      groupZh: parent.labelZh,
      groupEn: parent.labelEn,
      pathZh: `${parent.labelZh} / ${titleZh}`,
      pathEn: `${parent.labelEn} / ${titleEn}`,
      keywords,
      icon: parent.icon,
      badgeType: 'setting',
      to: { path: '/settings', query: { section, focus: 'section-' + tab } }
    })
  }

  const settingShortcuts: Omit<CommandCatalogItem, 'badgeType'>[] = [
    {
      id: 'setting:delay-undo',
      titleZh: '高危操作延迟撤回秒数 (admin_action_delay_secs)',
      titleEn: 'Danger Action Undo Delay (admin_action_delay_secs)',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 常规与策略 / 延迟撤回',
      pathEn: 'Settings / General & Policy / Undo Delay',
      keywords: 'delay undo admin_action_delay_secs tier1 延迟 撤回 高危 秒数',
      icon: 'tabler:clock-shield',
      to: { path: '/settings', query: { section: 'general', focus: 'setting-admin-delay' } },
      settingId: 'setting-admin-delay'
    },
    {
      id: 'setting:theme-mode',
      titleZh: '三态外观主题（跟随系统 / 浅色 / 深色）',
      titleEn: 'Tri-State Theme (System / Light / Dark)',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 常规与策略 / 外观',
      pathEn: 'Settings / General & Policy / Appearance',
      keywords: 'theme dark light system darkreader 主题 深色 浅色 外观',
      icon: 'tabler:palette',
      to: { path: '/settings', query: { section: 'general', focus: 'setting-theme-mode' } },
      settingId: 'setting-theme-mode'
    },
    {
      id: 'setting:totp',
      titleZh: '两步验证 (TOTP) 与二维码绑定',
      titleEn: 'Two-Factor Auth (TOTP) & QR Enrollment',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 安全与认证 / TOTP',
      pathEn: 'Settings / Security & Auth / TOTP',
      keywords: 'totp 2fa mfa qr authenticator 两步验证 二维码 认证器',
      icon: 'tabler:qrcode',
      to: { path: '/settings', query: { section: 'auth', focus: 'setting-totp' } },
      settingId: 'setting-totp'
    },
    {
      id: 'setting:password',
      titleZh: '修改管理员密码（Tier 2 二次验密）',
      titleEn: 'Change Admin Password (Tier 2 Verify)',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 安全与认证 / 修改口令',
      pathEn: 'Settings / Security & Auth / Password',
      keywords: 'password change tier2 verify-password 密码 改密码 修改密码 口令 二次验证',
      icon: 'tabler:lock-password',
      to: { path: '/settings', query: { section: 'auth', focus: 'setting-password' } },
      settingId: 'setting-password'
    },
    {
      id: 'setting:passkey',
      titleZh: 'WebAuthn Passkey 通行密钥管理',
      titleEn: 'WebAuthn Passkeys Management',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 安全与认证 / Passkey',
      pathEn: 'Settings / Security & Auth / Passkeys',
      keywords: 'passkey webauthn touchid faceid fido2 yubikey 通行密钥 面容 指纹 生物识别 免密',
      icon: 'tabler:fingerprint',
      to: { path: '/settings', query: { section: 'auth', focus: 'setting-passkey' } },
      settingId: 'setting-passkey'
    },
    {
      id: 'setting:tgbot',
      titleZh: 'Telegram Bot Webhook 双向指令与每日播报',
      titleEn: 'Telegram Bot Webhook Commands & Daily Report',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '通知 / Telegram Bot 双向指令',
      pathEn: 'Notifications / Telegram Bot',
      keywords: 'telegram bot webhook secret register chat id daily report tgbot 机器人 日报 通知 推送',
      icon: 'tabler:brand-telegram',
      to: { path: '/notifications', query: { focus: 'setting-tgbot' } },
      settingId: 'setting-tgbot'
    },
    {
      id: 'setting:backup',
      titleZh: 'PBKDF2-SHA256 + AES-256-GCM 加密备份与 Dry-Run 恢复',
      titleEn: 'PBKDF2-SHA256 + AES-256-GCM Backup & Dry-Run Restore',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 备份与日志',
      pathEn: 'Settings / Backup & Restore',
      keywords: 'backup restore export import pbkdf2 aes-256-gcm dry-run passphrase 备份 导入 恢复 加密 口令',
      icon: 'tabler:database-export',
      to: { path: '/settings', query: { section: 'maintenance', focus: 'setting-backup-export' } },
      settingId: 'setting-backup-export'
    }
  ]

  for (const s of settingShortcuts) {
    items.push({ ...s, badgeType: 'setting' })
  }

  return items
}

export function searchCommandCatalog(
  rawQuery: string,
  catalog: CommandCatalogItem[] = buildCommandCatalog(),
  limit = 8
): CommandCatalogItem[] {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return catalog.slice(0, limit)
  const terms = q.split(/\s+/).filter(Boolean)
  return catalog
    .filter((item) => {
      const hay = `${item.titleZh} ${item.titleEn} ${item.pathZh} ${item.pathEn} ${item.keywords}`.toLowerCase()
      return terms.every(term => hay.includes(term))
    })
    .sort((a, b) => {
      const score = (it: CommandCatalogItem) => {
        const title = `${it.titleZh} ${it.titleEn}`.toLowerCase()
        let s = 0
        if (title.includes(q)) s += 4
        if (it.badgeType === 'action') s += 3
        if (it.id.startsWith('segment:')) s += 2
        if (it.id.startsWith('setting:')) s += 1
        return s
      }
      return score(b) - score(a)
    })
    .slice(0, limit)
}

export function focusSettingTarget(settingId: string): void {
  if (typeof document === 'undefined' || !settingId) return
  if (!/^[a-z0-9-]+$/i.test(settingId)) return
  const el = document.querySelector<HTMLElement>(`[data-setting-id="${settingId}"]`)
  if (!el) return
  el.dispatchEvent(new CustomEvent('reveal-setting', { bubbles: true }))
  const reduced =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
  }
  el.classList.add('setting-focus-ring')
  window.setTimeout(() => el.classList.remove('setting-focus-ring'), 2200)
}
