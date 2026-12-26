import { expect, test, type Page } from '@playwright/test'

const ADMIN_USER = 'admin'
const ADMIN_PASS = 'Wave6E2ePass#2026'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

interface TelemetryGuard {
  consoleErrors: string[]
  pageErrors: string[]
  externalRequests: string[]
  reset: () => void
  assertClean: (context: string) => void
}

function attachTelemetryGuard(page: Page): TelemetryGuard {
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const externalRequests: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text())
    }
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message || String(err))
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
    externalRequests,
    reset() {
      consoleErrors.length = 0
      pageErrors.length = 0
      externalRequests.length = 0
    },
    assertClean(context: string) {
      expect(externalRequests, `[${context}] unexpected external CDN/font requests`).toEqual([])
      expect(pageErrors, `[${context}] unexpected uncaught pageerror`).toEqual([])
      expect(consoleErrors, `[${context}] unexpected console.error`).toEqual([])
    }
  }
}

async function setTheme(page: Page, target: 'light' | 'dark') {
  const desktopToggle = page.locator('[data-theme-toggle]')
  const useMobileMenu = !(await desktopToggle.isVisible().catch(() => false))
  if (useMobileMenu) {
    await page.locator('.top__avatar').click()
    const mobileToggle = page.locator('[data-mobile-theme-toggle]')
    await expect(mobileToggle).toBeVisible()
    for (let i = 0; i < 4; i++) {
      const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
      if ((target === 'dark' && isDark) || (target === 'light' && !isDark)) break
      await mobileToggle.click()
    }
    await page.keyboard.press('Escape')
  } else {
    await expect(desktopToggle).toBeVisible()
    for (let i = 0; i < 4; i++) {
      const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
      if ((target === 'dark' && isDark) || (target === 'light' && !isDark)) break
      await desktopToggle.click()
    }
  }
  const finalDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  expect(finalDark).toBe(target === 'dark')
}

async function waitForAppShell(page: Page) {
  await expect(page.locator('[data-app-shell]')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-theme-toggle]')).toBeVisible({ timeout: 10_000 })
}

async function ensureSignedIn(page: Page) {
  await page.goto('/#/login', { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(300)
  if (!page.url().includes('/login')) return

  const setupConfirm = page.locator('#p2')
  if (await setupConfirm.isVisible().catch(() => false)) {
    await page.locator('#u').fill(ADMIN_USER)
    await page.locator('#p').fill(ADMIN_PASS)
    await setupConfirm.fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()

    // 首次设置后可能进入 TOTP 绑定引导，点击跳过进入工作台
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

test.describe.serial('CFOCI Wave 6 E2E Smoke Suite', () => {
  test('1. 首次初始化（Setup）→ 刷新持久化 → 退出重登，全程零外链与零报错', async ({ page }) => {
    const guard = attachTelemetryGuard(page)

    await page.goto('/', { waitUntil: 'networkidle' })
    await page.waitForURL('**/login', { timeout: 10_000 })

    // Setup 首次初始化管理员
    await expect(page.locator('#p2')).toBeVisible()
    await page.locator('#u').fill(ADMIN_USER)
    await page.locator('#p').fill(ADMIN_PASS)
    await page.locator('#p2').fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()

    const totp = page.getByRole('radio', { name: /TOTP/ })
    const passkey = page.getByRole('radio', { name: /Passkey/ })
    await expect(totp).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('.login__uri')).toHaveAttribute('href', /^otpauth:/)
    await passkey.click()
    await expect(page.locator('.login__form fieldset[disabled][inert] button')).toBeDisabled()
    await expect(page.locator('[data-lock-reason]')).toContainText('localhost')
    await totp.click()
    await expect(page.locator('#totp-code')).toBeVisible()

    // 跳过绑定进入控制台（v3 默认落地账号优先工作台 /）
    const skipBtn = page.locator('.login__skip')
    await expect(skipBtn).toBeVisible({ timeout: 10_000 })
    await skipBtn.click()
    await waitForAppShell(page)

    // 刷新持久化校验
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page).toHaveURL(/#\/($|overview)/)
    await expect(page.locator('[data-theme-toggle]')).toBeVisible()

    // 退出登录
    await page.locator('.top__avatar').click()
    await page.locator('.top__pop-row--danger').click()
    await page.waitForURL('**/login', { timeout: 10_000 })
    await expect(page.locator('#u2')).toBeVisible()

    await expect(page.getByRole('status').filter({ hasText: /尚未绑定 Passkey|No Passkey bound yet/ })).toBeVisible()
    await expect(page.locator('.login__passkey')).toHaveCount(0)

    // 重新登录
    await page.locator('#u2').fill(ADMIN_USER)
    await page.locator('#p3').fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()
    await waitForAppShell(page)
    await expect(page.locator('.top__avatar')).toBeVisible()

    guard.assertClean('setup-persist-relogin')
  })

  test('2. 多视口（1440×900 / 390×844 / 320×568）× 浅/深主题零水平溢出与 Dark Reader 官方协议', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await ensureSignedIn(page)

    const viewports = [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
      { width: 320, height: 568 }
    ]

    for (const vp of viewports) {
      await page.setViewportSize(vp)
      for (const theme of ['light', 'dark'] as const) {
        await setTheme(page, theme)
        await page.waitForTimeout(80)

        const metrics = await page.evaluate(() => {
          const locks = document.querySelectorAll('meta[name="darkreader-lock"]').length
          const colorScheme = document.querySelector('meta[name="color-scheme"]')?.getAttribute('content') ?? ''
          const scrollWidth = document.documentElement.scrollWidth
          const innerWidth = window.innerWidth
          return { locks, colorScheme, scrollWidth, innerWidth }
        })

        expect(
          metrics.locks,
          `viewport ${vp.width}x${vp.height} ${theme} darkreader-lock count`
        ).toBe(theme === 'dark' ? 1 : 0)
        expect(metrics.colorScheme).toBe(theme)
        expect(
          metrics.scrollWidth,
          `viewport ${vp.width}x${vp.height} ${theme} horizontal overflow`
        ).toBeLessThanOrEqual(metrics.innerWidth)
      }
    }

    // 恢复桌面视口与浅色便于后续断言
    await page.setViewportSize({ width: 1440, height: 900 })
    await setTheme(page, 'light')
    guard.assertClean('responsive-theme-darkreader')
  })

  test('3. ⌘K Command Palette 零动画瞬开瞬关并支持检索跳转', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    // 触发 ⌘K / Ctrl+K 打开命令面板
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    const backdrop = page.locator('[data-command-palette]')
    const dialog = page.locator('[data-command-palette-dialog]')
    await expect(backdrop).toBeVisible()
    await expect(dialog).toBeVisible()

    // 验证零 CSS transition / animation（emil-design-eng: No animation. Ever.）
    const animState = await page.evaluate(() => {
      const b = document.querySelector('[data-command-palette]')
      const d = document.querySelector('[data-command-palette-dialog]')
      const bs = b ? getComputedStyle(b) : null
      const ds = d ? getComputedStyle(d) : null
      return {
        backdropAnim: bs?.animationName ?? '',
        backdropTrans: bs?.transitionDuration ?? '',
        dialogAnim: ds?.animationName ?? '',
        dialogTrans: ds?.transitionDuration ?? ''
      }
    })
    expect(animState.backdropAnim).toBe('none')
    expect(animState.backdropTrans).toBe('0s')
    expect(animState.dialogAnim).toBe('none')
    expect(animState.dialogTrans).toBe('0s')

    // 按 Escape 零延迟瞬关
    await page.keyboard.press('Escape')
    await expect(backdrop).toHaveCount(0)

    // 再次打开并检索跳转至 API 与 MCP 页面
    await page.locator('.top__search').click()
    const input = dialog.locator('input[type="text"]')
    await expect(input).toBeVisible()
    await input.fill('MCP')
    const firstOption = dialog.locator('[role="option"]').first()
    await expect(firstOption).toContainText(/MCP/i)
    await firstOption.click()
    await page.waitForURL('**/api-mcp', { timeout: 10_000 })

    guard.assertClean('command-palette')
  })

  test('4. TG Bot Webhook 强依赖锁定（含注册 Webhook 的 fieldset[disabled][inert]）与 Passkey 裸 IP 折叠门禁', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    // 检查 TG Bot 仅暴露 Workers 原生 Webhook 模式（无 Long-Polling 开关），且未配 Token 时启用交互控制、注册 Webhook 与日报区块均存在真实 fieldset[disabled][inert]
    await page.goto('/#/settings?section=notify', { waitUntil: 'domcontentloaded' })
    const tgSection = page.locator('[data-setting-id="setting-tgbot"]')
    await expect(tgSection).toBeVisible()
    await expect(tgSection).not.toContainText('Long-Polling')
    await expect(tgSection.locator('#tg-webhook-url')).toHaveValue(/\/api\/tgbot\/webhook$/)
    await expect(tgSection.locator('[data-tgbot-register-guard]')).toBeVisible()
    const lockedFieldsets = tgSection.locator('[data-locked="true"] fieldset[disabled][inert]')
    await expect(lockedFieldsets.first()).toBeVisible()

    const focusCheck = await page.evaluate(() => {
      const fieldsets = Array.from(
        document.querySelectorAll('[data-setting-id="setting-tgbot"] [data-locked="true"] fieldset[disabled][inert]')
      )
      let inspected = 0
      let focusedCount = 0
      for (const fs of fieldsets) {
        const controls = Array.from(fs.querySelectorAll<HTMLElement>('button, input, select, textarea'))
        for (const el of controls) {
          inspected += 1
          el.focus()
          if (document.activeElement === el) focusedCount += 1
        }
      }
      return { fieldsetCount: fieldsets.length, inspected, focusedCount }
    })
    expect(focusCheck.fieldsetCount).toBeGreaterThanOrEqual(3)
    expect(focusCheck.inspected).toBeGreaterThanOrEqual(3)
    expect(focusCheck.focusedCount).toBe(0)

    // 检查 Passkey 在 127.0.0.1 裸 IP 下的折叠门禁锁定（阻止展开）
    await page.goto('/#/settings?section=auth', { waitUntil: 'domcontentloaded' })
    const passkeySection = page.locator('section[data-setting-id="setting-passkey"]')
    await expect(passkeySection).toBeVisible()
    await expect(passkeySection).toHaveAttribute('data-locked', 'true')
    const passkeyTrigger = passkeySection.locator('h2 button')
    await expect(passkeyTrigger).toHaveAttribute('aria-disabled', 'true')
    await expect(passkeyTrigger).toHaveAttribute('aria-expanded', 'false')
    await passkeyTrigger.click({ force: true })
    await expect(passkeyTrigger).toHaveAttribute('aria-expanded', 'false')

    guard.assertClean('tgbot-webhook-lock-and-passkey-gate')
  })

  test('5. Cloud Shell 与控制台救砖页 + Hunt / IpRotate 安全模板复用与一键重置', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    // 5a. 验证 /#/terminal 重定向保留 tab=console，且 v3 精简左侧 5 项单轴导航
    await page.goto('/#/terminal', { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveURL(/#\/instances\?tab=console/)
    await expect(page.locator('.side__item:not(.side__collapse-btn):visible')).toHaveCount(5)
    await expect(page.locator('h1.page-title')).toContainText(/Cloud Shell/, { timeout: 10_000 })
    const lockedConsole = page.locator('.page [data-locked="true"] fieldset[disabled][inert]').first()
    await expect(lockedConsole).toBeVisible()

    // 5b. 验证 0 账号状态下 Hunt 页「新建任务」受 LockedControlGuard 守卫，接入账号后可进入安全模板复用与一键重置
    await page.goto('/#/hunt', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('header.page-head').locator('..')).toContainText(/60/)
    await expect(page.locator('[data-hunt-new-guard][data-locked="true"] fieldset[disabled][inert]')).toBeVisible()

    await page.route('**/api/accounts', r => r.fulfill({
      json: {
        accounts: [{
          id: 'demo-tpl', alias: 'Demo Tokyo', code: 'TYO', colorIndex: 1, enabled: true, status: 'ok',
          defaultRegion: 'ap-tokyo-1', subscribedRegions: ['ap-tokyo-1'],
          tenancyOcid: 'ocid1.tenancy.oc1..demo', fingerprint: 'aa:bb', createdAt: new Date().toISOString()
        }]
      }
    }))
    await page.route('**/api/launch/**', r => r.fulfill({
      json: {
        presets: [], shapes: [], availabilityDomains: [{ id: 'ad-1', name: 'AD-1' }],
        images: [{ id: 'img-1', displayName: 'Ubuntu', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04' }]
      }
    }))
    await page.route('**/api/network/**', r => r.fulfill({
      json: { subnets: [], vcns: [], securityLists: [], templates: [] }
    }))
    await page.route('**/api/quota**', r => r.fulfill({ json: { quotas: [] } }))

    await page.evaluate(() => {
      localStorage.setItem('cfoci_tpl_v1:create_instance', JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        data: {
          shape: 'VM.Standard.A1.Flex',
          ocpu: 2,
          memGb: 12,
          bootGb: 60,
          huntIntervalSeconds: 30,
          sshKey: 'should-be-scrubbed',
          cloudInit: 'should-be-scrubbed'
        }
      }))
    })
    await page.reload({ waitUntil: 'domcontentloaded' })

    // 打开「新建任务」抽屉，验证顶部安全模板提示条与一键重置
    const newHuntBtn = page.locator('header.page-head button.btn--primary').first()
    await expect(newHuntBtn).toBeVisible()
    await newHuntBtn.click()

    await expect(page.locator('[data-template-banner]')).toBeVisible()
    await page.locator('[data-template-reset]').click()
    await expect(page.locator('[data-template-banner]')).toHaveCount(0)

    const afterReset = await page.evaluate(() => localStorage.getItem('cfoci_tpl_v1:create_instance'))
    expect(afterReset).toBeNull()

    await page.keyboard.press('Escape')
    await page.unroute('**/api/accounts')
    await page.unroute('**/api/launch/**')
    await page.unroute('**/api/network/**')
    await page.unroute('**/api/quota**')
    guard.assertClean('cloudshell-and-form-template-reuse')
  })

  test('兼容深链、低频折叠与任务胶囊', async ({ page }) => {
    await ensureSignedIn(page)
    for (const [from, dest] of Object.entries({
      storage: 'network?tab=storage', resources: 'accounts?tab=inventory', billing: 'accounts?tab=traffic',
      capacity: 'hunt?tab=capacity', 'automation/ip-rotate': 'hunt?tab=ip-rotate',
      notifications: 'notifications', jobs: 'settings?section=maintenance'
    })) {
      await page.goto('/#/' + from)
      await expect.poll(() => page.url().split('#/')[1]?.split('&')[0]).toBe(dest)
      if (from === 'billing') await expect(page.locator('#body-oracle-usage')).toHaveAttribute('inert', '')
      if (from === 'jobs') await expect(page.locator('#body-cloud-audit')).toHaveAttribute('inert', '')
    }
    await page.goto('/#/network')
    await expect(page.locator('#body-network-structure')).toHaveAttribute('inert', '')
    for (const tab of ['vcn', 'subnet', 'ipv6']) {
      await page.goto('/#/network?tab=' + tab)
      await expect(page.locator('#body-network-structure [aria-checked=true]')).toHaveCount(1)
    }
    await page.getByRole('button', { name: /后台作业|Background jobs/ }).first().click()
    await expect(page.locator('.modal-panel')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-app-shell]')).not.toHaveAttribute('inert', '')
  })

  test('6. /api-mcp 页面正常加载且 KPI 卡片零报错', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    await page.goto('/#/api-mcp', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('h1.page-title')).toContainText(/MCP|API/, { timeout: 10_000 })
    // 校验 4 张 KPI 卡片正常渲染且零 error alert
    await expect(page.locator('[role="alert"]')).toHaveCount(0)
    const kpiCards = page.locator('.page article.card')
    await expect(kpiCards).toHaveCount(4)
    await expect(page.locator('.page')).toContainText('OpenAPI 3.1 JSON')
    await expect(page.locator('.page')).toContainText('Streamable HTTP /mcp')
    await expect(page.locator('.page')).toContainText('OAuth 2.1 PKCE S256')

    const trigger = page.locator('header button.btn--primary').first()
    const drawer = page.locator('.modal-panel[role="dialog"]')
    await trigger.click()
    await page.locator('#token-name').fill('demo-read')
    await drawer.locator('[type="submit"]').click()
    await expect(page.locator('#issue-password')).toBeFocused()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()

    for (const name of ['demo-inline', 'demo-session']) {
      await trigger.click()
      await page.locator('#token-name').fill(name)
      await drawer.locator('[type="submit"]').click()
      await expect(page.locator('#issue-review')).toContainText(name)
      if (name === 'demo-inline') {
        await drawer.locator('footer [type="button"]').click()
        await expect(page.locator('#token-name')).toHaveValue(name)
        await drawer.locator('[type="submit"]').click()
        await page.locator('#issue-password').fill(ADMIN_PASS)
      } else {
        await expect(page.locator('#issue-password')).toHaveCount(0)
      }
      const issued = page.waitForResponse(r => r.url().endsWith('/api/tokens') && r.request().method() === 'POST')
      await drawer.locator('[type="submit"]').click()
      expect((await issued).status()).toBe(201)
      await expect(drawer).toHaveCount(0)
      await expect(page.locator('code.select-all')).toBeVisible()
    }

    guard.assertClean('api-mcp-page')
  })

  test('7. 窄屏 Webhook 与审计摘要、桌面长列表吸顶', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await ensureSignedIn(page)
    await page.route('**/api/audit?*', route => route.fulfill({ json: {
      entries: Array.from({ length: 35 }, (_, id) => ({
        id: id + 1, action: 'login', actorKind: 'session', result: 'ok',
        detail: 'demo'.repeat(20), createdAt: new Date().toISOString()
      })), hasMore: false
    } }))
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 })
      await page.goto('/#/settings?section=notify')
      const register = page.locator('[data-tgbot-register-guard] fieldset button')
      await expect(register).toBeVisible()
      expect(await register.evaluate(el => el.getBoundingClientRect().top >= el.previousElementSibling!.getBoundingClientRect().bottom)).toBe(true)
      for (const selector of ['.top__menu', '.top__search', '.top__filter-btn', '.top__avatar']) {
        const target = page.locator(selector)
        await expect(target).toBeVisible()
        expect(await target.evaluate(el => {
          const rect = el.getBoundingClientRect()
          return [-21, 21].every(dx => [-21, 21].every(dy =>
            el.contains(document.elementFromPoint(rect.x + rect.width / 2 + dx, rect.y + rect.height / 2 + dy))))
        })).toBe(true)
      }
      await page.locator('.top__avatar').click()
      const mobileThemeRow = page.locator('[data-mobile-theme-toggle]')
      await expect(mobileThemeRow).toBeVisible()
      await expect
        .poll(async () => (await mobileThemeRow.boundingBox())?.height ?? 0)
        .toBeGreaterThanOrEqual(44)
      await page.keyboard.press('Escape')
      await page.goto('/#/settings?section=audit')
      await expect(page.locator('li time[datetime]')).toHaveCount(35)
      await expect(page.locator('.cols-audit.head')).toBeHidden()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    const header = page.locator('.cols-audit.head')
    await expect(header).toBeVisible()
    const scroll = header.locator('xpath=../..')
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    expect(await scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
    await expect.poll(() => header.evaluate(el =>
      Math.abs(el.getBoundingClientRect().top - el.parentElement!.parentElement!.getBoundingClientRect().top)
    )).toBeLessThan(2)
    guard.assertClean('responsive-settings')
  })
})

