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
  const toggle = page.locator('[data-theme-toggle]')
  await expect(toggle).toBeVisible()
  for (let i = 0; i < 4; i++) {
    const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
    if ((target === 'dark' && isDark) || (target === 'light' && !isDark)) {
      return
    }
    await toggle.click()
  }
  const finalDark = await page.evaluate(() => document.documentElement.classList.contains('dark'))
  expect(finalDark).toBe(target === 'dark')
}

async function ensureSignedIn(page: Page) {
  await page.goto('/#/login', { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(300)
  if (page.url().includes('/overview')) return

  const setupConfirm = page.locator('#p2')
  if (await setupConfirm.isVisible().catch(() => false)) {
    await page.locator('#u').fill(ADMIN_USER)
    await page.locator('#p').fill(ADMIN_PASS)
    await setupConfirm.fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()

    // 首次设置后可能进入 TOTP 绑定引导，点击跳过进入总览
    const skipBtn = page.locator('.login__skip')
    await expect(skipBtn).toBeVisible({ timeout: 10_000 })
    await skipBtn.click()
    await page.waitForURL('**/overview', { timeout: 10_000 })
    return
  }

  const loginUser = page.locator('#u2')
  if (await loginUser.isVisible().catch(() => false)) {
    await loginUser.fill(ADMIN_USER)
    await page.locator('#p3').fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL('**/overview', { timeout: 10_000 })
  }
}

test.describe.serial('CF-OCI Wave 6 E2E Smoke Suite', () => {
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

    // 跳过可选 TOTP 绑定进入控制台
    const skipBtn = page.locator('.login__skip')
    await expect(skipBtn).toBeVisible({ timeout: 10_000 })
    await skipBtn.click()
    await page.waitForURL('**/overview', { timeout: 10_000 })

    // 刷新持久化校验
    await page.reload({ waitUntil: 'networkidle' })
    await expect(page).toHaveURL(/\/overview/)
    await expect(page.locator('[data-theme-toggle]')).toBeVisible()

    // 退出登录
    await page.locator('.top__avatar').click()
    await page.locator('.top__pop-row--danger').click()
    await page.waitForURL('**/login', { timeout: 10_000 })
    await expect(page.locator('#u2')).toBeVisible()

    // 重新登录
    await page.locator('#u2').fill(ADMIN_USER)
    await page.locator('#p3').fill(ADMIN_PASS)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL('**/overview', { timeout: 10_000 })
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
    await expect(firstOption).toBeVisible()
    await firstOption.click()
    await page.waitForURL('**/api-mcp', { timeout: 10_000 })

    guard.assertClean('command-palette')
  })

  test('4. TG Bot 未配 Token 强依赖锁定（fieldset[disabled][inert]）与 Passkey 裸 IP 折叠门禁', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    // 检查 TG Bot 未配 Token 时启用交互控制与日报区块存在真实 fieldset[disabled][inert]
    await page.goto('/#/settings?section=notify', { waitUntil: 'domcontentloaded' })
    const tgSection = page.locator('[data-setting-id="setting-tgbot"]')
    await expect(tgSection).toBeVisible()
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
    expect(focusCheck.fieldsetCount).toBeGreaterThanOrEqual(2)
    expect(focusCheck.inspected).toBeGreaterThanOrEqual(2)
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

    guard.assertClean('tgbot-lock-and-passkey-gate')
  })

  test('5. SSH 新建表单安全模板复用顶部提示条、一键「恢复默认空白」与零敏感字段持久化', async ({ page }) => {
    const guard = attachTelemetryGuard(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await ensureSignedIn(page)

    await page.goto('/#/terminal', { waitUntil: 'domcontentloaded' })
    await page.evaluate(() => localStorage.removeItem('cfoci_tpl_v1:ssh_connection'))

    // 打开新建 SSH 档案抽屉并创建一条包含密码的档案
    const newBtn = page.locator('section.card button', { hasText: /新建|New/ }).first()
    await expect(newBtn).toBeVisible()
    await newBtn.click()

    await expect(page.locator('#ssh-name')).toBeVisible()
    await expect(page.locator('[data-template-banner]')).toHaveCount(0)

    const secretPass = 'DemoSshSecret#9876'
    await page.locator('#ssh-name').fill('smoke-ssh-profile')
    await page.locator('#ssh-host').fill('198.51.100.10')
    await page.locator('#ssh-port').fill('2222')
    await page.locator('#ssh-user').fill('opc')
    // 切换为密码登录
    await page.locator('[role="radio"]', { hasText: /密码|Password/ }).click()
    await page.locator('#ssh-password').fill(secretPass)
    await page.locator('form button[type="submit"]').click()

    // 等待抽屉关闭并检查 localStorage 模板已保存且零敏感字段
    await expect(page.locator('#ssh-name')).toHaveCount(0)
    const storedRaw = await page.evaluate(() => localStorage.getItem('cfoci_tpl_v1:ssh_connection'))
    expect(storedRaw).toBeTruthy()
    expect(storedRaw!).not.toContain(secretPass)
    expect(storedRaw!).not.toContain('smoke-ssh-profile')
    expect(storedRaw!).not.toContain('198.51.100.10')
    expect(storedRaw!).not.toContain('"secret"')
    expect(storedRaw!).not.toContain('"passphrase"')

    // 再次打开新建 SSH 档案抽屉：验证顶部安全模板提示条 + 名称/主机/密码清空 + 通用参数复用
    await newBtn.click()
    await expect(page.locator('[data-template-banner]')).toBeVisible()
    await expect(page.locator('#ssh-name')).toHaveValue('')
    await expect(page.locator('#ssh-host')).toHaveValue('')
    await expect(page.locator('#ssh-port')).toHaveValue('2222')
    await expect(page.locator('#ssh-user')).toHaveValue('opc')
    await expect(page.locator('#ssh-password')).toHaveValue('')

    // 点击一键「恢复默认空白」
    await page.locator('[data-template-reset]').click()
    await expect(page.locator('[data-template-banner]')).toHaveCount(0)
    await expect(page.locator('#ssh-port')).toHaveValue('22')
    await expect(page.locator('#ssh-user')).toHaveValue('ubuntu')
    const afterReset = await page.evaluate(() => localStorage.getItem('cfoci_tpl_v1:ssh_connection'))
    expect(afterReset).toBeNull()

    await page.keyboard.press('Escape')
    guard.assertClean('ssh-form-template-reuse')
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

    guard.assertClean('api-mcp-page')
  })
})
