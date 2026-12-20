/**
 * 单源导航与路由元数据注册表（CFSMX 单轴三级左侧导航 + 全路径可点击面包屑 + ⌘K 命令面板共享）。
 */

export type NavGroupId = 'resources' | 'automation' | 'accounts-cost' | 'settings'

export type SettingsSectionId =
  | 'general'
  | 'auth'
  | 'cloudflare'
  | 'notify'
  | 'backup'
  | 'audit'

export interface NavLeafItem {
  id: string
  path: string
  query?: Record<string, string>
  routeName: string
  icon: string
  labelZh: string
  labelEn: string
  keywords?: string
  badgeKey?: 'accounts' | 'instances' | 'jobs'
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
  to: { path: string; query?: Record<string, string> }
  settingId?: string
}

export const SETTINGS_SECTIONS: NavLeafItem[] = [
  {
    id: 'settings-general',
    path: '/settings',
    query: { section: 'general' },
    routeName: 'settings',
    icon: 'tabler:adjustments-horizontal',
    labelZh: '常规与安全策略',
    labelEn: 'General & Safety Policy',
    keywords: 'policy terminate bulk delay undo theme appearance language density sync interval privacy 常规 安全 策略 延迟 撤回 主题 外观 语言'
  },
  {
    id: 'settings-auth',
    path: '/settings',
    query: { section: 'auth' },
    routeName: 'settings',
    icon: 'tabler:shield-lock',
    labelZh: '账号安全与认证',
    labelEn: 'Auth & Security',
    keywords: 'totp mfa 2fa password passkey webauthn sessions revoke tier0 tier2 密码 两步验证 认证 会话 通行密钥'
  },
  {
    id: 'settings-cloudflare',
    path: '/settings',
    query: { section: 'cloudflare' },
    routeName: 'settings',
    icon: 'tabler:cloud-lock',
    labelZh: 'Cloudflare 凭据',
    labelEn: 'Cloudflare Credentials',
    keywords: 'cloudflare cf token zone dns ddns waf 凭据 域名 解析 权限'
  },
  {
    id: 'settings-notify',
    path: '/settings',
    query: { section: 'notify' },
    routeName: 'settings',
    icon: 'tabler:bell-ringing',
    labelZh: '通知渠道与 TG Bot',
    labelEn: 'Notifications & TG Bot',
    keywords: 'notify telegram bot webhook smtp dingtalk wecom bark daily report 通知 渠道 机器人 日报'
  },
  {
    id: 'settings-backup',
    path: '/settings',
    query: { section: 'backup' },
    routeName: 'settings',
    icon: 'tabler:database-export',
    labelZh: '备份与数据恢复',
    labelEn: 'Backup & Restore',
    keywords: 'backup restore export import aes-gcm dry-run 备份 恢复 导出 导入 加密'
  },
  {
    id: 'settings-audit',
    path: '/settings',
    query: { section: 'audit' },
    routeName: 'settings',
    icon: 'tabler:file-analytics',
    labelZh: '审计日志',
    labelEn: 'Audit Logs',
    keywords: 'audit log csv cloud trail events 审计 日志 导出 追踪'
  }
]