test('添加账号弹窗、私钥拖入与选取、Token 向导、通知门禁', async ({ page }, testInfo) => {
  const guard = attachTelemetryGuard(page)
  await ensureSignedIn(page)
  const screens = [[1440, 900], [390, 844], [320, 568]] as const
  for (const [width, height] of screens) {
    await page.setViewportSize({ width, height })
    for (const theme of ['light', 'dark'] as const) {
      await page.goto('/#/accounts')
      await setTheme(page, theme)
      await page.locator('header.page-head .btn--primary').click()
      const modal = page.locator('.modal-panel')
      await expect(modal).toBeVisible()
      const box = (await modal.boundingBox())!
      expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThan(2)
      await page.screenshot({ animations: 'disabled', path: testInfo.outputPath(`modal-${width}-${theme}.png`) })
      await expect(page.getByRole('dialog')).toHaveCount(1)
      expect(await modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      const zone = modal.locator('.dropzone')
      const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MAA=', '-----END ' + 'PRIVATE KEY-----'].join('\n')
      const transfer = await page.evaluateHandle(text => {
        const dt = new DataTransfer()
        dt.items.add(new File([text], 'demo.pem'))
        return dt
      }, pem)
      await zone.dispatchEvent('dragenter', { dataTransfer: transfer })
      await expect(zone).toHaveClass(/hovering/)
      await zone.dispatchEvent('drop', { dataTransfer: transfer })
      await expect(zone).toContainText('demo.pem')
      await zone.locator('button.btn').click()
      await zone.locator('[type=file]').setInputFiles({ name: 'demo.key', mimeType: 'text/plain', buffer: Buffer.from(pem) })
      await expect(zone).toContainText('demo.key')
      await zone.locator('[type=file]').setInputFiles({ name: 'locked.txt', mimeType: 'text/plain', buffer: Buffer.from('Proc-Type: 4,ENCRYPTED') })
      await expect(zone.locator('.is-err')).toContainText(/passphrase|口令/)
      await expect(zone.locator('textarea')).toHaveValue('')
      await page.keyboard.press('Escape')
      await expect(modal).toHaveCount(0)
      await page.goto('/#/settings?section=cloudflare')
      const wizard = page.locator('[data-token-wizard]')
      await expect(wizard).toHaveAttribute('href', /permissionGroupKeys=/)
      await wizard.scrollIntoViewIfNeeded()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({ animations: 'disabled', path: testInfo.outputPath(`wizard-${width}-${theme}.png`) })
      await page.goto('/#/settings?section=notify')
      await page.getByRole('button', { name: /添加渠道|Add Channel/i }).first().click()
      await expect(page.locator('.form [data-locked=true] fieldset[inert]').first()).toBeVisible()
      await page.locator('#cname').scrollIntoViewIfNeeded()
      await page.screenshot({ animations: 'disabled', path: testInfo.outputPath(`notify-${width}-${theme}.png`) })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.locator('#cname').fill('Demo')
      await page.locator('#cfg-token').fill('demo_token_placeholder')
      await page.locator('#cfg-chatId').fill('123')
      await expect(page.locator('.form [data-locked=true]')).toHaveCount(0)
    }
  }
  guard.assertClean('live-polish')
})

test('旧版主题、语言和隐私偏好迁移后以新键为准', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cf-oci-theme', 'dark')
    localStorage.setItem('ocicore.locale', 'zh-CN')
    localStorage.setItem('oci.privacy', 'off')
    localStorage.setItem('cf_oci_density', 'compact')
  })
  await page.goto('/#/login')
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  expect(await page.evaluate(() =>
    ['theme', 'locale', 'privacy', 'density'].map(key => localStorage.getItem('cfoci-' + key))
  )).toEqual(['dark', 'zh-CN', 'off', 'compact'])
  await page.evaluate(() => localStorage.setItem('cfoci-theme', 'light'))
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
})

test('模拟账号与实例验证徽标、宽详情、二次确认焦点与低频区', async ({ page }) => {
  const guard = attachTelemetryGuard(page)
  const account = {
    id: 'demo', alias: 'Demo Osaka', code: 'OSA', colorIndex: 1, enabled: true, status: 'ok',
    defaultRegion: 'ap-osaka-1', tenancyOcid: 'demo', fingerprint: '', createdAt: new Date().toISOString()
  }
  const instance = {
    id: 'demo-vm', accountId: 'demo', displayName: 'Demo-VM', region: 'ap-osaka-1', availabilityDomain: 'AD-1',
    lifecycleState: 'RUNNING', shape: 'VM.Standard.E2.1.Micro', ocpus: 1, memoryGb: 1, bootVolumeGb: 50,
    lastError: '', timeCreated: new Date().toISOString()
  }
  await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: [account] } }))
  await page.route('**/api/launch/shapes?*', r => r.fulfill({ json: { shapes: [] } }))
  await page.route('**/api/accounts/demo/permissions', r => r.fulfill({ json: { report: null } }))
  await page.route('**/api/accounts/demo/instances/demo-vm/nlb-500m*', r => r.fulfill({ json: { enabled: false } }))
  await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: [instance], sync: {} } }))
  await page.route('**/api/instances/demo-vm', r => r.fulfill({ json: { instance, vnics: [], warnings: [] } }))
  await ensureSignedIn(page)
  await page.goto('/#/accounts')
  await page.locator('header.page-head .btn--primary').click()
  const modal = page.locator('.modal-panel')
  const region = modal.locator('input[placeholder="ap-tokyo-1"]')
  await modal.locator('textarea.paste').fill('[DEFAULT]\nregion=ap-osaka-1')
  await modal.locator('textarea.paste').locator('..').locator('button').first().click()
  await expect(modal.locator('#acct-alias')).toHaveValue(/大阪|Osaka/)
  await expect(modal.locator('.preview__code')).toHaveText('OSA2')
  await expect(modal.locator('#acct-code')).toBeHidden()
  await modal.locator('.preview button').click()
  await modal.locator('#acct-code').fill('abc')
  await region.fill('ap-tokyo-1')
  await expect(modal.locator('.preview__code')).toHaveText('ABC')
  await page.keyboard.press('Escape')
  await page.locator('article.acct').first().click()
  await expect(modal).toHaveAttribute('data-size', 'xl')
  await expect(page.locator('#body-account-iam')).toHaveAttribute('inert', '')
  await modal.getByRole('tab').last().click()
  const remove = modal.locator('button.btn--danger.rule__desc')
  await remove.click()
  await expect(modal).toHaveAttribute('inert', '')
  await expect(page.locator('.modal-pop')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(remove).toBeFocused()
  await expect(page.locator('[data-app-shell]')).toHaveAttribute('inert', '')
  await page.keyboard.press('Escape')
  await page.goto('/#/instances')
  await page.getByText('Demo-VM', { exact: true }).first().click()
  await modal.getByRole('tab').nth(1).click()
  await expect(page.locator('#body-instance-nlb')).toHaveAttribute('inert', '')
  await modal.getByRole('tab').nth(2).click()
  await expect(page.locator('#body-instance-auto-rescue-wizard')).toHaveAttribute('inert', '')
  guard.assertClean('nested-dialogs')
})

test.describe('P0 延迟确认与顶栏范围', () => {
  const accounts = [
    { id: 'demo-a', code: 'OSA', alias: 'Demo A', defaultRegion: 'ap-osaka-1' },
    { id: 'demo-b', code: 'TYO', alias: 'Demo B', defaultRegion: 'ap-tokyo-1' }
  ].map((account, colorIndex) => ({
    ...account, colorIndex, enabled: true, status: 'ok', tenancyOcid: 'demo', fingerprint: '',
    createdAt: new Date().toISOString()
  }))

  function list(accountId: string) {
    const a = accountId === accounts[0].id
    return {
      id: 'list-' + accountId, displayName: 'Rules ' + accountId,
      etag: 'etag-' + accountId, rulesVersion: 'version-' + accountId,
      ingressSecurityRules: [
        { protocol: '6', source: '192.0.2.1/32', description: 'remove-' + accountId },
        { protocol: '17', source: a ? '192.0.2.2/32' : '198.51.100.2/32', description: 'keep-' + accountId }
      ],
      egressSecurityRules: [{ protocol: 'all', destination: a ? '192.0.2.0/24' : '198.51.100.0/24' }]
    }
  }

  async function prepare(page: Page) {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => {
      localStorage.setItem('cfoci-locale', 'zh-CN')
      localStorage.setItem('cfoci-theme', 'light')
    })
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts } }))
    await page.route('**/api/network/**', r => {
      const url = new URL(r.request().url())
      const item = list(url.searchParams.get('accountId') || '')
      return r.fulfill({ json: r.request().method() === 'PUT'
        ? item : { securityLists: [item], vcns: [], subnets: [], templates: [] } })
    })
    await page.route('**/api/accounts/*/resources**', r => {
      if (r.request().method() === 'DELETE') return r.fulfill({ json: { ok: true } })
      const account = accounts.find(a => r.request().url().includes('/' + a.id + '/'))!
      return r.fulfill({ json: {
        accountId: account.id, instances: [], publicIps: [], consoleConnections: [], vcns: [],
        volumes: [{
          id: 'volume-' + account.id, displayName: 'Disk ' + account.id, kind: 'boot',
          region: account.defaultRegion, availabilityDomain: 'AD-1', sizeInGbs: 50,
          lifecycleState: 'AVAILABLE', attachedTo: [], timeCreated: account.createdAt
        }],
        usage: { armOcpus: 0, armMemoryGb: 0, microInstances: 0, storageGb: 50 },
        freeTier: { tier: 'free', armOcpus: 4, armMemoryGb: 24, microInstances: 2, storageGb: 200 },
        quota: { region: account.defaultRegion, items: [] }, fetchedAt: account.createdAt
      } })
    })
    await ensureSignedIn(page)
    return guard
  }

  async function openDelete(page: Page) {
    await page.goto('/#/accounts?tab=inventory')
    await page.locator('.pend').filter({ hasText: 'Disk demo-a' }).locator('button').click()
    await expect(page.locator('.modal-pop')).toContainText('[OSA] ap-osaka-1 · Disk demo-a')
    const button = page.locator('.modal-pop .btn--danger-solid')
    await expect(button).toBeDisabled()
    await page.locator('#cf-confirm-phrase').fill('Disk demo-a')
    await expect(button).toBeEnabled()
    return button
  }

  test('A 安全规则倒计时切到 B，立即执行仍仅更新 A 的规则和版本', async ({ page }) => {
    const guard = await prepare(page)
    await page.goto('/#/network?tab=rules')
    await page.locator('.cols-rule').filter({ hasText: 'remove-demo-a' }).locator('button').click()
    const target = '[OSA] ap-osaka-1 · Rules demo-a'
    await expect(page.locator('.modal-pop')).toContainText(target)
    await expect(page.locator('.modal-pop')).toContainText('10')
    await page.locator('.modal-pop .btn--warning').click()
    await expect(page.locator('[data-undo-bar]')).toContainText(target)
    await page.locator('.picker .sm__trigger').click()
    await page.getByRole('option', { name: /Rules demo-b/ }).click()
    await expect(page.getByText('keep-demo-b')).toBeVisible()
    const write = page.waitForRequest(r => r.method() === 'PUT' && r.url().includes('/security-lists/'))
    await page.locator('[data-undo-now]').click()
    const request = await write
    const url = new URL(request.url())
    expect(url.pathname).toBe('/api/network/security-lists/list-demo-a')
    expect(url.searchParams.get('accountId')).toBe('demo-a')
    expect(url.searchParams.get('region')).toBe('ap-osaka-1')
    const a = list('demo-a')
    expect(request.postDataJSON()).toMatchObject({
      ingress: a.ingressSecurityRules.slice(1), egress: a.egressSecurityRules,
      expectedEtag: a.etag, expectedRulesVersion: a.rulesVersion
    })
    await request.response()
    await expect(page.getByText('keep-demo-b')).toBeVisible()
    guard.assertClean('security-list')
  })

  test('B 删卷倒计时切到 B，立即执行仍仅删除 A 的卷', async ({ page }) => {
    const guard = await prepare(page)
    const confirm = await openDelete(page)
    await confirm.click()
    await expect(page.locator('[data-undo-bar]')).toContainText('[OSA] ap-osaka-1 · Disk demo-a')
    await page.locator('.head-actions .sm__trigger').first().click()
    await page.getByRole('option', { name: /Demo B/ }).click()
    await expect(page.locator('.pend')).toContainText('Disk demo-b')
    const write = page.waitForRequest(r => r.method() === 'DELETE' && r.url().includes('/resources/'))
    await page.locator('[data-undo-now]').click()
    const request = await write
    const url = new URL(request.url())
    expect(url.pathname).toBe('/api/accounts/demo-a/resources/volumes/volume-demo-a')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      region: 'ap-osaka-1', kind: 'boot', confirm: 'Disk demo-a'
    })
    await request.response()
    await expect(page.locator('.pend')).toContainText('Disk demo-b')
    guard.assertClean('volume')
  })

  test('C 顶栏单选 B，批量抢机仅默认勾选 B，允许手动扩选', async ({ page }) => {
    const guard = await prepare(page)
    await page.goto('/#/hunt')
    await page.locator('.top__desktop-filter .top__control').first().click()
    await page.getByRole('option', { name: /Demo A/ }).click()
    await page.locator('.top__scrim').click({ position: { x: 2, y: 2 } })
    await page.getByRole('button', { name: /批量跨账号抢机/ }).click()
    const form = page.locator('#modal-submitBatch')
    await expect(form).toContainText('1 / 2')
    const a = form.getByRole('checkbox', { name: /Demo A/ })
    await expect(a).not.toBeChecked()
    await expect(form.getByRole('checkbox', { name: /Demo B/ })).toBeChecked()
    await a.check()
    await expect(form).toContainText('2 / 2')
    guard.assertClean('batch-hunt')
  })

  test('E 旧建机模板受顶栏约束，改表单后倒计时仍提交原抢机参数且保留新抽屉', async ({ page }) => {
    const guard = await prepare(page)
    await page.route('**/api/launch/**', r => r.fulfill({ json: {
      presets: [], shapes: [], availabilityDomains: [{ id: 'ad-demo', name: 'AD-1' }],
      images: [{ id: 'image-demo', displayName: 'Ubuntu', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04' }]
    } }))
    await page.route('**/api/quota**', r => r.fulfill({ json: { quotas: [] } }))
    await page.route('**/api/hunt', r => r.fulfill({ json: { tasks: [], limits: {}, notice: 'demo submitted' } }))
    await page.evaluate(() => localStorage.setItem('cfoci_tpl_v1:create_instance', JSON.stringify({
      v: 1, savedAt: Date.now(), data: { accountId: 'demo-a', region: 'ap-osaka-1' }
    })))
    await page.goto('/#/hunt')
    await page.locator('.top__desktop-filter .top__control').first().click()
    await page.getByRole('option', { name: /Demo A/ }).click()
    await page.locator('.top__scrim').click({ position: { x: 2, y: 2 } })
    const open = page.locator('.head-actions .btn--primary')
    await open.click()
    const panel = page.locator('.modal-panel')
    await expect(panel.locator('[data-launch-account-picker] [aria-checked="true"]').first()).toContainText('Demo B')
    await panel.locator('#iname').fill('original')
    // 展开高级启动脚本填写 cloud-init
    await panel.locator('[data-setting-id="launch-advanced-init"] h2 button').click()
    await panel.locator('#ci').fill('# 初始化系统 🚀')
    await panel.locator('[data-launch-mode="hunt"]').click()
    await panel.locator('[data-hunt-interval-radio]').getByRole('radio', { name: /120/ }).click()
    await panel.locator('[data-launch-submit]').click()
    await expect(page.locator('.modal-pop')).toContainText('[TYO] ap-tokyo-1 · original')
    const post = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/hunt'))
    await page.locator('.modal-pop .btn--warning').click()
    await panel.locator('#iname').fill('edited')
    await panel.locator('#ci').fill('edited')
    await panel.locator('[data-hunt-interval-radio]').getByRole('radio', { name: /300/ }).click()
    await panel.locator('.ci-close').click()
    await expect(panel).toBeHidden()
    await open.click()
    await expect(panel.locator('[data-launch-account-picker] [aria-checked="true"]').first()).toContainText('Demo B')
    const request = await post
    expect(request.postDataJSON()).toMatchObject({
      accountId: 'demo-b', region: 'ap-tokyo-1', displayName: 'original',
      cloudInit: '# 初始化系统 🚀', intervalSeconds: 120, availabilityDomains: ['AD-1'], targetCount: 1
    })
    await expect(page.locator('[data-toast-stack]')).toContainText('demo submitted')
    await expect(panel).toBeVisible()
    guard.assertClean('hunt-snapshot')
  })

  for (const theme of ['light', 'dark'] as const) {
    test(`D L3 删除按钮默认与悬停对比度 ≥ 4.5（${theme}）`, async ({ page }, info) => {
      const guard = await prepare(page)
      await setTheme(page, theme)
      const button = await openDelete(page)
      for (const hover of [false, true]) {
        if (hover) await button.hover()
        else await page.mouse.move(1, 1)
        const result = await button.evaluate(async el => {
          await Promise.all(el.getAnimations().map(a => a.finished))
          const style = getComputedStyle(el)
          // 交由浏览器把 OKLCH 转为实际 sRGB，再用 WCAG 相对亮度计算对比度。
          const ctx = document.createElement('canvas').getContext('2d')!
          const luminance = (color: string) => {
            ctx.fillStyle = color
            ctx.fillRect(0, 0, 1, 1)
            const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
              const n = byte / 255
              return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
            })
            return r * 0.2126 + g * 0.7152 + b * 0.0722
          }
          const fg = luminance(style.color)
          const bg = luminance(style.backgroundColor)
          return { hover: el.matches(':hover'), ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) }
        })
        console.log(`${theme} hover=${result.hover} contrast=${result.ratio.toFixed(2)}`)
        expect(result.hover).toBe(hover)
        expect(result.ratio).toBeGreaterThanOrEqual(4.5)
      }
      await page.screenshot({ path: info.outputPath(`danger-${theme}.png`), animations: 'disabled' })
      guard.assertClean('contrast')
    })
  }
})

