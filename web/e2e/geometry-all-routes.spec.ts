/**
 * CFOCI Wave E 全站 28 路由/子标签 × 7 视口真实浏览器几何门禁 E2E 套件
 *
 * 彻底消灭 postmortem-qa-ui-misses.md 维度 4 的结构性盲区：
 * - 路由覆盖：28 / 28 主路由与子标签 + 实例详情 6 Tab（0 死角）
 * - 视口覆盖：1440×900、1280×800、1150×800、1024×768、768×1024、390×844、320×568（全覆盖 768–1366px 笔记本/分屏区间）
 * - 几何硬断言：
 *   1. 顶栏所有可见直接子控件两两 0px 碰撞重叠，且 0px 超出视口右边界
 *   2. 整页 0px 水平溢出、0 原生 <select>
 *   3. 主内容工具栏/表单行在桌面宽屏下控件对齐且主按钮不孤立掉行
 *   4. SectionCard 真实点击切换 aria-expanded 与内容高度收起/展开
 *   5. 全程 0 console.error、0 pageerror、0 HTTP >=400、0 外部 CDN 请求
 */
import { expect, test, type Page } from '@playwright/test'

const ADMIN_USER = 'admin'
const ADMIN_PASS = 'Wave6E2ePass#2026'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

const DESKTOP_VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1280x800', width: 1280, height: 800 },
  { name: '1150x800', width: 1150, height: 800 },
  { name: '1024x768', width: 1024, height: 768 }
] as const

const COMPACT_VIEWPORTS = [
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 }
] as const

interface RouteCase {
  id: string
  hash: string
  checkToolbar?: boolean
}

/** 全站 28 个主路由与子标签清单（100% 覆盖 postmortem 维度 4.1） */
const ALL_28_ROUTES: RouteCase[] = [
  { id: '01-workspace-grouped', hash: '/#/' },
  { id: '02-workspace-flat', hash: '/#/?view=flat' },
  { id: '03-tasks-hunt', hash: '/#/tasks?tab=hunt' },
  { id: '04-tasks-ip-rotate', hash: '/#/tasks?tab=ip-rotate' },
  { id: '05-tasks-resize', hash: '/#/tasks?tab=resize' },
  { id: '06-tasks-capacity', hash: '/#/tasks?tab=capacity', checkToolbar: true },
  { id: '07-tasks-jobs', hash: '/#/tasks?tab=jobs' },
  { id: '08-network-rules', hash: '/#/network?tab=rules', checkToolbar: true },
  { id: '09-network-public-ip', hash: '/#/network?tab=ip&ip=publicIp' },
  { id: '10-network-reserved-ip', hash: '/#/network?tab=ip&ip=reservedIp' },
  { id: '11-network-cf-dns', hash: '/#/network?tab=cloudflareDns', checkToolbar: true },
  { id: '12-network-storage', hash: '/#/network?tab=storage' },
  { id: '13-network-vcn', hash: '/#/network?tab=vcn' },
  { id: '14-network-subnet', hash: '/#/network?tab=subnet' },
  { id: '15-network-ipv6', hash: '/#/network?tab=ipv6' },
  { id: '16-accounts-list', hash: '/#/accounts?tab=accounts' },
  { id: '17-accounts-inventory', hash: '/#/accounts?tab=inventory', checkToolbar: true },
  { id: '18-accounts-traffic', hash: '/#/accounts?tab=traffic' },
  { id: '19-instances-list', hash: '/#/instances', checkToolbar: true },
  { id: '20-instances-console', hash: '/#/instances?tab=console' },
  { id: '21-api-mcp-tokens', hash: '/#/api-mcp?tab=tokens' },
  { id: '22-api-mcp-oauth', hash: '/#/api-mcp?tab=oauth' },
  { id: '23-api-mcp-guide', hash: '/#/api-mcp?tab=guide' },
  { id: '24-notifications', hash: '/#/notifications' },
  { id: '25-settings-general', hash: '/#/settings?section=general', checkToolbar: true },
  { id: '26-settings-auth', hash: '/#/settings?section=auth' },
  { id: '27-settings-integrations', hash: '/#/settings?section=integrations' },
  { id: '28-settings-maintenance', hash: '/#/settings?section=maintenance', checkToolbar: true }
]

interface TelemetryGuard {
  consoleErrors: string[]
  pageErrors: string[]
  httpErrors: string[]
  externalRequests: string[]
  reset: () => void
  assertClean: (context: string) => void
}