export const NAV_TREE: NavNode[] = [
  {
    id: 'overview',
    kind: 'link',
    path: '/overview',
    routeName: 'overview',
    icon: 'tabler:layout-dashboard',
    labelZh: '总览仪表盘',
    labelEn: 'Overview Dashboard',
    keywords: 'overview dashboard kpi status matrix 总览 仪表盘 首页'
  },
  {
    id: 'resources',
    kind: 'group',
    icon: 'tabler:cloud-computing',
    labelZh: '云资源管理',
    labelEn: 'Cloud Resources',
    defaultPath: '/instances',
    children: [
      {
        id: 'instances',
        path: '/instances',
        routeName: 'instances',
        icon: 'tabler:server-2',
        labelZh: '实例管理',
        labelEn: 'Instances',
        keywords: 'instances vm compute arm amd start stop reboot 实例 主机 计算',
        badgeKey: 'instances'
      },
      {
        id: 'network',
        path: '/network',
        routeName: 'network',
        icon: 'tabler:network',
        labelZh: '网络与 IP',
        labelEn: 'Network & IPs',
        keywords: 'network vcn subnet security list cidr ipv4 ipv6 reserved ip 网络 子网 安全组 公网'
      },
      {
        id: 'storage',
        path: '/storage',
        routeName: 'storage',
        icon: 'tabler:disc',
        labelZh: '块存储与卷',
        labelEn: 'Block Storage & Volumes',
        keywords: 'storage boot volume block vpu rescue disk 存储 引导卷 块存储 硬盘'
      },
      {
        id: 'resources-inventory',
        path: '/resources',
        routeName: 'resources',
        icon: 'tabler:packages',
        labelZh: '按账号盘点',
        labelEn: 'Account Inventory',
        keywords: 'resources inventory quota orphan 盘点 资源 清单 孤儿卷'
      }
    ]
  },
  {
    id: 'automation',
    kind: 'group',
    icon: 'tabler:bolt',
    labelZh: '自动化与运维',
    labelEn: 'Automation & Ops',
    defaultPath: '/hunt',
    children: [
      {
        id: 'hunt',
        path: '/hunt',
        routeName: 'hunt',
        icon: 'tabler:radar-2',
        labelZh: '抢机与升配队列',
        labelEn: 'Hunt & Resize Queue',
        keywords: 'hunt arm resize queue launch 抢机 升配 队列 守候'
      },
      {
        id: 'capacity',
        path: '/capacity',
        routeName: 'capacity',
        icon: 'tabler:activity-heartbeat',
        labelZh: '容量守候雷达',
        labelEn: 'Capacity Radar',
        keywords: 'capacity report watch probe ad 容量 监控 雷达 探测'
      },
      {
        id: 'ip-rotate',
        path: '/automation/ip-rotate',
        routeName: 'ip-rotate',
        icon: 'tabler:refresh-dot',
        labelZh: '自动换 IP 与 DDNS',
        labelEn: 'Auto IP Rotate & DDNS',
        keywords: 'ip rotate cidr ddns cloudflare ephemeral reserved 换ip 动态域名'
      },
      {
        id: 'terminal',
        path: '/terminal',
        routeName: 'terminal',
        icon: 'tabler:terminal-2',
        labelZh: 'WebSSH 与 noVNC',
        labelEn: 'WebSSH & noVNC',
        keywords: 'webssh ssh sftp novnc console rescue 终端 救砖 控制台'
      },
      {
        id: 'jobs',
        path: '/jobs',
        routeName: 'jobs',
        icon: 'tabler:list-details',
        labelZh: '后台作业日志',
        labelEn: 'Background Jobs',
        keywords: 'jobs background tasks progress logs 后台 作业 任务 日志',
        badgeKey: 'jobs'
      }
    ]
  },
  {
    id: 'accounts-cost',
    kind: 'group',
    icon: 'tabler:users-group',
    labelZh: '账号与成本',
    labelEn: 'Accounts & Cost',
    defaultPath: '/accounts',
    children: [
      {
        id: 'accounts',
        path: '/accounts',
        routeName: 'accounts',
        icon: 'tabler:key',
        labelZh: 'OCI 账号与权限',
        labelEn: 'OCI Accounts & IAM',
        keywords: 'accounts tenancy iam permissions nlb monitoring identity_domains 账号 租户 权限',
        badgeKey: 'accounts'
      },
      {
        id: 'proxies',
        path: '/proxies',
        routeName: 'proxies',
        icon: 'tabler:route-2',
        labelZh: '代理池管理',
        labelEn: 'Proxy Pool',
        keywords: 'proxy socks5 http egress isolation 代理 出口 隔离'
      },
      {
        id: 'billing',
        path: '/billing',
        routeName: 'billing',
        icon: 'tabler:chart-bar',
        labelZh: '账单与流量分析',
        labelEn: 'Billing & Traffic',
        keywords: 'billing cost usage traffic egress free tier 账单 费用 流量 免费额度'
      }
    ]
  },
  {
    id: 'api-mcp',
    kind: 'link',
    path: '/api-mcp',
    routeName: 'api-mcp',
    icon: 'tabler:plug-connected',
    labelZh: 'API / MCP 与生态',
    labelEn: 'API / MCP & Ecosystem',
    keywords: 'api v1 openapi mcp oauth 2.1 utools token stdio bridge 生态 接口'
  },
  {
    id: 'settings',
    kind: 'group',
    icon: 'tabler:settings',
    labelZh: '系统设置',
    labelEn: 'System Settings',
    defaultPath: '/settings',
    defaultQuery: { section: 'general' },
    children: SETTINGS_SECTIONS
  }
]

const VALID_SETTINGS_SECTIONS = new Set<string>(SETTINGS_SECTIONS.map(s => s.query?.section || ''))

export function normalizeSettingsSection(raw: unknown): SettingsSectionId {
  const s = String(raw ?? '').trim().toLowerCase()
  // 兼容旧版标签页名
  if (s === 'policy' || s === 'appearance' || s === 'about') return 'general'
  if (s === 'security') return 'auth'
  if (VALID_SETTINGS_SECTIONS.has(s)) return s as SettingsSectionId
  return 'general'
}