test.describe('Wave P1-A 安全护栏与新手直觉回归', () => {
  const mockAccounts = [
    {
      id: 'p1a-a', alias: 'Osaka Prod', code: 'OSA', colorIndex: 1, enabled: true, status: 'ok',
      defaultRegion: 'ap-osaka-1', subscribedRegions: ['ap-osaka-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..osaka', fingerprint: 'aa:bb', createdAt: new Date().toISOString()
    },
    {
      id: 'p1a-b', alias: 'Tokyo Lab', code: 'TYO', colorIndex: 2, enabled: true, status: 'ok',
      defaultRegion: 'ap-tokyo-1', subscribedRegions: ['ap-tokyo-1'],
      tenancyOcid: 'ocid1.tenancy.oc1..tokyo', fingerprint: 'cc:dd', createdAt: new Date().toISOString()
    }
  ]

  const mockInstance = {
    id: 'inst-p1a-1', accountId: 'p1a-b', displayName: 'edge-tokyo', region: 'ap-tokyo-1',
    availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1', lifecycleState: 'RUNNING',
    shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, bootVolumeGb: 50,
    publicIp: '192.0.2.88', privateIp: '10.0.0.8', lastError: '', timeCreated: new Date().toISOString()
  }

  test('P1A-1: 0 账号首屏单 Primary CTA（320×568 与 844×390 免滚动可见）+ 抢机页锁定守卫', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await ensureSignedIn(page)
    await page.goto('/#/overview')

    const onboarding = page.locator('[data-zero-account-onboarding]')
    await expect(onboarding).toBeVisible()
    await expect(page.locator('.page')).not.toContainText('全部正常')
    const primaryCta = page.locator('[data-onboarding-primary-cta]')
    await expect(primaryCta).toBeVisible()
    await expect(page.locator('.page .btn--primary')).toHaveCount(1)

    for (const vp of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(vp)
      const box = (await primaryCta.boundingBox())!
      expect(box.y + box.height, `CTA above fold at ${vp.width}x${vp.height}`).toBeLessThanOrEqual(vp.height)
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/#/hunt')
    await expect(page.locator('[data-hunt-new-guard][data-locked="true"] fieldset[disabled][inert]')).toBeVisible()
    guard.assertClean('p1a-zero-account-and-hunt-guard')
  })

  test('P1A-2: 抢机入口默认选中「容量守候」，标题与底栏同步为新建/创建抢机任务', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route('**/api/launch/**', r => r.fulfill({ json: {
      presets: [], shapes: [], availabilityDomains: [{ id: 'ad-1', name: 'AD-1' }],
      images: [{ id: 'img-1', displayName: 'Ubuntu', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04' }]
    } }))
    await page.route('**/api/network/**', r => r.fulfill({ json: { subnets: [], vcns: [], securityLists: [], templates: [] } }))
    await page.route('**/api/quota**', r => r.fulfill({ json: { quotas: [] } }))
    await page.route('**/api/hunt', r => r.fulfill({ json: { tasks: [], limits: { minIntervalSeconds: 60 } } }))

    await ensureSignedIn(page)
    await page.goto('/#/hunt')
    await page.locator('header.page-head .btn--primary').click()

    const panel = page.locator('.modal-panel')
    await expect(panel.locator('.ci-head__title')).toContainText(/后台循环抢机|Background Hunt/)
    await expect(panel.locator('[data-launch-mode="hunt"]')).toHaveAttribute('aria-checked', 'true')
    await expect(panel.locator('[data-launch-submit]')).toContainText(/启动后台抢机|Start Background Hunt/)
    await page.keyboard.press('Escape')
    guard.assertClean('p1a-hunt-default-mode')
  })

  test('P1A-4: 安全组目标置顶防 0.0.0.0/0 全端口 + API Token 显式账号范围与快速接入入口', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route('**/api/network/**', r => r.fulfill({
      json: {
        securityLists: [{
          id: 'sl-1', displayName: 'Default SL', etag: 'e1', rulesVersion: 'v1',
          ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
        }],
        vcns: [], subnets: [], templates: []
      }
    }))
    await ensureSignedIn(page)

    // 安全组「编辑目标」置顶且默认空端口阻断提交，勾选全部端口后展示高危公网横幅
    await page.goto('/#/network?tab=rules')
    const anchor = page.locator('[data-security-target-anchor]')
    await expect(anchor).toBeVisible()
    const addBtn = page.getByRole('button', { name: '追加规则' })
    await expect(addBtn).toBeDisabled()
    await page.getByLabel(/全部端口/).check()
    await expect(page.locator('[data-wide-open-banner]')).toBeVisible()
    await expect(addBtn).toBeEnabled()

    // API Token 显式二选一 + 全部账号+full 高危横幅 + 快速接入入口前移
    await page.goto('/#/api-mcp')
    await expect(page.locator('[data-quick-connect-guide]')).toBeVisible()
    await page.locator('header.page-head .btn--primary').click()
    await expect(page.locator('[data-account-scope="selected"]')).toHaveAttribute('aria-checked', 'true')
    await page.getByRole('radio', { name: /完整运维/ }).click()
    await page.locator('[data-account-scope="all"]').click()
    await expect(page.locator('[data-all-accounts-full-risk]')).toBeVisible()
    await page.keyboard.press('Escape')
    guard.assertClean('p1a-security-rules-and-token-scope')
  })

  test('P1A-3: /terminal 重定向 tab=console + 实例顶部分段器 + 多 profile 切换 + ⌘K 新手词 + 单机关机确认', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: [mockInstance], sync: {} } }))
    await page.route('**/api/accounts/parse-config', r => r.fulfill({
      json: {
        profiles: [
          {
            name: 'DEFAULT', userOcid: 'ocid1.user.oc1..aaa', fingerprint: 'aa:bb:cc:dd',
            tenancyOcid: 'ocid1.tenancy.oc1..aaa', region: 'ap-tokyo-1', keyFile: '',
            hasPassPhrase: false, complete: true, missing: null, suggestedCode: 'TYO'
          },
          {
            name: 'osaka', userOcid: 'ocid1.user.oc1..bbb', fingerprint: '11:22:33:44',
            tenancyOcid: 'ocid1.tenancy.oc1..bbb', region: 'ap-osaka-1', keyFile: '',
            hasPassPhrase: false, complete: true, missing: null, suggestedCode: 'OSA'
          }
        ]
      }
    }))

    await ensureSignedIn(page)

    // 1. /terminal -> /instances?tab=console & segmented control switch back to 实例列表
    await page.goto('/#/terminal')
    await expect(page).toHaveURL(/#\/instances\?tab=console/)
    await expect(page.getByRole('radio', { name: /Cloud Shell/ })).toHaveAttribute('aria-checked', 'true')
    await page.getByRole('radio', { name: /实例列表/ }).click()
    await expect(page).toHaveURL(/#\/instances$/)

    // 2. 单机关机与软重启弹 Tier 1 L2 确认框并明示 [CODE] region · instanceName
    const row = page.locator('.table-row', { hasText: 'edge-tokyo' })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: '关机' }).click()
    await expect(page.locator('.modal-pop')).toContainText('[TYO] ap-tokyo-1 · edge-tokyo')
    await expect(page.locator('.modal-pop')).toContainText('关机 edge-tokyo')
    await page.keyboard.press('Escape')

    await row.getByRole('button', { name: '软重启' }).click()
    await expect(page.locator('.modal-pop')).toContainText('[TYO] ap-tokyo-1 · edge-tokyo')
    await expect(page.locator('.modal-pop')).toContainText('软重启 edge-tokyo')
    await page.keyboard.press('Escape')

    // 3. ⌘K 检索「放行端口 / 面容 / Claude / 10TB」全部精准命中
    for (const [term, expectText] of [
      ['放行端口', /安全组规则/],
      ['面容', /Passkey/],
      ['Claude', /API \/ MCP/],
      ['10TB', /流量与账单/]
    ] as const) {
      await page.locator('.top__search').click()
      const dialog = page.locator('[data-command-palette-dialog]')
      await dialog.locator('input[type="text"]').fill(term)
      await expect(dialog.locator('[role="option"]').first()).toContainText(expectText)
      await page.keyboard.press('Escape')
    }

    // 4. 多 profile ~/.oci/config 粘贴切换回填
    await page.goto('/#/accounts')
    await page.getByRole('button', { name: /添加账号/ }).first().click()
    const modal = page.locator('.modal-panel')
    await modal.locator('textarea.paste').fill('[DEFAULT]\nregion=ap-tokyo-1\n[osaka]\nregion=ap-osaka-1')
    await modal.locator('textarea.paste').locator('..').locator('button').first().click()
    const switcher = modal.locator('[data-profile-switcher]')
    await expect(switcher).toBeVisible()
    await switcher.getByRole('button', { name: /\[osaka\]/ }).click()
    await expect(modal.locator('input[placeholder="ap-tokyo-1"]')).toHaveValue('ap-osaka-1')
    await expect(modal.locator('input[placeholder="ocid1.tenancy.oc1.."]')).toHaveValue('ocid1.tenancy.oc1..bbb')
    await page.keyboard.press('Escape')

    // 5. 标题层级：流量与账单页有且仅有 1 个可见 h1；设置维护页内嵌 JobsView 仅有 1 个 h1
    await page.goto('/#/accounts?tab=traffic')
    await expect(page.locator('.page h1')).toHaveCount(1)
    await page.goto('/#/settings?section=maintenance')
    await expect(page.locator('.page h1')).toHaveCount(1)

    guard.assertClean('p1a-console-confirm-palette-multiprofile')
  })
})