function attachTelemetryGuard(page: Page): TelemetryGuard {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const httpErrors: string[] = []
  const externalRequests: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err))
  })
  page.on('response', (res) => {
    if (res.status() >= 400) {
      httpErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`)
    }
  })
  page.on('request', (req) => {
    const url = req.url()
    if (!url.startsWith('http://') && !url.startsWith('https://')) return
    try {
      const host = new URL(url).hostname
      if (!LOOPBACK_HOSTS.has(host)) {
        externalRequests.push(`${req.resourceType()}: ${url}`)
      }
    } catch {
      externalRequests.push(`invalid-url: ${url}`)
    }
  })

  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    externalRequests,
    reset() {
      consoleErrors.length = 0
      pageErrors.length = 0
      httpErrors.length = 0
      externalRequests.length = 0
    },
    assertClean(context: string) {
      expect(externalRequests, `[${context}] unexpected external requests`).toEqual([])
      expect(httpErrors, `[${context}] unexpected HTTP >=400 responses`).toEqual([])
      expect(pageErrors, `[${context}] unexpected uncaught pageerror`).toEqual([])
      expect(consoleErrors, `[${context}] unexpected console.error`).toEqual([])
    }
  }
}

async function waitForAppShell(page: Page) {
  await expect(page.locator('[data-app-shell]')).toBeVisible({ timeout: 10_000 })
}

async function ensureSignedIn(page: Page) {
  await page.goto('/#/login', { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(250)
  if (!page.url().includes('/login')) return

  const setupConfirm = page.locator('#p2')
  if (await setupConfirm.isVisible().catch(() => false)) {
    await page.locator('#u').fill(ADMIN_USER)
    await page.locator('#p').fill(ADMIN_PASS)
    await setupConfirm.fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()
    const skipBtn = page.locator('.login__skip')
    await expect(skipBtn).toBeVisible({ timeout: 10_000 })
    await skipBtn.click()
    await waitForAppShell(page)
    return
  }

  const loginUser = page.locator('#u2')
  if (await loginUser.isVisible().catch(() => false)) {
    await loginUser.fill(ADMIN_USER)
    await page.locator('#p3').fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()
    await waitForAppShell(page)
  }
}

/**
 * 构建 6 账号 × 10 区域逼真高密度业务 Mock，全覆盖 28 个路由所有后端接口（0 漏 Mock 404）。
 * 严格遵循 RFC 2606 域名与 RFC 5737 示例 IP 脱敏红线。
 */
function buildHighDensityMocks() {
  const nowIso = new Date().toISOString()

  const accounts = [
    {
      id: 'geo-tyo', name: 'Tokyo Primary', alias: 'Tokyo Primary', code: 'TYO', color: 1, colorIndex: 1,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'ap-tokyo-1',
      defaultRegion: 'ap-tokyo-1', regions: ['ap-tokyo-1', 'ap-osaka-1'], subscribedRegions: ['ap-tokyo-1', 'ap-osaka-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demotyo', fingerprint: 'aa:11:bb:22', email: 'tyo@example.com',
      tier: 'free', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 1, permScore: 100,
      permissions: { ok: 23, missing: 0, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 2, remainingArmMemGb: 12, remainingAmdMicro: 1, remainingFreeDiskGb: 100,
      idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 640, monthlyEgressLimitGb: 10240,
      creatableSummary: '可建 ARM 2核/12GB · AMD 1台', resourcesAt: nowIso
    },
    {
      id: 'geo-osa', name: 'Osaka OOS', alias: 'Osaka OOS', code: 'OSK', color: 2, colorIndex: 2,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'ap-osaka-1',
      defaultRegion: 'ap-osaka-1', regions: ['ap-osaka-1', 'ap-seoul-1'], subscribedRegions: ['ap-osaka-1', 'ap-seoul-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demoosa', fingerprint: 'cc:33:dd:44', email: 'osa@example.com',
      tier: 'trial', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 0, permScore: 95,
      permissions: { ok: 22, missing: 1, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 4, remainingArmMemGb: 24, remainingAmdMicro: 2, remainingFreeDiskGb: 150,
      idleVolumeGb: 50, idleVolumeCount: 1, monthlyEgressGb: 220, monthlyEgressLimitGb: 10240,
      creatableSummary: '可建 ARM 4核/24GB · AMD 2台', resourcesAt: nowIso
    },
    {
      id: 'geo-sin', name: 'Singapore Edge', alias: 'Singapore Edge', code: 'SIN', color: 3, colorIndex: 3,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'ap-singapore-1',
      defaultRegion: 'ap-singapore-1', regions: ['ap-singapore-1', 'ap-sydney-1'], subscribedRegions: ['ap-singapore-1', 'ap-sydney-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demosin', fingerprint: 'ee:55:ff:66', email: 'sin@example.com',
      tier: 'paid', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 1, permScore: 100,
      permissions: { ok: 23, missing: 0, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 0, remainingArmMemGb: 0, remainingAmdMicro: 0, remainingFreeDiskGb: 0,
      idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 1480, monthlyEgressLimitGb: 10240,
      creatableSummary: '免费额度已用满', resourcesAt: nowIso
    },
    {
      id: 'geo-sjc', name: 'San Jose West', alias: 'San Jose West', code: 'SJC', color: 4, colorIndex: 4,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'us-sanjose-1',
      defaultRegion: 'us-sanjose-1', regions: ['us-sanjose-1', 'us-phoenix-1'], subscribedRegions: ['us-sanjose-1', 'us-phoenix-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demosjc', fingerprint: '11:22:33:44', email: 'sjc@example.com',
      tier: 'free', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 0, permScore: 90,
      permissions: { ok: 20, missing: 3, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 4, remainingArmMemGb: 24, remainingAmdMicro: 2, remainingFreeDiskGb: 200,
      idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 85, monthlyEgressLimitGb: 10240,
      creatableSummary: '可建 ARM 4核/24GB · AMD 2台', resourcesAt: nowIso
    },
    {
      id: 'geo-fra', name: 'Frankfurt Central', alias: 'Frankfurt Central', code: 'FRA', color: 5, colorIndex: 5,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'eu-frankfurt-1',
      defaultRegion: 'eu-frankfurt-1', regions: ['eu-frankfurt-1', 'eu-amsterdam-1'], subscribedRegions: ['eu-frankfurt-1', 'eu-amsterdam-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demofra', fingerprint: '55:66:77:88', email: 'fra@example.com',
      tier: 'free', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 0, permScore: 100,
      permissions: { ok: 23, missing: 0, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 2, remainingArmMemGb: 12, remainingAmdMicro: 2, remainingFreeDiskGb: 100,
      idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 310, monthlyEgressLimitGb: 10240,
      creatableSummary: '可建 ARM 2核/12GB · AMD 2台', resourcesAt: nowIso
    },
    {
      id: 'geo-lhr', name: 'London Backup', alias: 'London Backup', code: 'LHR', color: 6, colorIndex: 6,
      enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'uk-london-1',
      defaultRegion: 'uk-london-1', regions: ['uk-london-1', 'ca-toronto-1'], subscribedRegions: ['uk-london-1', 'ca-toronto-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..demolhr', fingerprint: '99:aa:bb:cc', email: 'lhr@example.com',
      tier: 'free', subscriptionRead: true, createdAt: nowIso, activeHuntCount: 0, permScore: 100,
      permissions: { ok: 23, missing: 0, unknown: 0, checkedAt: nowIso },
      remainingArmOcpu: 3, remainingArmMemGb: 18, remainingAmdMicro: 1, remainingFreeDiskGb: 150,
      idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 42, monthlyEgressLimitGb: 10240,
      creatableSummary: '可建 ARM 3核/18GB · AMD 1台', resourcesAt: nowIso
    }
  ]

  const instances = [
    {
      id: 'geo-inst-1', accountId: 'geo-tyo', accountName: 'Tokyo Primary', accountColor: 1,
      displayName: 'tyo-arm-gateway-01', region: 'ap-tokyo-1', availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1',
      lifecycleState: 'RUNNING', shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, memoryInGBs: 12,
      bootVolumeGb: 100, vpu: 10, publicIp: '203.0.113.11', privateIp: '10.0.0.11', ipv6: '2001:db8:1::11',
      monthlyEgressGb: 640, openPorts: ['22', '443', '8443'], openPortsKnown: true,
      securityListId: 'sl-tyo-1', securityListName: 'Default SL TYO', securityListIds: ['sl-tyo-1'],
      sharedSubnetInstanceCount: 2, lastError: '', timeCreated: nowIso, createdAt: nowIso
    },
    {
      id: 'geo-inst-2', accountId: 'geo-osa', accountName: 'Osaka OOS', accountColor: 2,
      displayName: 'osa-amd-relay-02', region: 'ap-osaka-1', availabilityDomain: 'xxxx:AP-OSAKA-1-AD-1',
      lifecycleState: 'STOPPED', shape: 'VM.Standard.E2.1.Micro', ocpus: 1, memoryGb: 1, memoryInGBs: 1,
      bootVolumeGb: 50, vpu: 10, publicIp: '198.51.100.22', privateIp: '10.0.1.22', ipv6: '',
      monthlyEgressGb: 220, openPorts: ['22', '80'], openPortsKnown: true,
      securityListId: 'sl-osa-1', securityListName: 'Default SL OSA', securityListIds: ['sl-osa-1'],
      sharedSubnetInstanceCount: 1, lastError: '', timeCreated: nowIso, createdAt: nowIso
    },
    {
      id: 'geo-inst-3', accountId: 'geo-sin', accountName: 'Singapore Edge', accountColor: 3,
      displayName: 'sin-arm-node-03', region: 'ap-singapore-1', availabilityDomain: 'xxxx:AP-SINGAPORE-1-AD-1',
      lifecycleState: 'RUNNING', shape: 'VM.Standard.A1.Flex', ocpus: 4, memoryGb: 24, memoryInGBs: 24,
      bootVolumeGb: 100, vpu: 20, publicIp: '192.0.2.33', privateIp: '10.0.2.33', ipv6: '',
      monthlyEgressGb: 1480, openPorts: ['443'], openPortsKnown: true,
      securityListId: 'sl-sin-1', securityListName: 'Default SL SIN', securityListIds: ['sl-sin-1'],
      sharedSubnetInstanceCount: 1, lastError: '', timeCreated: nowIso, createdAt: nowIso
    },
    {
      id: 'geo-inst-4', accountId: 'geo-fra', accountName: 'Frankfurt Central', accountColor: 5,
      displayName: 'fra-arm-worker-04', region: 'eu-frankfurt-1', availabilityDomain: 'xxxx:EU-FRANKFURT-1-AD-1',
      lifecycleState: 'RUNNING', shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, memoryInGBs: 12,
      bootVolumeGb: 100, vpu: 10, publicIp: '203.0.113.44', privateIp: '10.0.4.44', ipv6: '',
      monthlyEgressGb: 310, openPorts: ['22', '443'], openPortsKnown: true,
      securityListId: 'sl-fra-1', securityListName: 'Default SL FRA', securityListIds: ['sl-fra-1'],
      sharedSubnetInstanceCount: 1, lastError: '', timeCreated: nowIso, createdAt: nowIso
    }
  ]

  return { nowIso, accounts, instances }
}

async function installFullMocks(page: Page) {
  const { nowIso, accounts, instances } = buildHighDensityMocks()

  await page.route('**/api/workspace/summary*', r => r.fulfill({
    json: {
      accounts,
      instances,
      meta: { cached: true, syncedAt: Date.now(), cooldownRemainingSec: 0, rateLimited: false, warnings: [] }
    }
  }))
  await page.route(/\/api\/accounts(\?.*)?$/, r => r.fulfill({ json: { accounts } }))
  await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances, sync: { syncing: false, lastSyncedAt: nowIso } } }))

  // 实例详情及关联接口（支撑实例详情弹窗 6 Tab）
  await page.route(/\/api\/instances\/[^/?]+$/, r => r.fulfill({
    json: {
      instance: instances[0],
      vnics: [{
        vnicId: 'vnic-geo-1', displayName: 'Primary VNIC', isPrimary: true, subnetId: 'subnet-tyo-1',
        vcnId: 'vcn-tyo-1', publicIp: '203.0.113.11', privateIp: '10.0.0.11', macAddress: '02:00:17:00:00:01',
        ipv6: ['2001:db8:1::11'], securityListIds: ['sl-tyo-1'],
        privateIps: [{ id: 'pip-1', ipAddress: '10.0.0.11', isPrimary: true, publicIp: '203.0.113.11', publicIpLifetime: 'EPHEMERAL' }]
      }],
      warnings: []
    }
  }))
  await page.route('**/api/instances/*/metrics*', r => r.fulfill({
    json: {
      resolution: '5m',
      series: [
        { metric: 'CpuUtilization', datapoints: [{ timestamp: nowIso, value: 18 }] },
        { metric: 'MemoryUtilization', datapoints: [{ timestamp: nowIso, value: 34 }] },
        { metric: 'NetworksBytesOut', datapoints: [{ timestamp: nowIso, value: 24000 }] },
        { metric: 'NetworksBytesIn', datapoints: [{ timestamp: nowIso, value: 12000 }] }
      ]
    }
  }))
  await page.route('**/api/instances/*/traffic*', r => r.fulfill({
    json: { window: '30d', totalInBytes: 120 * 1024 ** 3, totalOutBytes: 640 * 1024 ** 3, freeQuotaBytes: 10 * 1024 ** 4, points: [] }
  }))
  await page.route('**/api/instances/*/boot-volume*', r => r.fulfill({ json: { bootVolume: { id: 'bv-1', displayName: 'tyo-boot', sizeInGbs: 100, vpusPerGb: 10, lifecycleState: 'AVAILABLE' } } }))
  await page.route('**/api/instances/*/volumes*', r => r.fulfill({ json: { attached: [], available: [] } }))
  await page.route('**/api/instances/*/history*', r => r.fulfill({ json: { entries: [] } }))
  await page.route('**/api/launch/**', r => r.fulfill({
    json: {
      presets: [],
      availabilityDomains: [{ id: 'ad-1', name: 'xxxx:AP-TOKYO-1-AD-1' }],
      shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 4, memoryInGBs: 24, ocpuOptions: { min: 1, max: 4 }, memoryOptions: { minInGBs: 1, maxInGBs: 24, maxPerOcpuInGBs: 6 } }],
      images: [{ id: 'img-1', displayName: 'Canonical-Ubuntu-24.04-aarch64', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: nowIso }]
    }
  }))
  await page.route('**/api/accounts/*/instances/*/nlb-500m*', r => r.fulfill({ json: { enabled: false, supported: true, reasons: [] } }))
  await page.route('**/api/accounts/*/instances/*/console-connections*', r => r.fulfill({ json: { connections: [], cloudShellUrl: 'https://cloud.oracle.com/?region=ap-tokyo-1' } }))

  // 网络与存储全套 Mock
  await page.route('**/api/network/security-lists*', r => r.fulfill({
    json: {
      securityLists: [{
        id: 'sl-tyo-1', displayName: 'Default Security List TYO', vcnId: 'vcn-tyo-1',
        etag: 'etag-geo-1', rulesVersion: 'rv-1', noEgress: false, allowAllRules: [],
        ingressSecurityRules: [
          { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } }, description: 'SSH' },
          { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 443, max: 443 } }, description: 'HTTPS' }
        ],
        egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0', description: 'All egress' }]
      }]
    }
  }))
  await page.route('**/api/network/rule-templates*', r => r.fulfill({
    json: {
      templates: [
        { key: 'https', label: 'HTTPS 443', description: 'Allow HTTPS', direction: 'ingress', protocol: '6', port: 443, dangerous: false },
        { key: 'ssh', label: 'SSH 22', description: 'Allow SSH', direction: 'ingress', protocol: '6', port: 22, dangerous: false }
      ]
    }
  }))
  await page.route('**/api/network/public-ips*', r => r.fulfill({
    json: {
      publicIps: [
        {
          id: 'pub-1', ipAddress: '203.0.113.11', displayName: 'tyo-ephemeral', lifetime: 'EPHEMERAL',
          lifecycleState: 'ASSIGNED', assignedEntityId: 'pip-1', privateIpId: 'pip-1',
          instanceId: 'geo-inst-1', instanceName: 'tyo-arm-gateway-01', instanceState: 'RUNNING',
          isPrimaryPrivateIp: true, privateIp: '10.0.0.11'
        },
        {
          id: 'res-1', ipAddress: '198.51.100.88', displayName: 'tyo-reserved-01', lifetime: 'RESERVED',
          lifecycleState: 'AVAILABLE', assignedEntityId: '', privateIpId: ''
        }
      ]
    }
  }))
  await page.route('**/api/network/vcns*', r => r.fulfill({
    json: {
      vcns: [{
        id: 'vcn-tyo-1', displayName: 'vcn-tyo-main', cidrBlocks: ['10.0.0.0/16'],
        ipv6CidrBlocks: ['2001:db8:1::/56'], lifecycleState: 'AVAILABLE', defaultSecurityListId: 'sl-tyo-1'
      }]
    }
  }))
  await page.route('**/api/network/subnets*', r => r.fulfill({
    json: {
      subnets: [{
        id: 'subnet-tyo-1', vcnId: 'vcn-tyo-1', displayName: 'subnet-public-01',
        cidrBlock: '10.0.0.0/24', ipv6CidrBlocks: ['2001:db8:1::/64'],
        prohibitPublicIpOnVnic: false, lifecycleState: 'AVAILABLE'
      }]
    }
  }))
  await page.route('**/api/storage/boot-volumes*', r => r.fulfill({ json: { bootVolumes: [] } }))
  await page.route('**/api/storage/volumes*', r => r.fulfill({
    json: {
      volumes: [{
        id: 'vol-geo-1', displayName: 'osa-data-vol', sizeInGBs: 50, vpusPerGB: 10,
        lifecycleState: 'AVAILABLE', availabilityDomain: 'xxxx:AP-OSAKA-1-AD-1'
      }]
    }
  }))

  // 账号资源、账单、流量、配额
  await page.route('**/api/accounts/*/resources*', r => r.fulfill({
    json: {
      accountId: 'geo-tyo',
      instances: [{ id: 'geo-inst-1', name: 'tyo-arm-gateway-01', region: 'ap-tokyo-1', shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, bootVolumeGb: 100, lifecycleState: 'RUNNING' }],
      volumes: [{ id: 'vol-geo-1', kind: 'block', displayName: 'idle-vol-01', region: 'ap-tokyo-1', availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1', sizeInGbs: 50, vpusPerGb: 10, lifecycleState: 'AVAILABLE', attachedTo: [], timeCreated: nowIso }],
      publicIps: [{ id: 'pub-1', ipAddress: '203.0.113.11', lifetime: 'RESERVED', region: 'ap-tokyo-1', lifecycleState: 'AVAILABLE', assigned: false }],
      consoleConnections: [],
      vcns: [{ id: 'vcn-tyo-1', displayName: 'vcn-tyo-main', region: 'ap-tokyo-1', cidrBlocks: ['10.0.0.0/16'], ipv6CidrBlocks: ['2001:db8:1::/56'], subnets: 1, internetGateway: { isEnabled: true } }],
      usage: { armOcpus: 2, armMemoryGb: 12, microInstances: 1, storageGb: 150 },
      freeTier: { tier: 'free', armOcpus: 4, armMemoryGb: 24, microInstances: 2, storageGb: 200, checkedAt: nowIso },
      quota: { region: 'ap-tokyo-1', items: [{ key: 'ocpu', label: 'ARM OCPU', known: true, used: 2, limit: 4, unlimited: false }] },
      fetchedAt: nowIso
    }
  }))
  await page.route('**/api/accounts/*/permissions*', r => r.fulfill({ json: { report: null } }))
  await page.route('**/api/accounts/*/regions*', r => r.fulfill({
    json: { regions: [{ regionName: 'ap-tokyo-1', isHomeRegion: true }, { regionName: 'ap-osaka-1', isHomeRegion: false }] }
  }))
  await page.route('**/api/accounts/*/compartments*', r => r.fulfill({ json: { compartments: [{ id: 'comp-root', name: 'root', isRoot: true }], partial: false } }))
  await page.route('**/api/accounts/*/password-policy*', r => r.fulfill({ json: { supported: false, reason: 'mock' } }))
  await page.route('**/api/accounts/*/iam/**', r => r.fulfill({ json: { supported: false, items: [], users: [] } }))
  await page.route('**/api/billing**', r => r.fulfill({
    json: {
      summaries: [{ accountId: 'geo-tyo', status: 'ok', thisMonth: 0, lastMonth: 0, currency: 'USD', region: 'ap-tokyo-1' }],
      totals: [{ currency: 'USD', thisMonth: 0, lastMonth: 0, accounts: 1 }],
      countedAccounts: 1, noPermissionCount: 0, notice: ''
    }
  }))
  await page.route('**/api/traffic/summary*', r => r.fulfill({
    json: {
      window: '30d', totalInBytes: 256 * 1024 ** 3, totalOutBytes: 1280 * 1024 ** 3,
      freeQuotaBytes: 10 * 1024 ** 4,
      items: [{ accountId: 'geo-tyo', instanceId: 'geo-inst-1', instanceName: 'tyo-arm-gateway-01', region: 'ap-tokyo-1', inBytes: 120 * 1024 ** 3, outBytes: 640 * 1024 ** 3 }]
    }
  }))
  await page.route('**/api/traffic/series*', r => r.fulfill({
    json: { accountId: 'geo-tyo', region: 'ap-tokyo-1', granularity: '1h', window: '24h', points: [], totalInBytes: 0, totalOutBytes: 0, peakInBps: 0, peakOutBps: 0 }
  }))

  // 抢机、容量雷达、自动化换 IP/升配、后台作业
  await page.route('**/api/hunt**', r => r.fulfill({
    json: {
      tasks: [{
        id: 'hunt-geo-1', accountId: 'geo-tyo', region: 'ap-tokyo-1', name: 'tyo-arm-hunt',
        state: 'running', targetCount: 2, succeededCount: 1, createdInstanceIds: [{ id: 'geo-inst-1', displayName: 'tyo-arm-gateway-01' }],
        attempts: 8, intervalSeconds: 60, precheckCapacity: true, shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12,
        ads: ['AD-1'], createdAt: nowIso, updatedAt: nowIso, nextAt: nowIso, expiresAt: nowIso
      }],
      limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
    }
  }))
  await page.route('**/api/capacity**', r => r.fulfill({
    json: {
      watches: [
        {
          id: 'cw-1', accountId: 'geo-tyo', region: 'ap-tokyo-1',
          availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1', availabilityDomainShort: 'AD-1',
          shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, enabled: true,
          lastStatus: 'AVAILABLE', statusText: '有容量', lastCount: 2, lastError: '',
          lastCheckedAt: nowIso, lastChangedAt: nowIso, createdAt: nowIso, updatedAt: nowIso
        },
        {
          id: 'cw-2', accountId: 'geo-sin', region: 'ap-singapore-1',
          availabilityDomain: 'xxxx:AP-SINGAPORE-1-AD-1', availabilityDomainShort: 'AD-1',
          shape: 'VM.Standard.E2.1.Micro', ocpus: 0, memoryGb: 0, enabled: false,
          lastStatus: 'OUT_OF_HOST_CAPACITY', statusText: '无余量', lastCount: 0, lastError: '',
          lastCheckedAt: nowIso, lastChangedAt: nowIso, createdAt: nowIso, updatedAt: nowIso
        }
      ],
      probeIntervalSeconds: 300
    }
  }))
  await page.route('**/api/automation/tasks**', r => r.fulfill({ json: { items: [] } }))
  await page.route('**/api/jobs**', r => r.fulfill({ json: { jobs: [] } }))

  // Cloudflare / 通知 / TG Bot / API MCP / Passkeys / Audit
  await page.route('**/api/cloudflare/status', r => r.fulfill({
    json: {
      configured: true, defaultZoneId: 'zone-1', lastCheckedAt: nowIso,
      checks: { tokenVerify: { ok: true }, zoneRead: { ok: true }, dnsRead: { ok: true }, dnsWrite: { ok: true } }
    }
  }))
  await page.route('**/api/cloudflare/zones', r => r.fulfill({
    json: { items: [{ id: 'zone-1', name: 'example.com', status: 'active' }, { id: 'zone-2', name: 'oci.example.com', status: 'active' }] }
  }))
  await page.route('**/api/cloudflare/zones/*/records*', r => r.fulfill({
    json: {
      items: [{
        id: 'rec-1', type: 'A', name: 'edge.example.com', content: '203.0.113.11',
        ttl: 1, proxied: false, modifiedOn: nowIso
      }]
    }
  }))
  await page.route('**/api/notifications/channels*', r => r.fulfill({
    json: {
      channels: [{ id: 'ch-1', kind: 'telegram', name: 'Ops Telegram', enabled: true, config: { chatId: '10001' }, events: ['hunt.succeeded'] }],
      kinds: [
        { kind: 'telegram', label: 'Telegram', fields: [{ key: 'botToken', label: 'Bot Token', required: true, secret: true }, { key: 'chatId', label: 'Chat ID', required: true }] },
        { kind: 'webhook', label: 'Webhook', fields: [{ key: 'url', label: 'URL', required: true }] }
      ]
    }
  }))
  await page.route('**/api/notifications/events*', r => r.fulfill({
    json: {
      events: [
        { key: 'hunt.succeeded', label: '抢机成功', description: '成功抢到实例时通知' },
        { key: 'capacity.available', label: '容量可用', description: '监控规格出现库存时通知' }
      ]
    }
  }))
  await page.route('**/api/tgbot/config', r => r.fulfill({
    json: {
      enabled: false, hasBotToken: false, hasWebhookSecret: false, chatIds: [],
      dailyReportEnabled: false, dailyReportHour: 9, dailyReportTimezone: 'Asia/Shanghai'
    }
  }))
  await page.route('**/api/tokens*', r => r.fulfill({
    json: {
      items: [{
        id: 'tok-1', name: 'Claude MCP Read', tokenPrefix: 'cfoci_demo', scope: 'read',
        accountIds: [], kind: 'static', createdAt: nowIso, lastUsedAt: nowIso, lastUsedIp: '203.0.113.9'
      }]
    }
  }))
  await page.route('**/api/api-mcp/info*', r => r.fulfill({
    json: {
      version: '3.0.0', restEndpoints: 42, mcpToolsCount: 24, mcpResourcesCount: 5, mcpPromptsCount: 3,
      oauthEnabled: true, tools: []
    }
  }))
  await page.route('**/api/passkeys*', r => r.fulfill({ json: { items: [] } }))
  await page.route('**/api/audit*', r => r.fulfill({
    json: {
      entries: [{
        id: 1, action: 'account.check', actorKind: 'session', accountId: 'geo-tyo',
        target: 'TYO', detail: 'Connectivity ok', ip: '192.0.2.1', result: 'ok', createdAt: nowIso
      }],
      hasMore: false
    }
  }))
  await page.route('**/api/quota*', r => r.fulfill({ json: { quotas: [] } }))
  await page.route('**/api/regions*', r => r.fulfill({ json: { regions: ['ap-tokyo-1', 'ap-osaka-1'] } }))
  await page.route('**/api/overview*', r => r.fulfill({ json: { accounts, instances, activeHunts: [], recentAudit: [] } }))
}

/** 通用 DOM 几何断言：顶栏 0px 碰撞、0px 超右边界、0px 页面横溢、0 原生 <select> */
async function assertRouteGeometry(page: Page, context: string, opts: { checkToolbar?: boolean; width: number }) {
  const result = await page.evaluate(({ checkToolbar, width }) => {
    const vw = window.innerWidth
    const docOverflow = document.documentElement.scrollWidth - vw
    const nativeSelectCount = document.querySelectorAll('select').length

    // 1. 顶栏所有可见直接子控件两两 0px 碰撞重叠且 0px 越过视口右边界
    const topBarIssues: string[] = []
    const header = document.querySelector<HTMLElement>('header.top')
    if (header) {
      const hRect = header.getBoundingClientRect()
      if (hRect.right > vw + 1) {
        topBarIssues.push(`header.top exceeds viewport: right=${Math.round(hRect.right)} > vw=${vw}`)
      }
      const children = Array.from(header.children).filter((el): el is HTMLElement => {
        if (!(el instanceof HTMLElement)) return false
        if (el.classList.contains('top__spacer')) return false
        const st = getComputedStyle(el)
        if (st.display === 'none' || st.visibility === 'hidden') return false
        const r = el.getBoundingClientRect()
        return r.width > 0.5 && r.height > 0.5
      })
      const rects = children
        .map(el => ({
          label: el.className.split(/\s+/).slice(0, 2).join('.') || el.tagName,
          rect: el.getBoundingClientRect()
        }))
        .sort((a, b) => a.rect.left - b.rect.left)

      for (const item of rects) {
        if (item.rect.right > vw + 1) {
          topBarIssues.push(`${item.label} overflows right edge: ${item.rect.right.toFixed(1)} > ${vw}`)
        }
      }
      for (let i = 0; i < rects.length - 1; i++) {
        const a = rects[i]!
        const b = rects[i + 1]!
        if (a.rect.right > b.rect.left + 1) {
          topBarIssues.push(`collision ${a.label} (right=${a.rect.right.toFixed(1)}) vs ${b.label} (left=${b.rect.left.toFixed(1)})`)
        }
      }
    }

    // 2. 桌面宽屏工具栏/表单行基线对齐与主按钮防孤立掉行断言（.cap-spec-bar 覆盖 >= 1024px 含 1150px！）
    const toolbarIssues: string[] = []
    if (checkToolbar && width >= 1024) {
      const capSpecBar = document.querySelector<HTMLElement>('.cap-spec-bar')
      if (capSpecBar) {
        const st = getComputedStyle(capSpecBar)
        if (st.display !== 'none' && st.visibility !== 'hidden') {
          const items = Array.from(capSpecBar.children).filter((el): el is HTMLElement => {
            if (!(el instanceof HTMLElement)) return false
            const cs = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 1 && r.height > 1
          })
          if (items.length >= 2) {
            const firstRect = items[0]!.getBoundingClientRect()
            const lastRect = items[items.length - 1]!.getBoundingClientRect()
            if (lastRect.top >= firstRect.bottom - 1) {
              toolbarIssues.push(`.cap-spec-bar last control dropped to row 2 (firstBottom=${firstRect.bottom.toFixed(1)}, lastTop=${lastRect.top.toFixed(1)})`)
            }
            const probeBtn = capSpecBar.querySelector<HTMLElement>('[data-probe-all-btn]')
            if (probeBtn) {
              const btnRect = probeBtn.getBoundingClientRect()
              if (btnRect.top >= firstRect.bottom - 1) {
                toolbarIssues.push(`[data-probe-all-btn] dropped to row 2 (firstBottom=${firstRect.bottom.toFixed(1)}, btnTop=${btnRect.top.toFixed(1)})`)
              }
            }
          }
        }
      }
    }
    if (checkToolbar && width >= 1280) {
      const selectors = ['.page-head .head-actions', '.probe', '.audit-filters']
      for (const sel of selectors) {
        const container = document.querySelector<HTMLElement>(sel)
        if (!container) continue
        const st = getComputedStyle(container)
        if (st.display === 'none' || st.visibility === 'hidden') continue
        const items = Array.from(container.children).filter((el): el is HTMLElement => {
          if (!(el instanceof HTMLElement)) return false
          const cs = getComputedStyle(el)
          const r = el.getBoundingClientRect()
          return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 1 && r.height > 1
        })
        if (items.length < 2) continue
        const last = items[items.length - 1]!
        const first = items[0]!
        const firstBottom = first.getBoundingClientRect().bottom
        const lastTop = last.getBoundingClientRect().top
        // 若最后一个控件整体掉到了首项底线之下，说明发生了孤立掉行
        if (lastTop >= firstBottom - 1) {
          toolbarIssues.push(`${sel} last control dropped to row 2 (firstBottom=${firstBottom.toFixed(1)}, lastTop=${lastTop.toFixed(1)})`)
        }
      }
    }

    // 3. 列表/卡片行通用右裁检测（不再放过 overflow: hidden 静默截断行尾操作按钮；
    //    若行位于显式横向滚动表容器 overflow-x: auto|scroll 内，则校验滚动容器本身不越界撑破卡片/视口）
    const clipIssues: string[] = []
    const rowContainers = Array.from(document.querySelectorAll<HTMLElement>(
      '.cap-watch-row, .cap-ad-row, .cap-reg-card, .table-row, .watch'
    ))
    const checkedScrollHosts = new Set<HTMLElement>()
    for (const row of rowContainers) {
      if (row.closest('[inert]')) continue
      const rowCs = getComputedStyle(row)
      if (rowCs.display === 'none' || rowCs.visibility === 'hidden') continue
      const rowRect = row.getBoundingClientRect()
      if (rowRect.width < 2 || rowRect.height < 2) continue

      // 检查是否位于显式横向滚动容器内（如 .inst-table / .table-scroll）
      let scrollHost: HTMLElement | null = null
      let cur: HTMLElement | null = row.parentElement
      while (cur && cur !== document.body) {
        const ccs = getComputedStyle(cur)
        if (['auto', 'scroll'].includes(ccs.overflowX)) {
          scrollHost = cur
          break
        }
        cur = cur.parentElement
      }

      if (scrollHost) {
        if (!checkedScrollHosts.has(scrollHost)) {
          checkedScrollHosts.add(scrollHost)
          const sr = scrollHost.getBoundingClientRect()
          const card = scrollHost.closest<HTMLElement>('.card, .sec')
          const boundRight = card ? Math.min(card.getBoundingClientRect().right, vw) : vw
          if (sr.right > boundRight + 1.5) {
            clipIssues.push(`scroll table "${scrollHost.className.slice(0, 24)}" bleeds outside container (${sr.right.toFixed(1)} > ${boundRight.toFixed(1)})`)
          }
        }
        continue
      }

      // 非横向滚动容器：找到最近一层存在水平裁剪的祖先容器（含行自身），取最严格边界
      let clipLeft = rowRect.left
      let clipRight = rowRect.right
      cur = row.parentElement
      while (cur && cur !== document.body) {
        const ccs = getComputedStyle(cur)
        if (['hidden', 'clip'].includes(ccs.overflowX)) {
          const cr = cur.getBoundingClientRect()
          if (cr.width > 0) {
            clipLeft = Math.max(clipLeft, cr.left)
            clipRight = Math.min(clipRight, cr.right)
          }
        }
        cur = cur.parentElement
      }
      clipRight = Math.min(clipRight, vw)

      const controls = Array.from(row.querySelectorAll<HTMLElement>('button, a'))
      for (const ctrl of controls) {
        if (ctrl.closest('[inert]')) continue
        const ccs = getComputedStyle(ctrl)
        if (ccs.display === 'none' || ccs.visibility === 'hidden') continue
        const cr = ctrl.getBoundingClientRect()
        if (cr.width < 1 || cr.height < 1) continue
        if (cr.right > clipRight + 1) {
          const txt = (ctrl.textContent || ctrl.getAttribute('aria-label') || ctrl.tagName).trim().slice(0, 24)
          clipIssues.push(`row control "${txt}" clipped on right (${cr.right.toFixed(1)} > ${clipRight.toFixed(1)})`)
        }
        if (cr.left < clipLeft - 1) {
          const txt = (ctrl.textContent || ctrl.getAttribute('aria-label') || ctrl.tagName).trim().slice(0, 24)
          clipIssues.push(`row control "${txt}" clipped on left (${cr.left.toFixed(1)} < ${clipLeft.toFixed(1)})`)
        }
      }
    }

    return { docOverflow, nativeSelectCount, topBarIssues, toolbarIssues, clipIssues }
  }, { checkToolbar: Boolean(opts.checkToolbar), width: opts.width })

  expect(result.nativeSelectCount, `[${context}] found native <select>`).toBe(0)
  expect(result.docOverflow, `[${context}] horizontal overflow ${result.docOverflow}px`).toBeLessThanOrEqual(1)
  expect(result.topBarIssues, `[${context}] TopBar geometry issues`).toEqual([])
  expect(result.toolbarIssues, `[${context}] Toolbar/Form drop-line issues`).toEqual([])
  expect(result.clipIssues, `[${context}] Row button clipping issues`).toEqual([])
}

test.describe.serial('CFOCI Wave E: 全站 28 路由 × 7 视口真实几何与折叠门禁', () => {
  test('E-1: 28 路由 × 4 桌面高频视口（1440 / 1280 / 1150 / 1024）顶栏零碰撞、表单零掉行、零 404', async ({ page }) => {
    test.setTimeout(180_000)
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await installFullMocks(page)
    await ensureSignedIn(page)

    for (const vp of DESKTOP_VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      for (const rc of ALL_28_ROUTES) {
        const ctx = `${vp.name} ${rc.id} (${rc.hash})`
        await page.goto(rc.hash, { waitUntil: 'domcontentloaded' })
        await waitForAppShell(page)
        await page.waitForTimeout(120)
        await expect(page.locator('body')).not.toContainText(/404|Not Found/i)
        await assertRouteGeometry(page, ctx, { checkToolbar: rc.checkToolbar, width: vp.width })
      }
    }

    guard.assertClean('geometry-28-routes-4-desktop-viewports')
  })

  test('E-2: 28 路由 × 3 窄屏/移动视口（768 / 390 / 320）顶栏零碰撞、零横向溢出、零 404', async ({ page }) => {
    test.setTimeout(180_000)
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await installFullMocks(page)
    await ensureSignedIn(page)

    for (const vp of COMPACT_VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      for (const rc of ALL_28_ROUTES) {
        const ctx = `${vp.name} ${rc.id} (${rc.hash})`
        await page.goto(rc.hash, { waitUntil: 'domcontentloaded' })
        await waitForAppShell(page)
        await page.waitForTimeout(120)
        await expect(page.locator('body')).not.toContainText(/404|Not Found/i)
        await assertRouteGeometry(page, ctx, { width: vp.width })
      }
    }

    guard.assertClean('geometry-28-routes-3-compact-viewports')
  })

  test('E-3: SectionCard 真实点击平滑折叠（aria-expanded + 高度收起）与实例详情 6 Tab 全覆盖', async ({ page }) => {
    test.setTimeout(90_000)
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await installFullMocks(page)
    await ensureSignedIn(page)

    // 1. 抽查多个典型页面验证 SectionCard 真实点击折叠与展开
    const collapseSampleRoutes = [
      '/#/network?tab=rules',
      '/#/accounts?tab=inventory',
      '/#/api-mcp?tab=tokens',
      '/#/settings?section=general'
    ]
    for (const hash of collapseSampleRoutes) {
      await page.goto(hash, { waitUntil: 'domcontentloaded' })
      await waitForAppShell(page)
      const firstOpen = page.locator('[data-section-toggle][aria-expanded="true"]').first()
      await expect(firstOpen, `${hash} should have an expanded collapsible SectionCard`).toBeVisible({ timeout: 10_000 })

      const bodyId = await firstOpen.getAttribute('aria-controls')
      expect(bodyId).toBeTruthy()
      const toggle = page.locator(`[data-section-toggle][aria-controls="${bodyId}"]`)
      const foldBody = page.locator(`#${bodyId}`)
      const openHeight = (await foldBody.boundingBox())?.height ?? 0
      expect(openHeight, `${hash} expanded SectionCard height`).toBeGreaterThan(10)

      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await page.waitForTimeout(260)
      const collapsedHeight = (await foldBody.boundingBox())?.height ?? 0
      expect(collapsedHeight, `${hash} collapsed SectionCard height should approach 0`).toBeLessThanOrEqual(2)

      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await page.waitForTimeout(260)
      const reopenedHeight = (await foldBody.boundingBox())?.height ?? 0
      expect(reopenedHeight, `${hash} reopened SectionCard height`).toBeGreaterThan(10)
    }

    // 2. 实例详情弹窗 6 Tab 全巡检（overview / network / storage / metrics / console / history）
    await page.goto('/#/instances', { waitUntil: 'domcontentloaded' })
    await waitForAppShell(page)
    await page.locator('button.name', { hasText: 'tyo-arm-gateway-01' }).first().click()
    const dialog = page.locator('.modal-panel[role="dialog"]')
    await expect(dialog).toBeVisible({ timeout: 10_000 })

    const tabBtns = dialog.locator('.tabs [role="tab"], .tabs button')
    const tabCount = await tabBtns.count()
    expect(tabCount).toBeGreaterThanOrEqual(5)
    for (let i = 0; i < tabCount; i++) {
      await tabBtns.nth(i).click()
      await page.waitForTimeout(120)
      const selectCount = await dialog.locator('select').count()
      expect(selectCount, `Instance detail tab #${i} must have 0 native <select>`).toBe(0)
    }

    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)

    guard.assertClean('section-card-collapse-and-instance-drawer-tabs')
  })
})