export function isLeafActive(
  leaf: NavLeafItem,
  path: string,
  query: Record<string, unknown> = {}
): boolean {
  if (leaf.path === '/settings') {
    if (path !== '/settings' && path !== '/notifications') return false
    const sec = path === '/notifications' ? 'notify' : normalizeSettingsSection(query.section)
    return leaf.query?.section === sec
  }
  return path === leaf.path || path.startsWith(`${leaf.path}/`)
}

export function findActiveNavContext(
  path: string,
  query: Record<string, unknown> = {}
): { group: NavNode | null; leaf: NavLeafItem | null; link: NavNode | null } {
  for (const node of NAV_TREE) {
    if (node.kind === 'link' && node.path) {
      if (path === node.path || path.startsWith(`${node.path}/`)) {
        return { group: null, leaf: null, link: node }
      }
    } else if (node.kind === 'group' && node.children) {
      for (const child of node.children) {
        if (isLeafActive(child, path, query)) {
          return { group: node, leaf: child, link: null }
        }
      }
    }
  }
  return { group: null, leaf: null, link: null }
}

const NETWORK_TAB_LABELS: Record<string, { zh: string; en: string }> = {
  vcn: { zh: 'VCN', en: 'VCN' },
  subnet: { zh: '子网', en: 'Subnets' },
  rules: { zh: '安全组规则', en: 'Security Rules' },
  publicIp: { zh: '公网 IP', en: 'Public IPs' },
  reservedIp: { zh: '预留 IP', en: 'Reserved IPs' },
  ipv6: { zh: 'IPv6 前缀', en: 'IPv6 Prefixes' },
  cloudflareDns: { zh: 'Cloudflare DNS', en: 'Cloudflare DNS' }
}

/**
 * 全路径可点击面包屑解析：
 * - 严格反映 左侧三级导航树 路径（含 ?section= 与 /network?tab=）
 * - 末级标记 `current: true`，上级均带可点击 `to`
 */
export function resolveBreadcrumbs(
  path: string,
  query: Record<string, unknown> = {},
  lang: 'zh-CN' | 'en' = 'zh-CN'
): BreadcrumbSegment[] {
  const isEn = lang === 'en'
  const root: BreadcrumbSegment = {
    label: 'CF-OCI',
    to: { path: '/overview' }
  }

  if (path === '/login') {
    return [{ label: isEn ? 'Sign in' : '登录', current: true }]
  }

  const ctx = findActiveNavContext(path, query)
  if (ctx.link) {
    if (ctx.link.path === '/overview') {
      return [{ label: isEn ? ctx.link.labelEn : ctx.link.labelZh, current: true }]
    }
    return [
      root,
      { label: isEn ? ctx.link.labelEn : ctx.link.labelZh, current: true }
    ]
  }

  if (ctx.group && ctx.leaf) {
    const segments: BreadcrumbSegment[] = [
      root,
      {
        label: isEn ? ctx.group.labelEn : ctx.group.labelZh,
        to: {
          path: ctx.group.defaultPath || ctx.leaf.path,
          query: ctx.group.defaultQuery
        }
      }
    ]

    const tabParam = typeof query.tab === 'string' ? query.tab : ''
    if (ctx.leaf.path === '/network' && tabParam && NETWORK_TAB_LABELS[tabParam]) {
      segments.push({
        label: isEn ? ctx.leaf.labelEn : ctx.leaf.labelZh,
        to: { path: '/network' }
      })
      segments.push({
        label: isEn ? NETWORK_TAB_LABELS[tabParam]!.en : NETWORK_TAB_LABELS[tabParam]!.zh,
        current: true
      })
    } else {
      segments.push({
        label: isEn ? ctx.leaf.labelEn : ctx.leaf.labelZh,
        current: true
      })
    }

    return segments
  }

  return [root, { label: path, current: true }]
}

/**
 * 窄屏面包屑可见性分级（保证隐藏父节点时同步隐藏其紧随的 `/` 分隔符，绝不出现孤立前导 `/`）：
 * - 'leaf': 末级当前页，始终可见
 * - 'root': 根级（idx === 0），<1024px 隐藏（连同紧随的 `/`）
 * - 'mid': 中间父级（0 < idx < length - 1），<1024px 隐藏（连同紧随的 `/`）
 */
export function breadcrumbTier(idx: number, total: number): 'root' | 'mid' | 'leaf' {
  if (idx >= total - 1) return 'leaf'
  return idx === 0 ? 'root' : 'mid'
}