test.describe('Wave P1-B Tokens 对比度、表单规范、移动端无障碍与横屏 Modal 回归', () => {
  const mockAccounts = [
    {
      id: 'p1b-a', alias: 'Osaka Prod', code: 'OSA', colorIndex: 0, enabled: true, status: 'ok',
      defaultRegion: 'ap-osaka-1', subscribedRegions: ['ap-osaka-1'], tier: 'trial',
      tenancyOcid: 'ocid1.tenancy.oc1..osaka', fingerprint: 'aa:bb', createdAt: new Date().toISOString()
    },
    {
      id: 'p1b-b', alias: 'Tokyo Lab', code: 'TYO', colorIndex: 3, enabled: true, status: 'ok',
      defaultRegion: 'ap-tokyo-1', subscribedRegions: ['ap-tokyo-1'], tier: 'free',
      tenancyOcid: 'ocid1.tenancy.oc1..tokyo', fingerprint: 'cc:dd', createdAt: new Date().toISOString()
    }
  ]

  const mockInstance = {
    id: 'inst-p1b-1', accountId: 'p1b-a', displayName: 'edge-osaka', region: 'ap-osaka-1',
    availabilityDomain: 'xxxx:AP-OSAKA-1-AD-1', lifecycleState: 'RUNNING',
    shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, bootVolumeGb: 50,
    publicIp: '192.0.2.88', privateIp: '10.0.0.8', lastError: '', timeCreated: new Date().toISOString()
  }

  test('P1B-1: 浅/深双主题实算对比度（审计徽标/输入框边框/SwitchRow/告警与账号色）+ 零 ? 表单提示与零裸 <details>', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route('**/api/network/vcns*', r => r.fulfill({ json: { vcns: [] } }))
    await page.route('**/api/network/subnets*', r => r.fulfill({ json: { subnets: [] } }))
    await page.route('**/api/network/security-lists*', r => r.fulfill({ json: { securityLists: [] } }))
    await page.route('**/api/network/rule-templates*', r => r.fulfill({ json: { templates: [] } }))
    await page.route('**/api/audit?*', r => r.fulfill({
      json: {
        entries: [{
          id: 1, action: 'instance.stop', actorKind: 'mcp', actorName: 'cursor-mcp',
          result: 'ok', detail: 'demo', createdAt: new Date().toISOString()
        }],
        hasMore: false
      }
    }))
    await ensureSignedIn(page)

    for (const theme of ['light', 'dark'] as const) {
      await page.goto('/#/settings?section=audit')
      await setTheme(page, theme)
      await page.waitForTimeout(80)

      const auditBadgeRatio = await page.locator('.audit-actor-badge').first().evaluate(el => {
        const ctx = document.createElement('canvas').getContext('2d')!
        const toRgba = (color: string) => {
          ctx.clearRect(0, 0, 1, 1)
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 1, 1)
          return Array.from(ctx.getImageData(0, 0, 1, 1).data)
        }
        const lum = (rgba: number[]) => {
          const [r, g, b] = rgba.slice(0, 3).map(v => {
            const n = v / 255
            return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
          })
          return r * 0.2126 + g * 0.7152 + b * 0.0722
        }
        const st = getComputedStyle(el)
        const l1 = lum(toRgba(st.color))
        const l2 = lum(toRgba(st.backgroundColor))
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      })
      console.log(`[P1B-1] ${theme} .audit-actor-badge contrast=${auditBadgeRatio.toFixed(2)}`)
      expect(auditBadgeRatio, `${theme} audit-actor-badge contrast`).toBeGreaterThanOrEqual(4.5)

      await page.goto('/#/settings?section=general')
      await expect(page.locator('.swrow .track').first()).toBeVisible()
      await expect(page.locator('.input').first()).toBeVisible()
      const controlMetrics = await page.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d')!
        const toRgba = (color: string, baseBg?: string) => {
          ctx.clearRect(0, 0, 1, 1)
          if (baseBg) {
            ctx.fillStyle = baseBg
            ctx.fillRect(0, 0, 1, 1)
          }
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 1, 1)
          return Array.from(ctx.getImageData(0, 0, 1, 1).data)
        }
        const lum = (rgba: number[]) => {
          const [r, g, b] = rgba.slice(0, 3).map(v => {
            const n = v / 255
            return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
          })
          return r * 0.2126 + g * 0.7152 + b * 0.0722
        }
        const ratio = (c1: string, c2: string, base2?: string) => {
          const b = toRgba(c2, base2)
          const f = toRgba(c1, `rgb(${b[0]}, ${b[1]}, ${b[2]})`)
          const l1 = lum(f)
          const l2 = lum(b)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }

        const root = getComputedStyle(document.documentElement)
        const cardBg = root.getPropertyValue('--card').trim()
        const insetBg = root.getPropertyValue('--bg-inset').trim()

        const inputEl = document.querySelector<HTMLElement>('.input')!
        const inputSt = getComputedStyle(inputEl)
        const inputBorderRatio = ratio(inputSt.borderTopColor, inputSt.backgroundColor, cardBg)

        const offTrack = document.querySelector<HTMLElement>('.swrow .track:not(.is-on)')!
        const onTrack = document.querySelector<HTMLElement>('.swrow .track.is-on')!
        if (!offTrack || !onTrack) {
          throw new Error(`Expected both off and on SwitchRow tracks, got off=${!!offTrack} on=${!!onTrack}`)
        }
        const swOffTrackRatio = ratio(getComputedStyle(offTrack).backgroundColor, cardBg)
        const swOffKnobRatio = ratio(
          getComputedStyle(offTrack.querySelector('.knob')!).backgroundColor,
          getComputedStyle(offTrack).backgroundColor
        )
        const swOnKnobRatio = ratio(
          getComputedStyle(onTrack.querySelector('.knob')!).backgroundColor,
          getComputedStyle(onTrack).backgroundColor
        )

        const warnSoftRatio = ratio(root.getPropertyValue('--warning').trim(), root.getPropertyValue('--warning-soft').trim(), cardBg)
        const acctRatios = Array.from({ length: 8 }, (_, idx) =>
          ratio(root.getPropertyValue(`--acct-${idx + 1}`).trim(), insetBg, cardBg)
        )
        const detailsCount = document.querySelectorAll('details').length
        return { inputBorderRatio, swOffTrackRatio, swOffKnobRatio, swOnKnobRatio, warnSoftRatio, acctRatios, detailsCount }
      })

      console.log(`[P1B-1] ${theme}`, JSON.stringify(controlMetrics))
      expect(controlMetrics.inputBorderRatio, `${theme} .input border`).toBeGreaterThanOrEqual(3.0)
      expect(controlMetrics.swOffTrackRatio, `${theme} SwitchRow off track`).toBeGreaterThanOrEqual(3.0)
      expect(controlMetrics.swOffKnobRatio, `${theme} SwitchRow off knob`).toBeGreaterThanOrEqual(3.0)
      expect(controlMetrics.swOnKnobRatio, `${theme} SwitchRow on knob`).toBeGreaterThanOrEqual(3.0)
      expect(controlMetrics.warnSoftRatio, `${theme} warning badge`).toBeGreaterThanOrEqual(4.5)
      for (const [idx, r] of controlMetrics.acctRatios.entries()) {
        expect(r, `${theme} acct-${idx + 1} contrast`).toBeGreaterThanOrEqual(4.5)
      }
      expect(controlMetrics.detailsCount).toBe(0)
    }

    // 验证设置与安全规则页 0 处原生 <details> 与 0 处默认 ? FieldHelpTip 按钮
    for (const hash of ['/#/settings?section=cloudflare', '/#/settings?section=notify', '/#/network?tab=rules']) {
      await page.goto(hash)
      await expect(page.locator('details')).toHaveCount(0)
      await expect(page.locator('button svg[data-icon="tabler:help-circle"]')).toHaveCount(0)
    }

    await setTheme(page, 'light')
    guard.assertClean('p1b-contrast-and-form-standards')
  })

  test('P1B-2: 390×844 / 320×568 零溢出 + 筛选条横滑 + 侧栏关态 0 离屏可聚焦 + 顶栏 44px + 窄屏卡片化', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: [mockInstance], sync: {} } }))
    await page.route('**/api/accounts/*/resources**', r => r.fulfill({
      json: {
        accountId: 'p1b-a', instances: [mockInstance], publicIps: [], consoleConnections: [], vcns: [],
        volumes: [{
          id: 'vol-1', displayName: 'disk-osaka', kind: 'boot', region: 'ap-osaka-1',
          availabilityDomain: 'AD-1', sizeInGbs: 50, vpusPerGb: 10, lifecycleState: 'AVAILABLE',
          attachedTo: [], timeCreated: new Date().toISOString()
        }],
        usage: { armOcpus: 2, armMemoryGb: 12, microInstances: 0, storageGb: 50 },
        freeTier: { tier: 'free', armOcpus: 4, armMemoryGb: 24, microInstances: 2, storageGb: 200 },
        quota: { region: 'ap-osaka-1', items: [] }, fetchedAt: new Date().toISOString()
      }
    }))
    await page.route('**/api/network/**', r => r.fulfill({
      json: {
        securityLists: [{
          id: 'sl-1', displayName: 'Default SL', etag: 'e1', rulesVersion: 'v1',
          ingressSecurityRules: [{ protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 443, max: 443 } }, description: 'HTTPS' }],
          egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
        }],
        vcns: [], subnets: [], templates: []
      }
    }))
    await ensureSignedIn(page)

    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(vp)
      await page.goto('/#/instances')
      await expect(page.locator('[data-instances-filters]')).toBeVisible()

      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth - window.innerWidth
        const main = document.querySelector<HTMLElement>('.shell__content')!
        const mainOverflow = main.scrollWidth - main.clientWidth

        const filters = document.querySelector<HTMLElement>('[data-instances-filters]')!
        const filterCanScroll = filters.scrollWidth > filters.clientWidth
        filters.scrollLeft = 80
        const filterScrollAfter = filters.scrollLeft
        const lastPill = filters.querySelector<HTMLElement>('.pill:last-child')
        lastPill?.focus()
        const mainScrollAfterFocus = main.scrollLeft

        // 侧栏关闭态 inert 与 0 个离屏可聚焦按钮
        const sidebar = document.querySelector<HTMLElement>('aside.side')!
        const sidebarInert = sidebar.hasAttribute('inert')
        const sidebarAriaHidden = sidebar.getAttribute('aria-hidden')
        let offscreenFocusable = 0
        for (const btn of Array.from(sidebar.querySelectorAll<HTMLElement>('button, a[href]'))) {
          btn.focus()
          if (document.activeElement === btn) offscreenFocusable++
        }

        // 顶栏全部可见按钮 >= 44x44
        const topButtons = Array.from(document.querySelectorAll<HTMLElement>('header.top button'))
          .filter(el => {
            const st = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0
          })
          .map(el => {
            const r = el.getBoundingClientRect()
            return { cls: el.className, w: Math.round(r.width), h: Math.round(r.height) }
          })

        return {
          docOverflow, mainOverflow, filterCanScroll, filterScrollAfter, mainScrollAfterFocus,
          sidebarInert, sidebarAriaHidden, offscreenFocusable, topButtons
        }
      })

      console.log(`[P1B-2] ${vp.width}x${vp.height}`, JSON.stringify(metrics))
      expect(metrics.docOverflow, `doc overflow at ${vp.width}`).toBeLessThanOrEqual(0)
      expect(metrics.mainOverflow, `main overflow at ${vp.width}`).toBeLessThanOrEqual(0)
      expect(metrics.filterCanScroll, `filter bar scrollable at ${vp.width}`).toBe(true)
      expect(metrics.filterScrollAfter, `filter bar scrollLeft > 0 at ${vp.width}`).toBeGreaterThan(0)
      expect(metrics.mainScrollAfterFocus, `main scrollLeft stays 0 at ${vp.width}`).toBe(0)
      expect(metrics.sidebarInert).toBe(true)
      expect(metrics.sidebarAriaHidden).toBe('true')
      expect(metrics.offscreenFocusable).toBe(0)
      expect(metrics.topButtons.length).toBeGreaterThanOrEqual(4)
      for (const b of metrics.topButtons) {
        expect(b.w, `top button ${b.cls} width at ${vp.width}`).toBeGreaterThanOrEqual(44)
        expect(b.h, `top button ${b.cls} height at ${vp.width}`).toBeGreaterThanOrEqual(44)
      }

      // 打开移动侧栏 → 焦点入抽屉 → Shift+Tab/Tab 始终留在侧栏内不逃逸至 BODY → Escape 关闭并归位至 .top__menu
      await page.locator('.top__menu').click()
      await expect(page.locator('aside.side')).toHaveClass(/is-mobile-open/)
      await expect(page.locator('aside.side')).not.toHaveAttribute('inert', '')
      await page.locator('aside.side .side__close').focus()
      for (const key of ['Shift+Tab', 'Shift+Tab', 'Tab', 'Tab']) {
        await page.keyboard.press(key)
        const trap = await page.evaluate(() => {
          const side = document.querySelector('aside.side')
          const active = document.activeElement
          return {
            tag: active?.tagName ?? '',
            inside: !!(side && active && side.contains(active))
          }
        })
        expect(trap.tag, `focus escaped on ${key} at ${vp.width}`).not.toBe('BODY')
        expect(trap.inside, `focus must stay inside mobile sidebar on ${key} at ${vp.width}`).toBe(true)
      }
      await page.keyboard.press('Escape')
      await expect(page.locator('aside.side')).not.toHaveClass(/is-mobile-open/)
      await expect(page.locator('.top__menu')).toBeFocused()
    }

    // 窄屏 ResourcesView 与 SecurityRulesTab 卡片化且操作按钮位于视口内
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/#/accounts?tab=inventory')
    await page.getByRole('tab', { name: /存储|Storage/ }).click()
    await expect(page.locator('.res-cards')).toBeVisible()
    await expect(page.locator('.res-desktop')).toHaveCount(0)
    const delVolBtn = page.locator('.res-cards button').first()
    const volBox = (await delVolBtn.boundingBox())!
    expect(volBox.x + volBox.width).toBeLessThanOrEqual(390)

    await page.goto('/#/network?tab=rules')
    await expect(page.locator('.sec-cards').last()).toBeVisible()
    const delRuleBtn = page.locator('.sec-cards').last().locator('button').first()
    const ruleBox = (await delRuleBtn.boundingBox())!
    expect(ruleBox.x + ruleBox.width).toBeLessThanOrEqual(390)

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('p1b-mobile-overflow-a11y-cards')
  })

  test('P1B-3: 844×390 横屏实例详情 Modal 内容区 >= 65% 且多层 Modal Escape 焦点归位非 BODY', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: mockAccounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: [mockInstance], sync: {} } }))
    await page.route('**/api/instances/inst-p1b-1', r => r.fulfill({ json: { instance: mockInstance, vnics: [], warnings: [] } }))
    await page.route('**/api/accounts/p1b-a/permissions', r => r.fulfill({ json: { report: null } }))
    await page.route('**/api/accounts/p1b-a/instances/inst-p1b-1/nlb-500m*', r => r.fulfill({ json: { enabled: false } }))
    await ensureSignedIn(page)

    // 1. 844×390 横屏打开 InstanceDrawer 测量 DrawerBody 可视高度占比
    await page.setViewportSize({ width: 844, height: 390 })
    await page.goto('/#/instances')
    const triggerBtn = page.locator('button.name', { hasText: 'edge-osaka' }).first()
    await expect(triggerBtn).toBeVisible()
    await triggerBtn.click()

    const modal = page.locator('.modal-panel[role="dialog"]')
    await expect(modal).toBeVisible()
    const landscape = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.modal-panel header.dh')!.getBoundingClientRect()
      const tabs = document.querySelector<HTMLElement>('.modal-panel .tabs')!.getBoundingClientRect()
      const body = document.querySelector<HTMLElement>('.modal-panel .db')!.getBoundingClientRect()
      return {
        vh: window.innerHeight,
        headerH: Math.round(header.height),
        tabsH: Math.round(tabs.height),
        bodyH: Math.round(body.height),
        ratio: Number((body.height / window.innerHeight).toFixed(4))
      }
    })
    console.log('[P1B-3] landscape 844x390:', JSON.stringify(landscape))
    expect(landscape.headerH).toBeLessThanOrEqual(48)
    expect(landscape.tabsH).toBeLessThanOrEqual(34)
    expect(landscape.bodyH).toBeGreaterThanOrEqual(254)
    expect(landscape.ratio).toBeGreaterThanOrEqual(0.65)

    // 2. 在 InstanceDrawer 内点击「关机」打开二层 DangerConfirmModal，两次 Escape 均精准归位非 BODY
    const stopBtn = modal.locator('header.dh button', { hasText: /关机|Stop/ }).first()
    await stopBtn.click()
    await expect(page.locator('.modal-pop')).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.locator('.modal-pop')).toHaveCount(0)
    const afterFirstEsc = await page.evaluate(() => document.activeElement?.tagName ?? '')
    expect(afterFirstEsc).not.toBe('BODY')
    await expect(stopBtn).toBeFocused()

    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    const afterSecondEsc = await page.evaluate(() => document.activeElement?.tagName ?? '')
    expect(afterSecondEsc).not.toBe('BODY')
    await expect(triggerBtn).toBeFocused()

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('p1b-landscape-modal-and-focus-restore')
  })

  test('P1R2-1: Round 2 缺陷回归（安全组空端口不误报 + API/MCP 快速接入展开 + 账单区域筛选清明细 + 异步 copy 选中与底部 Toast + 0 账号令牌提醒）', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    let activeMockAccounts = [...mockAccounts]
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: activeMockAccounts } }))
    await page.route('**/api/network/vcns*', r => r.fulfill({ json: { vcns: [] } }))
    await page.route('**/api/network/subnets*', r => r.fulfill({ json: { subnets: [] } }))
    await page.route('**/api/network/rule-templates*', r => r.fulfill({ json: { templates: [] } }))
    await page.route('**/api/network/security-lists*', r => r.fulfill({
      json: {
        securityLists: [{
          id: 'sl-r2', displayName: 'Default SL', etag: 'e1', rulesVersion: 'v1',
          ingressSecurityRules: [],
          egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }]
        }]
      }
    }))
    await page.route('**/api/traffic/summary*', r => r.fulfill({
      json: {
        window: '30d',
        totalInBytes: 0,
        totalOutBytes: 0,
        freeQuotaBytes: 10 * 1024 ** 4,
        items: []
      }
    }))
    await page.route('**/api/traffic/series*', r => r.fulfill({
      json: {
        accountId: 'p1b-a',
        region: 'ap-osaka-1',
        instanceId: 'i1',
        granularity: '1h',
        window: '24h',
        points: [],
        totalInBytes: 0,
        totalOutBytes: 0,
        peakInBps: 0,
        peakOutBps: 0
      }
    }))
    await page.route(/\/api\/billing(\?.*)?$/, r => r.fulfill({
      json: {
        summaries: [
          {
            accountId: 'p1b-a', status: 'ok', currency: 'USD',
            thisMonth: 12, lastMonth: 10, region: 'ap-osaka-1', fetchedAt: new Date().toISOString()
          },
          {
            accountId: 'p1b-b', status: 'ok', currency: 'USD',
            thisMonth: 7, lastMonth: 6, region: 'ap-tokyo-1', fetchedAt: new Date().toISOString()
          }
        ],
        totals: [{ currency: 'USD', thisMonth: 19, lastMonth: 16, accounts: 2 }],
        countedAccounts: 2,
        noPermissionCount: 0,
        notice: ''
      }
    }))
    await page.route(/\/api\/billing\/p1b-a(\?.*)?$/, r => r.fulfill({
      json: {
        accountId: 'p1b-a', status: 'no_permission', currency: 'USD', days: 30,
        start: '2026-11-24T00:00:00Z', end: '2026-12-24T00:00:00Z', region: 'ap-osaka-1',
        total: 12, series: [], services: [], regions: [], usage: [], skus: [],
        fetchedAt: new Date().toISOString()
      }
    }))
    await page.route(/\/api\/billing\/p1b-a\/egress(\?.*)?$/, r => r.fulfill({
      json: {
        accountId: 'p1b-a', status: 'ok', month: '2026-12',
        usedGb: 1.2, freeGb: 10240, amount: 0, currency: 'USD', unit: 'GB',
        series: [], fetchedAt: new Date().toISOString()
      }
    }))
    await page.route('**/api/api-mcp/tokens', r => r.fulfill({ json: { items: [] } }))
    await page.route('**/api/api-mcp/info', r => r.fulfill({
      json: {
        version: '2.0.1', mcpEndpoint: '/mcp', openapiUrl: '/api/v1/openapi.json',
        oauthProtectedResourceUrl: '/.well-known/oauth-protected-resource',
        oauthAuthServerUrl: '/.well-known/oauth-authorization-server',
        toolCount: 24, resourceCount: 5, promptCount: 3, tools: [], resources: [], prompts: []
      }
    }))
    await ensureSignedIn(page)

    // 1. P1-04: 安全组初始空端口与非法端口态不亮红框，仅显式勾选「全部端口」才亮
    await page.goto('/#/network?tab=rules')
    await expect(page.locator('#rule-ports')).toBeVisible()
    await expect(page.locator('[data-wide-open-banner]')).toHaveCount(0)
    await page.locator('#rule-ports').fill('invalid-port')
    await expect(page.locator('[data-wide-open-banner]')).toHaveCount(0)
    await page.locator('.all-ports-toggle').click()
    await expect(page.locator('[data-wide-open-banner]')).toBeVisible()
    await page.locator('.port-preset', { hasText: '443' }).click()
    await expect(page.locator('[data-wide-open-banner]')).toHaveCount(0)

    // 2. P1-05: API/MCP 顶栏「快速接入」切到 Tab 3 并展开 api-mcp-ide-http 折叠区
    await page.goto('/#/api-mcp')
    const quickBtn = page.locator('[data-quick-connect-guide]')
    await expect(quickBtn).toBeVisible()
    await quickBtn.click()
    const ideSection = page.locator('[data-setting-id="api-mcp-ide-http"]')
    await expect(ideSection).toBeVisible()
    await expect(ideSection.locator('button[aria-expanded="true"]')).toBeVisible()
    await expect(ideSection.locator('pre')).toBeVisible()

    // 3. P1-03 + P2-01 + P2-02: 账单页区域筛选生效、取消账号同步清空明细、异步 copy 失败选中原文且 Toast 锚定底部不压顶栏
    await page.goto('/#/accounts?tab=traffic')
    const usageToggle = page.locator('[data-setting-id="oracle-usage"] button[aria-expanded]').first()
    await usageToggle.click()
    const osakaRow = page.locator('.acct', { hasText: 'Osaka Prod' }).first()
    await expect(osakaRow).toBeVisible()
    await osakaRow.click()
    const detailHeading = page.getByRole('heading', { name: /明细 · Osaka Prod|Details · Osaka Prod/ })
    await expect(detailHeading).toBeVisible()

    // P2-01: 强制让 clipboard 与 execCommand 均失败，点击 CodeBlock 验证真实选中文本且 Toast 定位在底部安全区
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error('denied')) }
      })
      document.execCommand = () => false
      window.getSelection()?.removeAllRanges()
    })
    const policyBlock = page.locator('pre.code.is-copyable').first()
    await expect(policyBlock).toBeVisible()
    await policyBlock.click()
    const toastStack = page.locator('[data-toast-stack]')
    await expect(toastStack).toContainText(/复制失败，已选中文本请手动复制|Copy failed — text selected/)
    const selectedText = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selectedText).toContain("Allow group 'CFOCI' to read usage-report in tenancy")
    const toastBox = (await toastStack.locator('[role="status"]').boundingBox())!
    expect(toastBox.y).toBeGreaterThan(450)

    // P1-03a: 顶栏取消勾选 Osaka Prod，底部明细卡片必须立刻清空
    const accountFilterBtn = page.locator('header.top .top__desktop-filter button').first()
    await accountFilterBtn.click()
    await page.locator('.top__pop [role="option"]', { hasText: 'Osaka Prod' }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.acct')).toHaveCount(1)
    await expect(detailHeading).toHaveCount(0)

    // P1-03b: 恢复全选账号，切顶栏区域筛选 ap-tokyo-1，账单表同步仅剩 Tokyo Lab
    await accountFilterBtn.click()
    await page.locator('.top__pop .top__pop-all').click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.acct')).toHaveCount(2)

    const regionFilterBtn = page.locator('header.top .top__desktop-filter button').nth(1)
    await regionFilterBtn.click()
    await page.locator('.top__pop [role="option"]', { hasText: 'ap-tokyo-1' }).click()
    await page.keyboard.press('Escape')
    await expect(page.locator('.acct')).toHaveCount(1)
    await expect(page.locator('.acct', { hasText: 'Tokyo Lab' })).toBeVisible()
    await expect(page.locator('.acct', { hasText: 'Osaka Prod' })).toHaveCount(0)

    // 清理区域筛选
    await regionFilterBtn.click()
    await page.locator('.top__pop .top__pop-all').click()
    await page.keyboard.press('Escape')

    // 4. P3-02: 0 账号态签发只读 API 令牌显示范围提醒（P1-06：等待异步路由视图与锚点就绪再点击）
    activeMockAccounts = []
    await page.goto('/#/accounts')
    await page.reload({ waitUntil: 'networkidle' })
    await waitForAppShell(page)
    await page.locator('[data-nav-id="api-mcp"]').click()
    await expect(page.locator('[data-quick-connect-guide]')).toBeVisible()
    await expect(page.locator('header.page-head h1.page-title')).toContainText(/API \/ MCP/)
    await page.locator('header.page-head button.btn--primary').click()
    await expect(page.locator('[data-zero-account-scope-notice]')).toBeVisible()
    await page.keyboard.press('Escape')

    guard.assertClean('p1r2-regression-fixes')
  })
})