/** 根据窄屏模式解析实际可见的面包屑序列及分隔符列表，便于单测验证零前导 `/` */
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

/** 根据当前路由与初始化状态解析浏览器标签页标题，登录/首次设置页绝不暴露原始 `/login` */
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
    return `${label} · CF-OCI`
  }
  const crumbs = resolveBreadcrumbs(opts.path, opts.query ?? {}, lang)
  const leaf = crumbs[crumbs.length - 1]?.label || opts.fallbackLabel || ''
  return leaf ? `${leaf} · CF-OCI` : 'CF-OCI'
}

/** ⌘K 全局命令面板静态页面与设置项索引（与 NAV_TREE 同源） */
export function buildCommandCatalog(): CommandCatalogItem[] {
  const items: CommandCatalogItem[] = []

  for (const node of NAV_TREE) {
    if (node.kind === 'link' && node.path) {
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
    } else if (node.kind === 'group' && node.children) {
      for (const child of node.children) {
        items.push({
          id: `nav:${child.id}`,
          titleZh: child.labelZh,
          titleEn: child.labelEn,
          groupZh: node.labelZh,
          groupEn: node.labelEn,
          pathZh: `${node.labelZh} / ${child.labelZh}`,
          pathEn: `${node.labelEn} / ${child.labelEn}`,
          keywords: child.keywords || '',
          icon: child.icon,
          badgeType: node.id === 'settings' ? 'setting' : 'page',
          to: { path: child.path, query: child.query }
        })
      }
    }
  }

  // 高频设置项深链（支持定位展开父折叠组并高亮字段）
  const settingShortcuts: Omit<CommandCatalogItem, 'badgeType'>[] = [
    {
      id: 'setting:delay-undo',
      titleZh: '高危操作延迟撤回秒数 (admin_action_delay_secs)',
      titleEn: 'Danger Action Undo Delay (admin_action_delay_secs)',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 常规与安全策略 / 延迟撤回',
      pathEn: 'System Settings / General & Safety Policy / Undo Delay',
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
      pathZh: '系统设置 / 常规与安全策略 / 外观',
      pathEn: 'System Settings / General & Safety Policy / Appearance',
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
      pathZh: '系统设置 / 账号安全与认证 / TOTP',
      pathEn: 'System Settings / Auth & Security / TOTP',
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
      pathZh: '系统设置 / 账号安全与认证 / 修改口令',
      pathEn: 'System Settings / Auth & Security / Password',
      keywords: 'password change tier2 verify-password 密码 口令 二次验证',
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
      pathZh: '系统设置 / 账号安全与认证 / Passkey',
      pathEn: 'System Settings / Auth & Security / Passkeys',
      keywords: 'passkey webauthn touchid faceid fido2 yubikey 通行密钥 生物识别 免密',
      icon: 'tabler:fingerprint',
      to: { path: '/settings', query: { section: 'auth', focus: 'setting-passkey' } },
      settingId: 'setting-passkey'
    },
    {
      id: 'setting:tgbot',
      titleZh: 'Telegram Bot 双向指令与每日播报',
      titleEn: 'Telegram Bot Commands & Daily Report',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 通知渠道与 TG Bot / Telegram Bot',
      pathEn: 'System Settings / Notifications & TG Bot / Telegram Bot',
      keywords: 'telegram bot polling webhook chat id daily report tgbot 机器人 日报',
      icon: 'tabler:brand-telegram',
      to: { path: '/settings', query: { section: 'notify', focus: 'setting-tgbot' } },
      settingId: 'setting-tgbot'
    },
    {
      id: 'setting:backup',
      titleZh: 'AES-256-GCM 加密备份与 Dry-Run 恢复',
      titleEn: 'AES-256-GCM Encrypted Backup & Dry-Run Restore',
      groupZh: '设置项快捷定位',
      groupEn: 'Settings Shortcuts',
      pathZh: '系统设置 / 备份与数据恢复',
      pathEn: 'System Settings / Backup & Restore',
      keywords: 'backup restore export import aes-256-gcm dry-run passphrase 备份 恢复 加密 口令',
      icon: 'tabler:database-export',
      to: { path: '/settings', query: { section: 'backup', focus: 'setting-backup-export' } },
      settingId: 'setting-backup-export'
    }
  ]

  for (const s of settingShortcuts) {
    items.push({ ...s, badgeType: 'setting' })
  }

  return items
}

/** 路由挂载后消费 focus 设置定位参数：展开折叠祖先、平滑滚动（遵守 reduced-motion）并高亮。 */
export function focusSettingTarget(settingId: string): void {
  if (typeof document === 'undefined' || !settingId) return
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