test.describe('CFOCI v3 Wave 2 核心功能全量验收 E2E', () => {
  const nowIso = new Date().toISOString()

  function buildWorkspaceSummary() {
    const accounts = [
      {
        id: 'v3-tyo', name: 'Tokyo Prod', alias: 'Tokyo Prod', code: 'TYO', color: 1, colorIndex: 1,
        enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'ap-tokyo-1',
        defaultRegion: 'ap-tokyo-1', regions: ['ap-tokyo-1'], subscribedRegions: ['ap-tokyo-1'],
        tenancyOcid: 'ocid1.tenancy.oc1..tyo', fingerprint: 'aa:bb', createdAt: nowIso,
        activeHuntCount: 1, permScore: 100, permissions: { ok: 23, missing: 0, unknown: 0, checkedAt: nowIso },
        remainingArmOcpu: 2, remainingArmMemGb: 12, remainingAmdMicro: 2, remainingFreeDiskGb: 100,
        idleVolumeGb: 0, idleVolumeCount: 0, monthlyEgressGb: 640, monthlyEgressLimitGb: 10240,
        creatableSummary: '可建 ARM 2核/12GB · AMD 2台', resourcesAt: nowIso
      },
      {
        id: 'v3-osa', name: 'Osaka Lab', alias: 'Osaka Lab', code: 'OSA', color: 2, colorIndex: 2,
        enabled: true, status: 'ok', statusMessage: '', lastError: '', homeRegion: 'ap-osaka-1',
        defaultRegion: 'ap-osaka-1', regions: ['ap-osaka-1'], subscribedRegions: ['ap-osaka-1'],
        tenancyOcid: 'ocid1.tenancy.oc1..osa', fingerprint: 'cc:dd', createdAt: nowIso,
        activeHuntCount: 0, permScore: 95, permissions: { ok: 22, missing: 1, unknown: 0, checkedAt: nowIso },
        remainingArmOcpu: 4, remainingArmMemGb: 24, remainingAmdMicro: 1, remainingFreeDiskGb: 150,
        idleVolumeGb: 50, idleVolumeCount: 1, monthlyEgressGb: 120, monthlyEgressLimitGb: 10240,
        creatableSummary: '可建 ARM 4核/24GB · AMD 1台', resourcesAt: nowIso
      },
      {
        id: 'v3-bad', name: 'Expired EU', alias: 'Expired EU', code: 'FRA', color: 3, colorIndex: 3,
        enabled: true, status: 'error', statusMessage: '401 NotAuthenticated', lastError: '401 NotAuthenticated',
        accountMayBeInvalid: true, homeRegion: 'eu-frankfurt-1', defaultRegion: 'eu-frankfurt-1',
        regions: ['eu-frankfurt-1'], subscribedRegions: ['eu-frankfurt-1'],
        tenancyOcid: 'ocid1.tenancy.oc1..fra', fingerprint: 'ee:ff', createdAt: nowIso,
        activeHuntCount: 0, permScore: null, permissions: null,
        remainingArmOcpu: null, remainingArmMemGb: null, remainingAmdMicro: null, remainingFreeDiskGb: null,
        idleVolumeGb: null, idleVolumeCount: null, monthlyEgressGb: null, monthlyEgressLimitGb: 10240,
        creatableSummary: '', resourcesAt: null
      }
    ]

    const instances = [
      {
        id: 'v3-inst-1', accountId: 'v3-tyo', accountName: 'Tokyo Prod', accountColor: 1,
        displayName: 'tyo-arm-gateway', region: 'ap-tokyo-1', availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1',
        lifecycleState: 'RUNNING', shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, memoryInGBs: 12,
        bootVolumeGb: 100, vpu: 10, publicIp: '203.0.113.21', privateIp: '10.0.0.21', ipv6: '',
        monthlyEgressGb: 640, openPorts: ['22', '443', '8000-8080'], openPortsKnown: true,
        securityListId: 'sl-tyo-1', securityListName: 'Default SL TYO', securityListIds: ['sl-tyo-1'],
        sharedSubnetInstanceCount: 2, lastError: '', timeCreated: nowIso, createdAt: nowIso
      },
      {
        id: 'v3-inst-2', accountId: 'v3-osa', accountName: 'Osaka Lab', accountColor: 2,
        displayName: 'osa-amd-proxy', region: 'ap-osaka-1', availabilityDomain: 'xxxx:AP-OSAKA-1-AD-1',
        lifecycleState: 'STOPPED', shape: 'VM.Standard.E2.1.Micro', ocpus: 1, memoryGb: 1, memoryInGBs: 1,
        bootVolumeGb: 50, vpu: 10, publicIp: '198.51.100.42', privateIp: '10.0.1.42', ipv6: '',
        monthlyEgressGb: 120, openPorts: ['22', '80'], openPortsKnown: true,
        securityListId: 'sl-osa-1', securityListName: 'Default SL OSA', securityListIds: ['sl-osa-1'],
        sharedSubnetInstanceCount: 1, lastError: '', timeCreated: nowIso, createdAt: nowIso
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `v3-inst-extra-${idx + 1}`, accountId: 'v3-tyo', accountName: 'Tokyo Prod', accountColor: 1,
        displayName: `tyo-worker-${String(idx + 1).padStart(2, '0')}`, region: 'ap-tokyo-1',
        availabilityDomain: 'xxxx:AP-TOKYO-1-AD-1', lifecycleState: 'RUNNING',
        shape: 'VM.Standard.A1.Flex', ocpus: 1, memoryGb: 6, memoryInGBs: 6,
        bootVolumeGb: 50, vpu: 10, publicIp: `203.0.113.${50 + idx}`, privateIp: `10.0.0.${50 + idx}`, ipv6: '',
        monthlyEgressGb: 10 + idx * 5, openPorts: ['443'], openPortsKnown: true,
        securityListId: 'sl-tyo-1', securityListName: 'Default SL TYO', securityListIds: ['sl-tyo-1'],
        sharedSubnetInstanceCount: 2, lastError: '', timeCreated: nowIso, createdAt: nowIso
      }))
    ]
    return { accounts, instances }
  }

  test('V3-1: 账号优先工作台折叠、单行零按钮折行跳位、端口检索、多维排序与失效账号隔离', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))

    await ensureSignedIn(page)
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })

    // 单屏至多 1 个实心翡翠绿 Primary CTA（顶栏 + 添加 OCI 账号）
    await expect(page.locator('.btn--primary:visible')).toHaveCount(1)

    // 1. 可折叠全局配额与资源总览（平滑折叠 + 折叠态常驻摘要）
    const ovToggle = page.locator('[data-overview-toggle]')
    await expect(ovToggle).toHaveAttribute('aria-expanded', 'true')
    await ovToggle.click()
    await expect(ovToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('[data-overview-collapsed-summary]')).toBeVisible()
    await ovToggle.click()
    await expect(ovToggle).toHaveAttribute('aria-expanded', 'true')

    // 2. 账号卡片单行 flex-nowrap 标题栏：右侧操作按钮严禁折行，且失效账号提示不拖垮其他账号
    await expect(page.locator('[data-account-card][data-account-id="v3-bad"]')).toContainText(/失效|NotAuthenticated/)
    const headerCheck = await page.locator('[data-account-card][data-account-id="v3-tyo"] header').evaluate((head) => {
      const buttons = Array.from(head.querySelectorAll<HTMLElement>('[data-account-header-actions] button'))
      const tops = buttons.map(b => Math.round(b.getBoundingClientRect().top))
      const wraps = buttons.some(b => b.getBoundingClientRect().height > 36)
      return {
        btnCount: buttons.length,
        sameRow: tops.every(t => Math.abs(t - tops[0]!) <= 2),
        wraps,
        overflow: head.scrollWidth > head.clientWidth + 1
      }
    })
    expect(headerCheck.btnCount).toBe(4)
    expect(headerCheck.sameRow, 'Account header action buttons must stay on one line').toBe(true)
    expect(headerCheck.wraps, 'Account header action buttons must not wrap text').toBe(false)

    // 折叠与展开账号卡片，折叠态常驻剩余额度摘要
    const acctToggle = page.locator('[data-account-card][data-account-id="v3-tyo"] [data-account-collapse-btn]')
    await acctToggle.click()
    await expect(acctToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('[data-account-card][data-account-id="v3-tyo"] [data-collapsed-quota]')).toBeVisible()
    await acctToggle.click()
    await expect(acctToggle).toHaveAttribute('aria-expanded', 'true')

    // 3. 端口区间检索（搜 8040 精准命中开放 8000-8080 的 tyo-arm-gateway）
    await page.locator('[data-workspace-search]').fill('8040')
    await expect(page.locator('[data-instance-row][data-instance-id="v3-inst-1"]')).toBeVisible()
    await expect(page.locator('[data-instance-row][data-instance-id="v3-inst-2"]')).toHaveCount(0)
    await page.locator('[data-workspace-search]').fill('')

    // 4. 多维排序切换（剩余可用核心 → Osaka 4C 排在 Tokyo 2C 前面）
    await page.locator('[data-sort-key="remainingCores"]').click()
    const firstCardId = await page.locator('[data-account-card]').first().getAttribute('data-account-id')
    expect(firstCardId).toBe('v3-osa')

    // 5. 状态行内 Radio 过滤（已停止仅留 osa-amd-proxy）
    await page.locator('[data-status-filter]').getByRole('radio', { name: /已停止/ }).click()
    await expect(page.locator('[data-instance-row][data-instance-id="v3-inst-2"]')).toBeVisible()
    await expect(page.locator('[data-instance-row][data-instance-id="v3-inst-1"]')).toHaveCount(0)

    guard.assertClean('v3-account-workbench')
  })

  test('V3-2: 实例平铺表锁表头、列宽拖拽与双击复位持久化、顶/底毛玻璃翻页与 10/20/50 Radio', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))

    await ensureSignedIn(page)
    await page.goto('/#/?view=flat', { waitUntil: 'domcontentloaded' })

    // 顶/底独立毛玻璃翻页停靠条均可见，且零原生 <select>
    const topDock = page.locator('[data-pagination-dock="top"]')
    const bottomDock = page.locator('[data-pagination-dock="bottom"]')
    await expect(topDock).toBeVisible()
    await expect(bottomDock).toBeVisible()
    await expect(page.locator('.page select')).toHaveCount(0)

    // 切换每页 10 条（行内 Radio）→ 总 14 台分 2 页，下一页联动顶底同步
    await topDock.getByRole('radio', { name: /10/ }).click()
    await expect(topDock).toContainText('1 / 2')
    await expect(page.locator('[data-flat-row]')).toHaveCount(10)
    await bottomDock.getByRole('button', { name: /下一页/ }).click()
    await expect(topDock).toContainText('2 / 2')
    await expect(page.locator('[data-flat-row]')).toHaveCount(4)

    // 锁表头 whitespace-nowrap 零竖排叠字 + 拖拽列宽手柄并持久化 + 双击复位
    const handle = page.locator('[data-flat-table] [data-resize-handle="ip"]')
    await expect(handle).toBeVisible()
    const beforeBox = (await handle.boundingBox())!
    await page.mouse.move(beforeBox.x + beforeBox.width / 2, beforeBox.y + beforeBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(beforeBox.x + 56, beforeBox.y + beforeBox.height / 2, { steps: 4 })
    await page.mouse.up()

    const savedAfterDrag = await page.evaluate(() => localStorage.getItem('cfoci-cols.v3.flat-table') || '')
    expect(savedAfterDrag).toContain('"ip"')

    await handle.dblclick()
    const savedAfterReset = await page.evaluate(() => localStorage.getItem('cfoci-cols.v3.flat-table') || '')
    expect(savedAfterReset).not.toContain('"ip"')

    // 窄屏 390×844 / 320×568 自动转摘要卡且零横向溢出
    for (const vp of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(vp)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      expect(overflow, `flat mobile overflow at ${vp.width}`).toBeLessThanOrEqual(0)
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('v3-flat-table-pagination-resize')
  })

  test('V3-3: 防火墙居中 Modal 顶部一键放行全部（dry-run + 二次确认 + 10s 撤回 + 409 冲突）与 Radio 协议', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))

    const slBase = {
      id: 'sl-tyo-1', displayName: 'Default SL TYO', vcnId: 'vcn-1', etag: 'etag-fw-1', rulesVersion: 'rv-1',
      noEgress: false, allowAllRules: [] as number[],
      ingressSecurityRules: [
        { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } }, description: 'SSH' }
      ],
      egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0', description: 'Egress' }]
    }
    let trigger409 = true

    await page.route('**/api/network/security-lists*', r => r.fulfill({ json: { securityLists: [slBase] } }))
    await page.route('**/api/accounts/v3-tyo/security-lists/sl-tyo-1/rules*', async (r) => {
      const url = new URL(r.request().url())
      const body = r.request().postDataJSON() || {}
      if (url.searchParams.get('dry_run') === 'true') {
        return r.fulfill({
          json: {
            dryRun: true, expectedEtag: 'etag-fw-1', valid: true, action: 'add', unchanged: false,
            direction: 'ingress',
            warnings: [{ code: 'allow_all_ingress', severity: 'high', message: '将向 0.0.0.0/0 放行全部入站端口' }],
            summary: 'Allow all ingress', ingressCount: 2, egressCount: 1
          }
        })
      }
      if (trigger409) {
        trigger409 = false
        return r.fulfill({
          status: 409,
          json: { error: { code: 'version_conflict', message: '安全列表 ETag 已变化，请先刷新' } }
        })
      }
      expect(body.preset).toBe('allow_all_in')
      expect(body.confirm).toBe(true)
      expect(body.expectedEtag).toBe('etag-fw-1')
      return r.fulfill({
        json: {
          ...slBase,
          etag: 'etag-fw-2',
          ingressSecurityRules: [
            ...slBase.ingressSecurityRules,
            { protocol: 'all', source: '0.0.0.0/0', description: 'Allow all ingress' }
          ],
          allowAllRules: [1]
        }
      })
    })

    await ensureSignedIn(page)
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await page.locator('[data-instance-row][data-instance-id="v3-inst-1"] [data-btn-firewall]').click()

    const fwModal = page.locator('[data-firewall-modal]')
    await expect(fwModal).toBeVisible()
    await expect(fwModal.locator('[data-firewall-shared-banner]')).toBeVisible()
    await expect(fwModal.locator('[data-firewall-allow-all-card]')).toBeVisible()

    // 1. 底部可折叠「添加自定义规则」使用行内 Radio（零 <select>、零 ? 图标）
    await fwModal.locator('[data-setting-id="firewall-custom-rule"] h2 button').click()
    await expect(fwModal.locator('[data-firewall-protocol-radio] [role="radio"]')).toHaveCount(4)
    await expect(fwModal.locator('select')).toHaveCount(0)
    await expect(fwModal.locator('svg[data-icon="tabler:help-circle"]')).toHaveCount(0)

    // 2. 点击顶部「一键放行全部」→ dry-run → 二次确认 → 10s 撤回条 → 立即执行遇到 409 展示冲突横幅
    await fwModal.locator('[data-firewall-allow-all]').click()
    await expect(page.locator('.modal-pop')).toContainText(/一键放行全部|Allow All/)
    await page.locator('.modal-pop .btn--warning').click()
    await expect(page.locator('[data-undo-bar]')).toBeVisible()
    await page.locator('[data-undo-now]').click()
    await expect(fwModal.locator('[data-firewall-conflict-banner]')).toBeVisible()

    // 3. 再次执行提交成功，按钮切换为「已放行全部」
    await fwModal.locator('[data-firewall-allow-all]').click()
    await page.locator('.modal-pop .btn--warning').click()
    await page.locator('[data-undo-now]').click()
    await expect(fwModal.locator('[data-firewall-conflict-banner]')).toHaveCount(0)
    await expect(fwModal.locator('[data-firewall-allow-all]')).toBeDisabled()

    await page.keyboard.press('Escape')
    // 过滤本次用例刻意模拟的 HTTP 409 ETag 并发冲突日志，断言无任何其他错误
    const unexpected = guard.consoleErrors.filter(e => !e.includes('409 (Conflict)'))
    guard.consoleErrors.splice(0, guard.consoleErrors.length, ...unexpected)
    guard.assertClean('v3-firewall-allow-all-and-409')
  })

  test('V3-4: 账号锁定同配置多次抢机（targetCount=3）与任务队列一键「再抢一台同配置」克隆', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))
    await page.route('**/api/launch/**', r => r.fulfill({
      json: {
        presets: [],
        availabilityDomains: [{ id: 'ad-1', name: 'xxxx:AP-TOKYO-1-AD-1' }, { id: 'ad-2', name: 'xxxx:AP-TOKYO-1-AD-2' }],
        shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 4, memoryInGBs: 24, ocpuOptions: { min: 1, max: 4 }, memoryOptions: { minInGBs: 1, maxInGBs: 24, maxPerOcpuInGBs: 6 } }],
        images: [{ id: 'img-ub-24', displayName: 'Canonical-Ubuntu-24.04-aarch64', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: nowIso }]
      }
    }))
    await page.route('**/api/network/subnets*', r => r.fulfill({ json: { subnets: [] } }))
    await page.route('**/api/quota**', r => r.fulfill({ json: { quotas: [] } }))

    const huntList = [
      {
        id: 'hunt-v3-1', accountId: 'v3-tyo', region: 'ap-tokyo-1', name: 'tyo-arm-multi', displayName: 'tyo-arm-multi',
        state: 'running', targetCount: 3, succeededCount: 1,
        createdInstanceIds: [{ id: 'v3-inst-1', displayName: 'tyo-arm-multi-1' }],
        attempts: 8, intervalSeconds: 60, precheckCapacity: true, lastClass: '', lastError: '',
        lastAd: 'AD-1', lastTryAt: nowIso, nextAt: new Date(Date.now() + 45_000).toISOString(),
        instanceId: 'v3-inst-1', maxAttempts: 0, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        createdAt: nowIso, updatedAt: nowIso, shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, ads: ['AD-1']
      }
    ]
    let createdPayload: Record<string, unknown> | null = null
    let cloneCalled = false

    await page.route('**/api/hunt', async (r) => {
      if (r.request().method() === 'POST') {
        createdPayload = r.request().postDataJSON()
        const task = {
          ...huntList[0]!,
          id: 'hunt-v3-new',
          name: String(createdPayload?.displayName || 'tyo-new'),
          targetCount: Number(createdPayload?.targetCount || 1),
          succeededCount: 0,
          createdInstanceIds: []
        }
        huntList.unshift(task)
        return r.fulfill({ status: 201, json: { task, notice: 'Multi-target hunt created' } })
      }
      return r.fulfill({
        json: {
          tasks: huntList,
          limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 }
        }
      })
    })
    await page.route('**/api/hunt/*/clone', async (r) => {
      cloneCalled = true
      const cloned = {
        ...huntList[0]!,
        id: 'hunt-v3-cloned',
        name: 'tyo-arm-multi-clone',
        targetCount: 1,
        succeededCount: 0,
        createdInstanceIds: []
      }
      huntList.unshift(cloned)
      return r.fulfill({ status: 201, json: { task: cloned } })
    })

    await ensureSignedIn(page)
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })

    // 从 Tokyo Prod 账号卡点击「循环抢机」→ 顶部锁定 [TYO] Tokyo Prod · ap-tokyo-1
    await page.locator('[data-account-card][data-account-id="v3-tyo"]').getByRole('button', { name: /循环抢机/ }).click()
    const modal = page.locator('[data-create-instance-modal]')
    await expect(modal).toBeVisible()
    await expect(page.locator('[data-locked-account-badge]')).toContainText('[TYO]')
    await expect(modal.locator('select')).toHaveCount(0)

    // 选择目标抢机台数「3 台」、磁盘性能 VPU Radio、可用区 Radio 并提交
    await modal.locator('[data-hunt-target-radio]').getByRole('radio', { name: /3 台/ }).click()
    await modal.locator('[data-launch-vpu-radio]').getByRole('radio', { name: /20/ }).click()
    await page.locator('[data-launch-submit]').click()
    await page.locator('.modal-pop .btn--warning').click()
    await page.locator('[data-undo-now]').click()

    await page.waitForURL('**/tasks', { timeout: 10_000 })
    expect(createdPayload).toMatchObject({ accountId: 'v3-tyo', targetCount: 3, vpu: 20 })

    // 任务队列页核验「已成功 1 / 3 台」进度芯片 + 一键「再抢一台同配置」克隆
    const existingCard = page.locator('[data-hunt-task-id="hunt-v3-1"]')
    await expect(existingCard.locator('[data-hunt-progress]')).toContainText('1 / 3')
    await expect(existingCard.locator('[data-hunt-created-list]')).toContainText('tyo-arm-multi-1')
    await existingCard.locator('[data-hunt-clone]').click()
    await expect.poll(() => cloneCalled).toBe(true)
    await expect(page.locator('[data-hunt-task-id="hunt-v3-cloned"]')).toBeVisible()

    guard.assertClean('v3-multi-target-hunt-and-clone')
  })

  test('V3-5: 全部 v2 旧路由零 404 兼容 + 844×390 横屏防火墙弹窗视口占比 >= 65%', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))
    await page.route('**/api/network/**', r => r.fulfill({ json: { securityLists: [{ id: 'sl-tyo-1', displayName: 'Default SL', etag: 'e1', rulesVersion: 'rv1', ingressSecurityRules: [], egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0' }] }], vcns: [], subnets: [], templates: [], publicIps: [] } }))
    await page.route('**/api/storage/**', r => r.fulfill({ json: { bootVolumes: [], volumes: [] } }))
    await page.route('**/api/accounts/*/resources**', r => r.fulfill({ json: { accountId: 'v3-tyo', instances: [], publicIps: [], consoleConnections: [], vcns: [], volumes: [], usage: { armOcpus: 0, armMemoryGb: 0, microInstances: 0, storageGb: 0 }, freeTier: { tier: 'free', armOcpus: 4, armMemoryGb: 24, microInstances: 2, storageGb: 200 }, quota: { region: 'ap-tokyo-1', items: [] }, fetchedAt: nowIso } }))
    await page.route('**/api/billing**', r => r.fulfill({ json: { summaries: [], totals: [], countedAccounts: 0, noPermissionCount: 0, notice: '' } }))
    await page.route('**/api/traffic/summary*', r => r.fulfill({
      json: { window: '30d', totalInBytes: 0, totalOutBytes: 0, freeQuotaBytes: 10 * 1024 ** 4, items: [] }
    }))
    await page.route('**/api/traffic/series*', r => r.fulfill({
      json: { accountId: 'v3-tyo', region: 'ap-tokyo-1', instanceId: 'v3-inst-1', granularity: '1h', window: '24h', points: [], totalInBytes: 0, totalOutBytes: 0, peakInBps: 0, peakOutBps: 0 }
    }))
    await page.route('**/api/hunt**', r => r.fulfill({ json: { tasks: [], limits: { minIntervalSeconds: 60 } } }))
    await page.route('**/api/capacity**', r => r.fulfill({ json: { watches: [], probeIntervalSeconds: 300 } }))
    await page.route('**/api/automation/tasks**', r => r.fulfill({ json: { items: [] } }))
    await page.route('**/api/audit**', r => r.fulfill({ json: { entries: [], hasMore: false } }))
    await page.route('**/api/jobs**', r => r.fulfill({ json: { jobs: [] } }))
    await page.route('**/api/notifications/**', r => r.fulfill({ json: { channels: [], kinds: [], events: [] } }))
    await page.route('**/api/cloudflare/status', r => r.fulfill({ json: { configured: false } }))
    await page.route('**/api/tgbot/config', r => r.fulfill({ json: { enabled: false, hasBotToken: false, hasWebhookSecret: false, chatIds: [], dailyReportEnabled: false, dailyReportHour: 9, dailyReportTimezone: 'Asia/Shanghai' } }))
    await page.route('**/api/accounts/*/password-policy*', r => r.fulfill({ json: { supported: false, reason: 'mock' } }))
    await page.route('**/api/accounts/*/iam/**', r => r.fulfill({ json: { supported: false, users: [], groups: [], policies: [] } }))
    await page.route('**/api/accounts/*/permissions*', r => r.fulfill({ json: { report: null } }))
    await page.route('**/api/accounts/*/regions*', r => r.fulfill({ json: { regions: [{ regionName: 'ap-tokyo-1', isHomeRegion: true }] } }))
    await page.route('**/console-connections*', r => r.fulfill({ json: { connections: [] } }))

    await ensureSignedIn(page)

    const legacyRoutes = [
      '/accounts', '/instances', '/network', '/storage', '/quotas',
      '/hunt', '/capacity', '/ip-rotate', '/rescue', '/billing',
      '/audit', '/terminal', '/iam', '/notifications', '/api-mcp', '/settings'
    ]
    for (const r of legacyRoutes) {
      await page.goto('/#' + r, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-app-shell]')).toBeVisible()
      await expect(page.locator('body')).not.toContainText(/404|Not Found/i)
    }

    // 844×390 横屏打开防火墙居中弹窗，正文高度 >= 65% 视口
    await page.setViewportSize({ width: 844, height: 390 })
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await page.locator('[data-instance-row][data-instance-id="v3-inst-1"] [data-btn-firewall]').click()
    await expect(page.locator('[data-firewall-modal]')).toBeVisible()
    const bodyRatio = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('.modal-panel .db')!.getBoundingClientRect()
      return body.height / window.innerHeight
    })
    expect(bodyRatio).toBeGreaterThanOrEqual(0.65)
    await page.keyboard.press('Escape')

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('v3-legacy-routes-and-landscape')
  })

  test('V3-6: QA Round 1 专项防回流（平铺锁表头+1440无裁切+列左对齐+防火墙无重叠单Primary+横屏>=65%+320/390热区+Toast避让）', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    const summary = buildWorkspaceSummary()
    // 扩充到 24 台实例以完整验证 scrollTop=420 / 650 锁表头与长区域名零左侧裁字
    for (let i = 13; i <= 22; i++) {
      summary.instances.push({
        id: `v3-inst-extra-${i}`, accountId: 'v3-osa', accountName: 'Osaka Lab', accountColor: 2,
        displayName: `osa-long-worker-node-${String(i).padStart(2, '0')}`, region: 'ap-singapore-1',
        availabilityDomain: 'xxxx:AP-SINGAPORE-1-AD-1', lifecycleState: 'RUNNING',
        shape: 'VM.Standard.A1.Flex', ocpus: 2, memoryGb: 12, memoryInGBs: 12,
        bootVolumeGb: 100, vpu: 10, publicIp: `198.51.100.${50 + i}`, privateIp: `10.0.1.${50 + i}`, ipv6: '',
        monthlyEgressGb: 20 + i * 3, openPorts: ['22', '80', '443', '8443'], openPortsKnown: true,
        securityListId: 'sl-tyo-1', securityListName: 'Default SL TYO', securityListIds: ['sl-tyo-1'],
        sharedSubnetInstanceCount: 3, lastError: '', timeCreated: nowIso, createdAt: nowIso
      })
    }
    await page.route('**/api/workspace/summary*', r => r.fulfill({ json: summary }))
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: summary.accounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: summary.instances, sync: {} } }))
    await page.route('**/api/network/security-lists*', r => r.fulfill({
      json: {
        securityLists: [{
          id: 'sl-tyo-1', displayName: 'Default SL TYO', vcnId: 'vcn-1', etag: 'etag-r1', rulesVersion: 'rv-1',
          noEgress: false, allowAllRules: [],
          ingressSecurityRules: [
            { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 443, max: 443 } }, description: 'HTTPS 入口' },
            { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } }, description: 'SSH 管理' }
          ],
          egressSecurityRules: [{ protocol: 'all', destination: '0.0.0.0/0', description: 'Egress' }]
        }]
      }
    }))
    await page.route('**/api/launch/**', r => r.fulfill({
      json: {
        presets: [],
        availabilityDomains: [{ id: 'ad-1', name: 'xxxx:AP-TOKYO-1-AD-1' }],
        shapes: [{ shape: 'VM.Standard.A1.Flex', isFlexible: true, ocpus: 4, memoryInGBs: 24, ocpuOptions: { min: 1, max: 4 }, memoryOptions: { minInGBs: 1, maxInGBs: 24, maxPerOcpuInGBs: 6 } }],
        images: [{ id: 'img-ub-24', displayName: 'Canonical-Ubuntu-24.04-aarch64', operatingSystem: 'Ubuntu', operatingSystemVersion: '24.04', timeCreated: nowIso }]
      }
    }))
    await page.route('**/api/network/subnets*', r => r.fulfill({ json: { subnets: [] } }))
    await page.route('**/api/quota**', r => r.fulfill({ json: { quotas: [] } }))

    await ensureSignedIn(page)

    // 1. P1-02: 分组表第 1 / 3 列严格左对齐（非居中漂移）
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-account-subtable]').first()).toBeVisible()
    const groupedAlign = await page.evaluate(() => {
      const sub = document.querySelector<HTMLElement>('[data-account-subtable]')!
      const th0 = sub.querySelector<HTMLElement>('.wb-th[data-col="instance"]')!.getBoundingClientRect()
      const row = sub.querySelector<HTMLElement>('[data-instance-row]')!
      const td0Btn = row.querySelector<HTMLElement>('.wb-inst-name')!.getBoundingClientRect()
      const th2 = sub.querySelector<HTMLElement>('.wb-th[data-col="spec"]')!.getBoundingClientRect()
      const td2Span = row.querySelectorAll<HTMLElement>('.wb-td')[2]!.querySelector<HTMLElement>('span')!.getBoundingClientRect()
      return {
        col0Diff: Math.abs(td0Btn.left - (th0.left + 10)),
        col2Diff: Math.abs(td2Span.left - (th2.left + 10))
      }
    })
    expect(groupedAlign.col0Diff, 'Grouped col 0 must be left-aligned with header').toBeLessThanOrEqual(4)
    expect(groupedAlign.col2Diff, 'Grouped col 2 must be left-aligned with header').toBeLessThanOrEqual(4)

    // 2. P1-01 & P1-02: 平铺表 1440px 零横向裁切 + 纵滚 420/650 锁表头不滑入 topDock 下且不滚出视口 + 首列零左裁字
    await page.goto('/#/?view=flat', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-flat-table]')).toBeVisible()
    await expect(page.locator('[data-flat-row]')).toHaveCount(20)

    const flatMetrics = await page.evaluate(() => {
      const table = document.querySelector<HTMLElement>('[data-flat-table]')!
      const bodyScroll = table.querySelector<HTMLElement>('.wb-tbody-scroll')!
      const tableRect = table.getBoundingClientRect()
      const firstRow = table.querySelector<HTMLElement>('[data-flat-row]')!
      const actionBtns = Array.from(firstRow.querySelectorAll<HTMLElement>('[data-row-actions] button'))
      const maxActionRight = Math.max(...actionBtns.map(b => b.getBoundingClientRect().right))
      const th0 = table.querySelector<HTMLElement>('.wb-th[data-col="accountInstance"]')!.getBoundingClientRect()
      const subline = firstRow.querySelector<HTMLElement>('.wb-td--col > span.mono')!.getBoundingClientRect()
      return {
        horizontalOverflow: bodyScroll.scrollWidth - bodyScroll.clientWidth,
        actionBtnCount: actionBtns.length,
        actionsClipped: maxActionRight > Math.min(window.innerWidth, tableRect.right) + 1,
        sublineLeftDiff: Math.abs(subline.left - (th0.left + 10))
      }
    })
    expect(flatMetrics.horizontalOverflow, 'Flat table default widths must fit 1440px without horizontal scroll').toBeLessThanOrEqual(1)
    expect(flatMetrics.actionBtnCount).toBe(4)
    expect(flatMetrics.actionsClipped, 'All 4 action buttons must be visible at 1440px').toBe(false)
    expect(flatMetrics.sublineLeftDiff, 'Flat table first column subline must align flush left').toBeLessThanOrEqual(4)

    for (const scrollTop of [420, 650]) {
      const stickyCheck = await page.evaluate((y) => {
        const scroller = document.querySelector<HTMLElement>('.shell__content')!
        scroller.scrollTop = y
        const band = document.querySelector<HTMLElement>('[data-flat-sticky-band]')!
        const bandRect = band.getBoundingClientRect()
        const bandBg = getComputedStyle(band).backgroundColor
        const topDock = document.querySelector<HTMLElement>('[data-pagination-dock="top"]')!.getBoundingClientRect()
        const thead = document.querySelector<HTMLElement>('[data-flat-table] .wb-thead--sticky')!.getBoundingClientRect()
        return {
          actualScrollTop: Math.round(scroller.scrollTop),
          bandTop: Math.round(bandRect.top),
          bandBottom: Math.round(bandRect.bottom),
          bandOpaque: bandBg !== 'transparent' && !bandBg.includes('rgba(0, 0, 0, 0)'),
          topDockTop: Math.round(topDock.top),
          topDockBottom: Math.round(topDock.bottom),
          theadTop: Math.round(thead.top),
          theadBottom: Math.round(thead.bottom),
          vh: window.innerHeight
        }
      }, scrollTop)
      expect(stickyCheck.actualScrollTop).toBeGreaterThanOrEqual(scrollTop - 40)
      expect(stickyCheck.bandOpaque, 'Sticky band must mask 8px breathing gaps with opaque canvas background').toBe(true)
      expect(stickyCheck.bandTop, 'Sticky band must shield 8px gap above topDock').toBeLessThanOrEqual(stickyCheck.topDockTop - 6)
      expect(stickyCheck.bandBottom, 'Sticky band must cover gap through thead').toBeGreaterThanOrEqual(stickyCheck.theadBottom - 1)
      expect(stickyCheck.theadTop, `thead must stay below topDock + 4px at scrollTop=${scrollTop}`).toBeGreaterThanOrEqual(stickyCheck.topDockBottom + 4)
      expect(stickyCheck.theadBottom, `thead must stay inside viewport at scrollTop=${scrollTop}`).toBeLessThanOrEqual(stickyCheck.vh)
    }

    // 3. P1-03: 防火墙弹窗行内编辑无输入重叠 + 同屏 Primary <= 1
    await page.locator('[data-flat-row]').first().locator('[data-btn-firewall]').click()
    const fwModal = page.locator('[data-firewall-modal]')
    await expect(fwModal).toBeVisible()
    await expect(fwModal.locator('[data-firewall-allow-all]')).toHaveClass(/btn--warning/)
    expect(await fwModal.locator('.btn--primary:visible').count()).toBeLessThanOrEqual(1)

    await fwModal.locator('.fw-row button', { hasText: /编辑|Edit/ }).first().click()
    const editRow = fwModal.locator('[data-firewall-inline-edit]')
    await expect(editRow).toBeVisible()
    expect(await fwModal.locator('.btn--primary:visible').count()).toBeLessThanOrEqual(1)

    const editOverlap = await editRow.evaluate((el) => {
      const portInput = el.querySelector<HTMLElement>('.fw-port-input-row input')!.getBoundingClientRect()
      const allCheck = el.querySelector<HTMLElement>('.fw-port-input-row label')!.getBoundingClientRect()
      const noteInput = el.querySelectorAll<HTMLElement>('.fw-edit-grid > .field:last-child input')[0]!.getBoundingClientRect()
      const overlaps = (a: DOMRect, b: DOMRect) =>
        a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1
      return {
        portVsCheck: overlaps(portInput, allCheck),
        checkVsNote: overlaps(allCheck, noteInput),
        portVsNote: overlaps(portInput, noteInput)
      }
    })
    expect(editOverlap.portVsCheck, 'Port input must not overlap All checkbox').toBe(false)
    expect(editOverlap.checkVsNote, 'All checkbox must not overlap Note input').toBe(false)
    expect(editOverlap.portVsNote, 'Port input must not overlap Note input').toBe(false)

    // 4. P1-04: 844×390 横屏防火墙弹窗正文高度占比 >= 65%（含 MaskedText 小眼睛）
    await page.setViewportSize({ width: 844, height: 390 })
    const landscapeRatio = await page.evaluate(() => {
      const body = document.querySelector<HTMLElement>('.modal-panel .db')!.getBoundingClientRect()
      return body.height / window.innerHeight
    })
    expect(landscapeRatio, 'Landscape firewall modal body ratio must be >= 0.65').toBeGreaterThanOrEqual(0.65)
    await page.keyboard.press('Escape')

    // 5. P2-05 / T2-P1-4: 桌面端打开创建实例 Modal 时，可见 Toast 锚定右下角底部，绝不遮挡弹窗右上角关闭钮 ×、底栏主按钮或左侧「探测实时库存」按钮
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await page.locator('[data-instance-row] .wb-ip-chip').first().click()
    await expect(page.locator('[data-toast-stack] [role="status"]')).toBeVisible()
    await page.locator('[data-account-card][data-account-id="v3-tyo"]').getByRole('button', { name: /循环抢机/ }).click()
    await expect(page.locator('[data-create-instance-modal]')).toBeVisible()
    const toastCheck = await page.evaluate(() => {
      const probe = document.querySelector<HTMLElement>('[data-launch-probe]')!.getBoundingClientRect()
      const modal = document.querySelector<HTMLElement>('.modal-panel')!.getBoundingClientRect()
      const stack = document.querySelector<HTMLElement>('[data-toast-stack]')!
      const toastCard = stack.querySelector<HTMLElement>('[role="status"]')!.getBoundingClientRect()
      const anchor = stack.getAttribute('data-toast-anchor')
      const overlaps = (a: DOMRect, b: DOMRect) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      return {
        anchor,
        overlapsProbe: overlaps(toastCard, probe),
        overlapsModal: overlaps(toastCard, modal),
        toastTop: Math.round(toastCard.top),
        toastLeft: Math.round(toastCard.left)
      }
    })
    expect(toastCheck.anchor).toBe('bottom-right')
    expect(toastCheck.overlapsProbe, 'Visible Toast must not overlap Probe Live Capacity button').toBe(false)
    expect(toastCheck.overlapsModal, 'Visible Toast at 1440px must sit cleanly outside modal').toBe(false)
    expect(toastCheck.toastTop).toBeGreaterThanOrEqual(60)
    await page.keyboard.press('Escape')

    // 6. P1-05: 320×568 概览折叠头零重叠；390×844 全部可见非开关非 .mk__btn 控件热区 >= 44×44px
    await page.setViewportSize({ width: 320, height: 568 })
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    const narrow320 = await page.evaluate(() => {
      const trigger = document.querySelector<HTMLElement>('.wb-overview-trigger')!.getBoundingClientRect()
      const toggle = document.querySelector<HTMLElement>('[data-overview-toggle]')!.getBoundingClientRect()
      const countHidden = getComputedStyle(document.querySelector<HTMLElement>('.wb-overview-count')!).display === 'none'
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        overlap: trigger.right > toggle.left + 1,
        countHidden
      }
    })
    expect(narrow320.overflow).toBeLessThanOrEqual(0)
    expect(narrow320.overlap, '320px overview header must not overlap toggle button').toBe(false)
    expect(narrow320.countHidden).toBe(true)

    await page.setViewportSize({ width: 390, height: 844 })
    const touchViolations = await page.evaluate(() => {
      const bad: Array<{ text: string; cls: string; w: number; h: number }> = []
      const btns = Array.from(document.querySelectorAll<HTMLElement>('.page button, header.top button'))
      for (const b of btns) {
        if (b.getAttribute('role') === 'switch' || b.classList.contains('mk__btn')) continue
        if (b.closest('[inert]')) continue
        const st = getComputedStyle(b)
        const r = b.getBoundingClientRect()
        if (st.display === 'none' || st.visibility === 'hidden' || r.width === 0 || r.height === 0) continue
        if (Math.round(r.width) < 44 || Math.round(r.height) < 44) {
          bad.push({ text: (b.textContent || '').trim().slice(0, 24), cls: b.className.slice(0, 40), w: Math.round(r.width), h: Math.round(r.height) })
        }
      }
      return bad
    })
    expect(touchViolations, `390px mobile touch target violations: ${JSON.stringify(touchViolations)}`).toEqual([])

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('v3-qa-round1-regression')
  })

  test('V3-7: L1 页面缓存切页零重查、OCI 友好手动刷新+冷却倒计时、配额超时温和提示不报红与 390px 账号头零擦边', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => {
      localStorage.setItem('cfoci-locale', 'zh-CN')
      // 模拟老浏览器存过的旧高频 60s 档位，验证启动时自动降级迁移回 0（手动）
      localStorage.setItem('cfoci-wb-refresh-sec', '60')
    })

    const baseSummary = buildWorkspaceSummary()
    const cleanAccounts = baseSummary.accounts.filter(a => a.id !== 'v3-bad').map(a => {
      if (a.id === 'v3-osa') {
        return {
          ...a,
          status: 'ok',
          statusMessage: '',
          lastError: '',
          syncState: 'partial' as const,
          syncWarning: 'ap-osaka-1 配额查询超时，已沿用上次缓存',
          syncedAt: Date.now(),
          quotaSyncedAt: Date.now() - 120_000,
          cooldownUntil: null as number | null,
          cooldownRemainingSec: 0,
          rateLimited: false
        }
      }
      return {
        ...a,
        syncState: 'cached' as const,
        syncWarning: '',
        syncedAt: Date.now(),
        quotaSyncedAt: Date.now(),
        cooldownUntil: null as number | null,
        cooldownRemainingSec: 0,
        rateLimited: false
      }
    })
    const cleanInstances = baseSummary.instances.filter(i => i.accountId !== 'v3-bad')

    const summaryRequests: Array<{ refresh: string | null; accountId: string | null }> = []
    await page.route('**/api/workspace/summary*', r => {
      const url = new URL(r.request().url())
      const refresh = url.searchParams.get('refresh')
      const accountId = url.searchParams.get('accountId')
      summaryRequests.push({ refresh, accountId })
      const isForce = refresh === 'true'
      const accountsPayload = cleanAccounts.map(a => {
        if (isForce && (!accountId || accountId === a.id)) {
          return {
            ...a,
            syncState: a.id === 'v3-osa' ? 'partial' : 'fresh',
            cooldownUntil: Date.now() + 45_000,
            cooldownRemainingSec: 45
          }
        }
        return a
      })
      const allCooling = accountsPayload.every(a => (a.cooldownRemainingSec ?? 0) > 0)
      return r.fulfill({
        json: {
          accounts: accountsPayload,
          instances: cleanInstances,
          meta: {
            cached: !isForce,
            syncedAt: Date.now(),
            cooldownRemainingSec: allCooling ? 45 : 0,
            rateLimited: false,
            warnings: ['ap-osaka-1 配额查询超时，已沿用上次缓存'],
            ...(accountId ? { refreshedAccountId: accountId } : {})
          }
        }
      })
    })
    await page.route('**/api/accounts', r => r.fulfill({ json: { accounts: cleanAccounts } }))
    await page.route(/\/api\/instances(\?.*)?$/, r => r.fulfill({ json: { instances: cleanInstances, sync: {} } }))
    await page.route('**/api/hunt**', r => r.fulfill({ json: { tasks: [], limits: { minIntervalSeconds: 60 } } }))

    await ensureSignedIn(page)
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-account-card][data-account-id="v3-osa"]')).toBeVisible()
    expect(summaryRequests).toHaveLength(1)
    expect(summaryRequests[0]).toEqual({ refresh: null, accountId: null })

    // 1. RefreshControlBar 旧 60s 自动降级为 手动(0)，档位仅 手动/5分/15分/30分，状态胶囊为部分缓存
    const migrated = await page.evaluate(() => localStorage.getItem('cfoci-wb-refresh-sec'))
    expect(migrated).toBe('0')
    const intervalRadios = page.locator('[data-refresh-interval-radio] [role="radio"]')
    await expect(intervalRadios).toHaveCount(4)
    await expect(intervalRadios.nth(0)).toHaveAttribute('aria-checked', 'true')
    await expect(page.locator('[data-refresh-status-pill]')).toContainText('部分缓存（配额超时已沿用缓存）')

    // 2. 配额超时绝不误判为账号异常：顶部 KPI 显示「全部在线」，Osaka 卡温和胶囊展示缓存提示且无红底告警
    await expect(page.locator('[data-global-overview]')).toContainText('全部在线')
    await expect(page.locator('[data-global-overview]')).not.toContainText('1 异常')
    const osaCard = page.locator('[data-account-card][data-account-id="v3-osa"]')
    await expect(osaCard.locator('[data-account-sync-warning]')).toContainText('ap-osaka-1 配额查询超时，已沿用上次缓存')
    await expect(osaCard.locator('[role="alert"]')).toHaveCount(0)

    // 3. 切路由到任务队列再切回工作台 → 命中 L1 前端缓存，0 次多余远端 summary 请求
    await page.goto('/#/tasks', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-app-shell]')).toBeVisible()
    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await expect(osaCard).toBeVisible()
    expect(summaryRequests, 'Returning from /tasks within 60s must hit L1 cache with 0 extra fetches').toHaveLength(1)

    // 4. 点击 Osaka 专属「重试刷新」→ 精准发 ?refresh=true&accountId=v3-osa：仅锁定该账号按钮，绝不锁死顶部全局刷新
    await osaCard.locator('[data-account-retry-btn]').click()
    await expect.poll(() => summaryRequests.length).toBe(2)
    expect(summaryRequests[1]).toEqual({ refresh: 'true', accountId: 'v3-osa' })
    await expect(osaCard.locator('[data-account-retry-btn]')).toBeDisabled()
    await expect(osaCard.locator('[data-account-retry-btn]')).toContainText(/冷却 \d+s/)
    await expect(page.locator('[data-refresh-btn]')).toBeEnabled()

    // 4b. 主动点击顶部全局刷新 → 全部启用账号均进入冷却后，顶部全局按钮才进入冷却禁用态
    await page.locator('[data-refresh-btn]').click()
    await expect.poll(() => summaryRequests.length).toBe(3)
    expect(summaryRequests[2]).toEqual({ refresh: 'true', accountId: null })
    await expect(page.locator('[data-refresh-btn]')).toBeDisabled()
    await expect(page.locator('[data-refresh-btn]')).toContainText(/冷却 \d+s/)

    // 5. Round 3 P3 验收：1440px 权限徽标可见；390px 窄屏隐藏次要权限徽标，账号头零裁切零擦边（浅/深双主题）
    await expect(page.locator('[data-account-card][data-account-id="v3-tyo"] [data-account-perm-chip]')).toBeVisible()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(300)
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => {
        document.documentElement.classList.toggle('dark', t === 'dark')
        document.documentElement.setAttribute('data-theme', t)
      }, theme)
      const headAudit = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-account-card]'))
        const permHidden = cards.every(c => {
          const chip = c.querySelector<HTMLElement>('[data-account-perm-chip]')
          return !chip || getComputedStyle(chip).display === 'none'
        })
        const clipIssues: string[] = []
        for (const c of cards) {
          const id = c.getAttribute('data-account-id') || ''
          const header = c.querySelector<HTMLElement>('header')!
          const hr = header.getBoundingClientRect()
          if (header.scrollWidth > header.clientWidth + 1) {
            clipIssues.push(`${id}:header-overflow(${header.scrollWidth}>${header.clientWidth})`)
          }
          const visibleChildren = Array.from(header.querySelectorAll<HTMLElement>('.acct-head__left > *'))
          for (const ch of visibleChildren) {
            const st = getComputedStyle(ch)
            if (st.display === 'none' || st.visibility === 'hidden') continue
            const r = ch.getBoundingClientRect()
            if (r.width === 0) continue
            if (r.right > hr.right + 0.5) {
              clipIssues.push(`${id}:child-clipped(${ch.textContent?.trim()}:${Math.round(r.right)}>${Math.round(hr.right)})`)
            }
          }
        }
        return {
          permHidden,
          clipIssues,
          docOverflow: document.documentElement.scrollWidth - window.innerWidth
        }
      })
      expect(headAudit.permHidden, `390px (${theme}): permScore chip must be hidden`).toBe(true)
      expect(headAudit.clipIssues, `390px (${theme}): zero account header clipping/graze`).toEqual([])
      expect(headAudit.docOverflow, `390px (${theme}): zero horizontal overflow`).toBeLessThanOrEqual(0)
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('v3-cache-throttle-timeout-and-390px-p3')
  })

  test('Goal UX 回归 A：慢网切页与切子标签零白屏（0ms 顶部面包屑 + 3px 顶层快闪进度条 + 骨架占位）', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    // 拦截目标页面的业务 API 注入 650ms 延迟，复现慢网切页与切子标签等待期
    await page.route('**/api/hunt**', async (route) => {
      await new Promise(resolve => setTimeout(resolve, 650))
      await route.fulfill({ json: { tasks: [], limits: { minIntervalSeconds: 60, defaultIntervalSeconds: 60, warnIntervalSeconds: 60, maxTargetCount: 20 } } })
    })
    await page.route('**/api/capacity**', async (route) => {
      await new Promise(resolve => setTimeout(resolve, 650))
      await route.fulfill({ json: { watches: [], probeIntervalSeconds: 300 } })
    })

    await page.goto('/#/', { waitUntil: 'domcontentloaded' })
    await waitForAppShell(page)

    // 1. 点击侧栏「任务队列」导航项
    const tasksNav = page.locator('.side__item').filter({ hasText: /任务队列|Task Queue/ }).first()
    await expect(tasksNav).toBeVisible()
    await tasksNav.click()

    // 0ms 阶段（远早于 650ms API 返回）：顶部面包屑立即显示目标路径，视口顶层快闪进度条亮起且符合尺寸/层级红线，主体区非白屏
    await expect(page.locator('.top__crumbs')).toContainText(/任务队列|Task Queue/, { timeout: 250 })
    const bar = page.locator('[data-global-progress]')
    await expect(bar).toHaveClass(/is-on/, { timeout: 300 })

    const barMetrics = await bar.evaluate((el) => {
      const st = getComputedStyle(el)
      const rect = el.getBoundingClientRect()
      return {
        position: st.position,
        top: Math.round(rect.top),
        height: rect.height,
        zIndex: Number(st.zIndex) || 0,
        mainHasContent: (document.querySelector('main')?.innerText?.trim().length ?? 0) > 0 ||
          Boolean(document.querySelector('main [data-page-skeleton], main .sk-row, main .skeleton'))
      }
    })
    expect(barMetrics.position).toBe('fixed')
    expect(barMetrics.top).toBe(0)
    expect(barMetrics.height).toBeGreaterThanOrEqual(3)
    expect(barMetrics.zIndex).toBeGreaterThanOrEqual(9000)
    expect(barMetrics.mainHasContent).toBe(true)

    // 2. 在任务队列页点击「容量雷达」子标签，0ms 顶部面包屑末级与顶部快闪进度条同步响应
    const capTab = page.getByRole('radio', { name: /容量雷达|容量监控|Capacity/i }).first()
    await expect(capTab).toBeVisible({ timeout: 5_000 })
    await capTab.click()
    await expect(page.locator('.top__crumbs')).toContainText(/容量雷达|容量监控|Capacity/i, { timeout: 250 })
    await expect(bar).toHaveClass(/is-on/, { timeout: 300 })

    // 等待延迟请求结束，进度条自动归位熄灭
    await expect(bar).not.toHaveClass(/is-on/, { timeout: 4_000 })
    await page.unroute('**/api/hunt**')
    await page.unroute('**/api/capacity**')
    guard.assertClean('goal-ux-zero-blank-screen')
  })

  test('Goal UX 回归 B：AddAccountDrawer 一次性解析即清 + A 401 失效后不关窗粘贴部分 B 配置零残留', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    await page.route('**/api/accounts/parse-config', async (route) => {
      const body = route.request().postDataJSON() as { text?: string; raw?: string }
      const raw = body?.text ?? body?.raw ?? ''
      if (raw.includes('account-a-demo')) {
        return route.fulfill({
          json: {
            profiles: [{
              name: 'DEFAULT',
              userOcid: 'ocid1.user.oc1..account-a-demo',
              tenancyOcid: 'ocid1.tenancy.oc1..account-a-demo',
              fingerprint: 'aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff',
              region: 'ap-tokyo-1',
              keyFile: '~/.oci/account-a.pem',
              hasPassPhrase: false,
              complete: true,
              missing: null,
              suggestedCode: 'TYO'
            }]
          }
        })
      }
      return route.fulfill({
        json: {
          profiles: [{
            name: 'DEFAULT',
            userOcid: 'ocid1.user.oc1..account-b-demo',
            tenancyOcid: 'ocid1.tenancy.oc1..account-b-demo',
            fingerprint: '',
            region: '',
            keyFile: '',
            hasPassPhrase: false,
            complete: false,
            missing: ['fingerprint', 'region'],
            suggestedCode: ''
          }]
        }
      })
    })
    await page.route('**/api/accounts/check-draft', (route) =>
      route.fulfill({
        json: {
          ok: false,
          steps: [{ key: 'auth', label: '身份鉴权', ok: false, detail: '401 NotAuthenticated' }],
          errorCode: 'NotAuthenticated',
          errorText: '401 NotAuthenticated · 账号可能已失效',
          accountMayBeInvalid: true,
          advice: '账号可能已失效'
        }
      })
    )

    await page.goto('/#/accounts', { waitUntil: 'domcontentloaded' })
    await page.locator('header.page-head .btn--primary').click()
    const modal = page.locator('.modal-panel')
    await expect(modal).toBeVisible()

    // 1. 粘贴 A 全量配置并点击「解析并填充」→ 粘贴框立即清空，A 字段与别名生效
    const pasteBox = modal.locator('[data-config-paste]')
    await pasteBox.fill('[DEFAULT]\nuser=ocid1.user.oc1..account-a-demo\ntenancy=ocid1.tenancy.oc1..account-a-demo\nfingerprint=aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff\nregion=ap-tokyo-1')
    await modal.locator('[data-parse-config-btn]').click()

    await expect(pasteBox).toHaveValue('')
    await expect(modal.locator('[data-parse-feedback]')).toBeVisible()
    await expect(modal.locator('[data-account-field="region"]')).toHaveValue('ap-tokyo-1')
    await expect(modal.locator('[data-account-field="fingerprint"]')).toHaveValue('aa:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff')
    await expect(modal.locator('#acct-alias')).not.toHaveValue('')

    // 2. 上传 A 的有效 .pem 私钥并触发模拟 401「账号可能已失效」报错
    const demoPem = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A', '-----END ' + 'PRIVATE KEY-----'].join('\n')
    await modal.locator('.dropzone [type=file]').setInputFiles({
      name: 'account-a.pem',
      mimeType: 'text/plain',
      buffer: Buffer.from(demoPem)
    })
    await expect(modal.locator('.dropzone')).toContainText('account-a.pem')
    await modal.locator('[data-test-account-btn]').click()
    await expect(modal.locator('[data-account-invalid-banner]')).toBeVisible()
    await expect(modal.locator('[data-account-invalid-banner]')).toContainText(/失效|invalid/i)

    // 3. 不关闭弹窗，直接粘贴仅含 user/tenancy（缺 region/fingerprint）的 B 配置并解析
    await pasteBox.fill('[DEFAULT]\nuser=ocid1.user.oc1..account-b-demo\ntenancy=ocid1.tenancy.oc1..account-b-demo')
    await modal.locator('[data-parse-config-btn]').click()

    // 断言粘贴框再次立即清空，A 的旧字段/私钥/文件名/别名/401 报错 100% 清零，仅剩 B 的新值
    await expect(pasteBox).toHaveValue('')
    await expect(modal.locator('[data-account-field="user"]')).toHaveValue('ocid1.user.oc1..account-b-demo')
    await expect(modal.locator('[data-account-field="tenancy"]')).toHaveValue('ocid1.tenancy.oc1..account-b-demo')
    await expect(modal.locator('[data-account-field="region"]')).toHaveValue('')
    await expect(modal.locator('[data-account-field="fingerprint"]')).toHaveValue('')
    await expect(modal.locator('#acct-alias')).toHaveValue('')
    await expect(modal.locator('#pem')).toHaveValue('')
    await expect(modal.locator('.dropzone')).not.toContainText('account-a.pem')
    await expect(modal.locator('[data-account-invalid-banner]')).toHaveCount(0)

    await page.keyboard.press('Escape')
    await page.unroute('**/api/accounts/parse-config')
    await page.unroute('**/api/accounts/check-draft')
    guard.assertClean('goal-ux-add-account-atomic-cascade-reset')
  })

  test('Goal UX 回归 C：P0 深色画布零荧光绿泄漏 + 减弱动效全站可见 + P1-2 390/320px 移动端慢网面包屑宽度', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => localStorage.setItem('cfoci-locale', 'zh-CN'))
    await ensureSignedIn(page)

    // 1. P0-1: 深色模式下 html / body 不得被进度条渐变或荧光阴影污染
    await setTheme(page, 'dark')
    await page.waitForTimeout(80)
    const darkCanvas = await page.evaluate(() => {
      const hs = getComputedStyle(document.documentElement)
      const bs = getComputedStyle(document.body)
      return {
        htmlBgImg: hs.backgroundImage,
        bodyBgImg: bs.backgroundImage,
        htmlShadow: hs.boxShadow
      }
    })
    expect(darkCanvas.htmlBgImg, 'Dark mode html must have backgroundImage: none').toBe('none')
    expect(darkCanvas.bodyBgImg, 'Dark mode body must not leak green gradient').toBe('none')
    expect(darkCanvas.htmlShadow, 'Dark mode html must not have green glow boxShadow').toBe('none')

    // 2. P0-2: 开启「减弱动效」（data-motion="reduced"）后 html / body 保持 opacity: 1，绝不隐身锁死
    await page.goto('/#/settings?section=general', { waitUntil: 'domcontentloaded' })
    const reduceSwitch = page.getByRole('switch', { name: /减弱动效|Reduce motion/i })
    await expect(reduceSwitch).toBeVisible({ timeout: 10_000 })
    if ((await reduceSwitch.getAttribute('aria-checked')) !== 'true') {
      await reduceSwitch.click()
    }
    await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced')
    const reducedState = await page.evaluate(() => ({
      htmlOpacity: getComputedStyle(document.documentElement).opacity,
      bodyOpacity: getComputedStyle(document.body).opacity
    }))
    expect(reducedState.htmlOpacity, 'Reduced motion html opacity must remain 1').toBe('1')
    expect(reducedState.bodyOpacity, 'Reduced motion body opacity must remain 1').toBe('1')

    // 恢复动效与浅色主题，避免影响后续测试
    await reduceSwitch.click()
    await expect(page.locator('html')).not.toHaveAttribute('data-motion', 'reduced')
    await setTheme(page, 'light')

    // 3. P1-2: 390px 与 320px 移动端慢网切页加载期，.top__here 宽度达标（390px >= 120px、320px >= 72px）且零截断零溢出
    for (const vp of [
      { width: 390, height: 844, minHereWidth: 120 },
      { width: 320, height: 568, minHereWidth: 72 }
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.goto('/#/', { waitUntil: 'domcontentloaded' })
      // SettingsView 挂载时触发 GET /api/auth/me（走受 globalProgressActive 追踪的 http.get），延迟 700ms 以观测加载态顶栏布局
      const slowAuthHandler = async (route: import('@playwright/test').Route) => {
        await new Promise(resolve => setTimeout(resolve, 700))
        await route.continue()
      }
      await page.route('**/api/auth/me**', slowAuthHandler)
      await page.locator('.top__menu').click()
      const settingsNav = page.locator('aside.side .side__item').filter({ hasText: /系统设置|Settings/ }).first()
      await expect(settingsNav).toBeVisible()
      await settingsNav.click()

      await expect(page.locator('.top__here')).toContainText(/常规与策略|General/i, { timeout: 600 })
      const loadingPill = page.locator('[data-breadcrumb-loading]')
      await expect(loadingPill).toBeVisible({ timeout: 600 })

      const mobileMetrics = await page.evaluate(() => {
        const here = document.querySelector<HTMLElement>('.top__here')!
        const hereRect = here.getBoundingClientRect()
        const pill = document.querySelector<HTMLElement>('[data-breadcrumb-loading]')!
        const pillRect = pill.getBoundingClientRect()
        const topButtons = Array.from(document.querySelectorAll<HTMLElement>('header.top button'))
          .filter(el => {
            const st = getComputedStyle(el)
            const r = el.getBoundingClientRect()
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0
          })
          .map(el => {
            const r = el.getBoundingClientRect()
            return { w: Math.round(r.width), h: Math.round(r.height) }
          })
        return {
          hereWidth: Math.round(hereRect.width),
          hereTruncated: here.scrollWidth > here.clientWidth + 1,
          pillWidth: Math.round(pillRect.width),
          pillAriaLabel: pill.getAttribute('aria-label') || '',
          docOverflow: document.documentElement.scrollWidth - window.innerWidth,
          topButtons
        }
      })

      expect(mobileMetrics.hereWidth, `${vp.width}px .top__here visible width`).toBeGreaterThanOrEqual(vp.minHereWidth)
      expect(mobileMetrics.hereTruncated, `${vp.width}px .top__here must not truncate 常规与策略`).toBe(false)
      expect(mobileMetrics.pillWidth, `${vp.width}px compact loading indicator width <= 18px`).toBeLessThanOrEqual(18)
      expect(mobileMetrics.pillAriaLabel.length, `${vp.width}px loading indicator must preserve aria-label`).toBeGreaterThan(0)
      expect(mobileMetrics.docOverflow, `${vp.width}px zero horizontal overflow`).toBeLessThanOrEqual(0)
      for (const b of mobileMetrics.topButtons) {
        expect(b.w, `${vp.width}px top button width >= 44px`).toBeGreaterThanOrEqual(44)
        expect(b.h, `${vp.width}px top button height >= 44px`).toBeGreaterThanOrEqual(44)
      }
      await page.unroute('**/api/auth/me**', slowAuthHandler)
      await expect(loadingPill).toHaveCount(0, { timeout: 2_000 })
    }

    await page.setViewportSize({ width: 1440, height: 900 })
    guard.assertClean('goal-ux-p0-dark-reduced-motion-and-mobile-breadcrumb')
  })
})
