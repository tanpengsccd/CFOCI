/**
 * CFOCI Wave E 全仓机器 QA 硬门禁测试套件
 *
 * 1. 全仓 100% 扫描（彻底废除旧 9 文件白名单）：
 *    - 零原生 <select>、零原生 <details>
 *    - 大容器折叠覆盖率（SectionCard 显式禁用比例 < 10% 且须写注释理由，禁新增裸 .card 大块容器）
 *    - 非破坏性开通确认防误入延迟队列（addIpv6 / enableIpv6 调 ask/confirm 必须显式 undoable: false）
 *    - 零 <style scoped> 内 :global(...) 泄漏 & 零裸 Unicode UI 图标
 * 2. 核心原语交互单测：
 *    - SectionCard 折叠/展开/操作区防误触/summary/storageKey/reveal-setting
 *    - SegmentedControl 去 self-start、36px/32px 高度对齐、方向键切换
 *    - SelectMenu 防掉行确定长度、>6 自动可搜索、IME 保护、中英/代号/区域多词检索
 */
import './setup-env'
import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createApp, defineComponent, h, nextTick, ref, type Component } from 'vue'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { build } from 'esbuild'
import { FakeElement, FakeKeyboardEvent } from './setup-env'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const srcDir = path.join(webDir, 'src')

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts))
    } else if (exts.some(ext => name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out.sort()
}

function relFromWeb(absPath: string): string {
  return path.relative(webDir, absPath).replace(/\\/g, '/')
}

/** 剥离 HTML 注释 */
function stripHtmlComments(tpl: string): string {
  return tpl.replace(/<!--[\s\S]*?-->/g, '')
}

/** 剥离 CSS 注释 */
function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

/**
 * 独立编译并加载 Vue SFC，确保无论从仓库根目录还是 web/ 目录执行 Vitest，
 * 均可稳定挂载真实组件并共享同一份 Vue 运行时。
 */
const sfcTmpDir = mkdtempSync(path.join(tmpdir(), 'cfoci-qa-gates-'))
const sfcCache = new Map<string, Promise<Component>>()

afterAll(() => {
  rmSync(sfcTmpDir, { recursive: true, force: true })
})

async function loadSfc(relSrcPath: string): Promise<Component> {
  const cached = sfcCache.get(relSrcPath)
  if (cached) return cached

  const job = (async () => {
    const entryAbs = path.join(srcDir, relSrcPath)
    const safeName = relSrcPath.replace(/[^a-zA-Z0-9]/g, '_')
    const outFile = path.join(sfcTmpDir, `${safeName}.mjs`)
    const vueEntryUrl = pathToFileURL(path.join(webDir, 'node_modules/vue/dist/vue.runtime.esm-bundler.js')).href

    await build({
      entryPoints: [entryAbs],
      outfile: outFile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      tsconfig: path.join(webDir, 'tsconfig.json'),
      external: ['vue', 'node:*'],
      plugins: [
        {
          name: 'qa-vue-sfc-loader',
          setup(b) {
            b.onResolve({ filter: /^@\/(.*)$/ }, (args) => {
              const sub = args.path.slice(2)
              const base = path.join(srcDir, sub)
              for (const cand of [base, `${base}.ts`, `${base}.vue`, path.join(base, 'index.ts')]) {
                try {
                  if (statSync(cand).isFile()) return { path: cand }
                } catch {
                  // try next candidate
                }
              }
              return { path: base }
            })
            b.onResolve({ filter: /^@iconify\/vue$/ }, () => ({
              path: 'iconify-stub',
              namespace: 'iconify-stub'
            }))
            b.onLoad({ filter: /.*/, namespace: 'iconify-stub' }, () => ({
              contents: `import { defineComponent, h } from 'vue'
export const Icon = defineComponent({
  name: 'Icon',
  props: { icon: String, width: [String, Number], height: [String, Number] },
  setup(props, { attrs }) { return () => h('span', { ...attrs, 'data-icon': props.icon }) }
})`,
              loader: 'js',
              resolveDir: webDir
            }))
            b.onLoad({ filter: /\.vue$/ }, (args) => {
              const source = readFileSync(args.path, 'utf8')
              const { descriptor } = parse(source, { filename: args.path })
              const id = path.basename(args.path).replace(/[^a-zA-Z0-9]/g, '_')
              const hasScript = !!(descriptor.script || descriptor.scriptSetup)
              let scriptCode = 'const _sfc_main = {}\n'
              let bindingMetadata
              if (hasScript) {
                const compiled = compileScript(descriptor, { id })
                bindingMetadata = compiled.bindings
                scriptCode = compiled.content.replace(/export\s+default\s+/, 'const _sfc_main = ')
              }
              let templateCode = ''
              if (descriptor.template) {
                const tpl = compileTemplate({
                  id,
                  source: descriptor.template.content,
                  filename: args.path,
                  compilerOptions: { bindingMetadata }
                })
                templateCode = `${tpl.code}\n_sfc_main.render = render\n`
              }
              return {
                contents: `${scriptCode}\n${templateCode}\nexport default _sfc_main\n`,
                loader: 'ts',
                resolveDir: path.dirname(args.path)
              }
            })
            // 改写 bare 'vue' 引用至当前测试共享的 vue 模块，避免多实例响应式失效
            b.onResolve({ filter: /^vue$/ }, () => ({ path: vueEntryUrl, external: true }))
          }
        }
      ],
      define: {
        'import.meta.env.VITE_DEMO': '"false"',
        'import.meta.env.VITE_APP_VERSION': '"test"',
        __CFOCI_BUILD_VERSION__: '"3.0.0"',
        __CFOCI_BUILD_CHANNEL__: '"stable"',
        __CFOCI_BUILD_COMMIT__: '""'
      }
    })

    const mod = await import(pathToFileURL(outFile).href)
    return mod.default as Component
  })()

  sfcCache.set(relSrcPath, job)
  return job
}

function clickEvent() {
  return {
    type: 'click',
    stopPropagation() {},
    preventDefault() {}
  } as unknown as Event
}

/** 提取大括号平衡块（从首个 '{' 开始） */
function extractBalancedBraces(src: string, startIndex: number): string {
  let depth = 0
  let started = false
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let escaped = false
  for (let i = startIndex; i < src.length; i++) {
    const ch = src[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (!inDouble && !inTemplate && ch === "'") { inSingle = !inSingle; continue }
    if (!inSingle && !inTemplate && ch === '"') { inDouble = !inDouble; continue }
    if (!inSingle && !inDouble && ch === '`') { inTemplate = !inTemplate; continue }
    if (inSingle || inDouble || inTemplate) continue
    if (ch === '{') {
      depth++
      started = true
    } else if (ch === '}') {
      depth--
      if (started && depth === 0) return src.slice(startIndex, i + 1)
    }
  }
  return src.slice(startIndex)
}

/* ============================================================================
 * 一、全仓 100% 静态 AST 门禁（覆盖 web/src/** 全部文件）
 * ============================================================================ */

describe('Wave E 门禁 1: 全仓 100% 零原生 <select> 与零原生 <details>', () => {
  const allVueFiles = walkFiles(srcDir, ['.vue'])

  it('扫描全仓所有 web/src/**/*.vue（非 9 文件白名单），原生 <select> 与 <details> 严格清零', () => {
    expect(allVueFiles.length).toBeGreaterThanOrEqual(50)
    const selectHits: string[] = []
    const detailsHits: string[] = []

    for (const abs of allVueFiles) {
      const code = readFileSync(abs, 'utf8')
      const { descriptor } = parse(code, { filename: abs })
      if (!descriptor.template) continue
      const tpl = stripHtmlComments(descriptor.template.content)
      if (/<select[\s>]/i.test(tpl)) selectHits.push(relFromWeb(abs))
      if (/<details[\s>]/i.test(tpl)) detailsHits.push(relFromWeb(abs))
    }

    expect(selectHits, `发现原生 <select> 标签: ${selectHits.join(', ')}`).toEqual([])
    expect(detailsHits, `发现原生 <details> 标签: ${detailsHits.join(', ')}`).toEqual([])
  })

  it('SelectMenu 原语必须采用视口确定长度防掉行，并内置 searchable 搜索能力', () => {
    const smCode = readFileSync(path.join(srcDir, 'components/SelectMenu.vue'), 'utf8')
    expect(smCode).not.toMatch(/min\(\$\{[^}]+\}px,\s*100%\)/)
    expect(smCode).toContain('calc(100vw')
    expect(smCode).toContain('searchable')
    expect(smCode).toContain('data-select-search')
    expect(smCode).toContain('compositionstart')
    expect(smCode).toContain('compositionend')
  })
})

describe('Wave E 门禁 2: 全仓大容器折叠覆盖率与零裸 .card 大区块', () => {
  const viewAndFeatureFiles = [
    ...walkFiles(path.join(srcDir, 'views'), ['.vue']),
    ...walkFiles(path.join(srcDir, 'features'), ['.vue'])
  ]

  it('SectionCard 原语默认 collapsible=true，具备 0fr<->1fr 平滑折叠、inert 与展开态 overflow: visible', () => {
    const scCode = readFileSync(path.join(srcDir, 'components/SectionCard.vue'), 'utf8')
    expect(scCode).toMatch(/collapsible:\s*true/)
    expect(scCode).toMatch(/grid-template-rows:\s*0fr/)
    expect(scCode).toMatch(/grid-template-rows:\s*1fr/)
    expect(scCode).toContain('aria-expanded')
    expect(scCode).toContain('aria-controls')
    expect(scCode).toContain(':inert=')
    expect(scCode).toMatch(/overflow:\s*visible/)
    expect(scCode).toContain('storageKey')
    expect(scCode).toContain('name="summary"')
    expect(scCode).toContain('name="header-meta"')
  })

  it('全仓 views + features 中 <SectionCard> 显式禁用 :collapsible="false" 比例必须 < 10% 且须写注释理由', () => {
    let totalSectionCards = 0
    const disabledList: Array<{ file: string; line: number; hasReasonComment: boolean }> = []

    for (const abs of viewAndFeatureFiles) {
      const code = readFileSync(abs, 'utf8')
      const { descriptor } = parse(code, { filename: abs })
      if (!descriptor.template) continue
      const tpl = descriptor.template.content
      const cleanTpl = stripHtmlComments(tpl)

      const tagRegex = /<SectionCard\b([^>]*)>/g
      for (const m of cleanTpl.matchAll(tagRegex)) {
        totalSectionCards++
        const attrs = m[1] ?? ''
        if (/:collapsible=["']false["']/.test(attrs)) {
          // 核查原始模板中该行及前 2 行是否有注释说明理由
          const rawIdx = tpl.indexOf(m[0])
          const before = rawIdx >= 0 ? tpl.slice(0, rawIdx) : ''
          const line = before.split('\n').length
          const prevLines = before.split('\n').slice(-3).join('\n')
          const hasReasonComment = /<!--[\s\S]*?-->/.test(prevLines)
          disabledList.push({ file: relFromWeb(abs), line, hasReasonComment })
        }
      }
    }

    expect(totalSectionCards).toBeGreaterThanOrEqual(80)
    const ratio = totalSectionCards > 0 ? disabledList.length / totalSectionCards : 0
    expect(
      ratio,
      `显式禁用折叠的 SectionCard 占比 ${(ratio * 100).toFixed(1)}% 超出 10% 红线: ${JSON.stringify(disabledList)}`
    ).toBeLessThan(0.1)

    const missingReasons = disabledList.filter(item => !item.hasReasonComment)
    expect(
      missingReasons,
      `以下禁用折叠的 SectionCard 缺少注释理由: ${JSON.stringify(missingReasons)}`
    ).toEqual([])
  })

  it('禁止在 views / features 中新增裸 <section/div class="card"> 顶层不可折叠大区块', () => {
    /**
     * 豁免：
     * - 骨架屏占位（sk-* / showSkeleton / aria-busy / SkeletonRows）
     * - 空态提示卡片（EmptyState / length === 0）
     * - 单个 KPI 微卡片（v-for + kpi）
     * - 移动端折叠分组/单行实体卡片（m-group / m-card）
     * - AccountWorkbenchView 已有独立自绘 0fr->1fr 折叠概览（data-global-overview）与轻量筛选条
     */
    const violations: string[] = []

    for (const abs of viewAndFeatureFiles) {
      const rel = relFromWeb(abs)
      const code = readFileSync(abs, 'utf8')
      const { descriptor } = parse(code, { filename: abs })
      if (!descriptor.template) continue
      const tpl = stripHtmlComments(descriptor.template.content)
      const lines = tpl.split('\n')

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!
        const openMatch = line.match(/<(section|div)\b([^>]*)class="([^"]*)"([^>]*)>/)
        if (!openMatch) continue
        const classTokens = openMatch[3]!.split(/\s+/).filter(Boolean)
        if (!classTokens.includes('card')) continue

        const fullTag = openMatch[0]
        const contextSlice = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 5)).join('\n')

        // 排除骨架屏、KPI 小卡、空态占位、移动端单实体微卡与工作台自有折叠/筛选条
        const isSkeleton =
          /\bsk-/.test(openMatch[3]!) ||
          /showSkeleton|aria-busy="true"|SkeletonRows|class="[^"]*\bskeleton\b/.test(contextSlice)
        const isEmptyWrapper =
          /\.length\s*===\s*0|!\w+\.length|<EmptyState/.test(contextSlice)
        const isKpiTile =
          /v-for=/.test(fullTag) && (/\bkpi\b/.test(openMatch[3]!) || /\bkpis\b/.test(lines[Math.max(0, i - 1)] || ''))
        const isMobileEntityCard =
          classTokens.includes('m-card') || classTokens.includes('m-group')
        const isWorkbenchControlled =
          rel.endsWith('AccountWorkbenchView.vue') &&
          (/data-global-overview/.test(fullTag) || /space-y-3\s+p-3\.5/.test(openMatch[3]!))

        if (isSkeleton || isEmptyWrapper || isKpiTile || isMobileEntityCard || isWorkbenchControlled) {
          continue
        }

        violations.push(`${rel}:T${i + 1}: ${line.trim()}`)
      }
    }

    expect(
      violations,
      `发现不可折叠的裸 .card 大容器（请升级为 SectionCard 或 CollapsibleSection）:\n${violations.join('\n')}`
    ).toEqual([])
  })
})

describe('Wave E 门禁 3: 非破坏性开通确认禁止省略 undoable: false（防误入延迟撤回队列）', () => {
  const allCodeFiles = walkFiles(srcDir, ['.vue', '.ts'])

  it('全仓 addIpv6 / enableIpv6 等开通类确认调用 ask/confirm 时必须显式声明 undoable: false', () => {
    const foundFunctions: string[] = []
    const violations: string[] = []

    for (const abs of allCodeFiles) {
      const code = readFileSync(abs, 'utf8')
      const fnRegex = /(?:async\s+)?function\s+(addIpv6|enableIpv6)\s*\([^)]*\)\s*\{|(?:const|let)\s+(addIpv6|enableIpv6)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g
      for (const m of code.matchAll(fnRegex)) {
        const fnName = m[1] || m[2] || 'ipv6Op'
        const braceStart = code.indexOf('{', m.index!)
        const body = extractBalancedBraces(code, braceStart)
        foundFunctions.push(`${relFromWeb(abs)}#${fnName}`)

        const askMatches = [...body.matchAll(/\b(?:ask|confirm)\s*\(\s*\{/g)]
        for (const am of askMatches) {
          const objStart = body.indexOf('{', am.index!)
          const argObj = extractBalancedBraces(body, objStart)
          if (!/\bundoable\s*:\s*false\b/.test(argObj)) {
            violations.push(`${relFromWeb(abs)}#${fnName}: ask/confirm 缺少 undoable: false`)
          }
        }
      }
    }

    expect(foundFunctions.length, '应至少扫描到 1 处 addIpv6/enableIpv6 确认流').toBeGreaterThanOrEqual(1)
    expect(violations, `开通类确认弹窗遗漏 undoable: false:\n${violations.join('\n')}`).toEqual([])
  })
})

describe('Wave E 门禁 4: 全仓零 <style scoped> :global(...) 泄漏、零裸 Unicode UI 图标与 SegmentedControl 无 self-start', () => {
  const allVueFiles = walkFiles(srcDir, ['.vue'])
  const allI18nFiles = walkFiles(path.join(srcDir, 'i18n/messages'), ['.ts'])

  it('全仓所有 <style scoped> 块严格零 :global(...) 后代规则泄漏', () => {
    const violations: string[] = []
    for (const abs of allVueFiles) {
      const code = readFileSync(abs, 'utf8')
      const { descriptor } = parse(code, { filename: abs })
      for (const styleBlock of descriptor.styles) {
        if (!styleBlock.scoped) continue
        const cleanCss = stripCssComments(styleBlock.content)
        if (/:global\s*\(/.test(cleanCss)) {
          violations.push(relFromWeb(abs))
        }
      }
    }
    expect(
      violations,
      `以下 Vue SFC 的 <style scoped> 含禁用 :global(...) 规则:\n${violations.join('\n')}`
    ).toEqual([])
  })

  it('全仓所有 .vue 与 i18n 文案严格零裸 Unicode UI 符号图标（须统一用 Tabler SVG）', () => {
    const rawUnicodeUiPattern = /[✓✔✕✗○●›↗ℹ⬡⚠▴▾▸▼▶⌃⌄🔒◉◡⧉⋯▤▣◷¤]/
    const violations: string[] = []

    for (const abs of [...allVueFiles, ...allI18nFiles]) {
      const lines = readFileSync(abs, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim()
        if (
          trimmed.startsWith('//') ||
          trimmed.startsWith('*') ||
          trimmed.startsWith('/*') ||
          trimmed.startsWith('<!--')
        ) {
          continue
        }
        if (rawUnicodeUiPattern.test(trimmed)) {
          violations.push(`${relFromWeb(abs)}:${i + 1}: ${trimmed.slice(0, 100)}`)
        }
      }
    }

    expect(
      violations,
      `发现裸 Unicode UI 图标（必须替换为 @iconify/vue Tabler SVG）:\n${violations.join('\n')}`
    ).toEqual([])
  })

  it('SegmentedControl 严禁硬编码 self-start 破坏父容器 flex-end/center 对齐', () => {
    const code = readFileSync(path.join(srcDir, 'components/cfsmx/SegmentedControl.vue'), 'utf8')
    const { descriptor } = parse(code, { filename: 'SegmentedControl.vue' })
    const tpl = stripHtmlComments(descriptor.template?.content ?? '')
    expect(tpl).not.toMatch(/\bself-start\b/)
  })
})

/* ============================================================================
 * 二、三大核心原语真实组件交互单测
 * ============================================================================ */

describe('Wave E 原语单测: SectionCard 平滑折叠交互与防误触', () => {
  it('默认可折叠、支持展开/收起切换、操作栏按钮不误触折叠、折叠态保留 summary 且响应 reveal-setting', async () => {
    const SectionCard = await loadSfc('components/SectionCard.vue')
    const actionClicks = ref(0)
    const storageKey = 'cfoci-test-sec-collapse'
    localStorage.removeItem(storageKey)

    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SectionCard, {
          title: '容量探测',
          note: '可用域实时库存',
          storageKey
        }, {
          summary: () => h('span', { 'data-summary-chip': 'true' }, '3 区域'),
          action: () => h('button', {
            type: 'button',
            'data-header-action': 'true',
            onClick: () => { actionClicks.value++ }
          }, '刷新'),
          default: () => h('div', { 'data-sec-body': 'true' }, '表单主体内容')
        })
      }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const root = host.querySelector('section')!
    const toggleBtn = host.querySelector('[data-section-toggle]')!
    const actionBtn = host.querySelector('[data-header-action]')!
    const foldBody = host.querySelector('.sec__fold')!

    // 1. 默认展开，aria-expanded="true"，无 inert
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(toggleBtn.getAttribute('aria-controls')).toBeTruthy()
    expect(root.getAttribute('data-section-collapsed')).toBe('false')
    expect(foldBody.inert).toBe(false)

    // 2. 点击标题栏内的操作按钮，只触发业务回调，绝不误触发折叠
    actionBtn.dispatchEvent(clickEvent())
    await nextTick()
    expect(actionClicks.value).toBe(1)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(root.getAttribute('data-section-collapsed')).toBe('false')

    // 3. 点击折叠按钮 → 收起、写 localStorage、inert 生效、summary 徽标依然可见
    toggleBtn.dispatchEvent(clickEvent())
    await nextTick()
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(root.getAttribute('data-section-collapsed')).toBe('true')
    expect(foldBody.inert).toBe(true)
    expect(localStorage.getItem(storageKey)).toBe('1')
    expect(host.querySelector('[data-summary-chip]')?.textContent).toBe('3 区域')

    // 4. 派发 reveal-setting 事件自动展开
    root.dispatchEvent({ type: 'reveal-setting' })
    await nextTick()
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')
    expect(root.getAttribute('data-section-collapsed')).toBe('false')
    expect(localStorage.getItem(storageKey)).toBe('0')

    app.unmount()
    localStorage.removeItem(storageKey)
  })

  it('支持 defaultCollapsed=true 与受控 collapsed + update:collapsed 模式', async () => {
    const SectionCard = await loadSfc('components/SectionCard.vue')
    const controlled = ref(true)
    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SectionCard, {
          title: '受控卡片',
          collapsed: controlled.value,
          'onUpdate:collapsed': (v: boolean) => { controlled.value = v }
        }, {
          default: () => h('p', {}, '内容')
        })
      }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const toggleBtn = host.querySelector('[data-section-toggle]')!
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false')

    toggleBtn.dispatchEvent(clickEvent())
    await nextTick()
    expect(controlled.value).toBe(false)
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('true')

    app.unmount()
  })
})

describe('Wave E 原语单测: SegmentedControl 去 self-start 与对齐高度', () => {
  it('移除 self-start 以贴合父级对齐，36px/32px 高度档位准确且方向键切换可用', async () => {
    const SegmentedControl = await loadSfc('components/cfsmx/SegmentedControl.vue')
    const val = ref('arm')
    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SegmentedControl, {
          modelValue: val.value,
          options: [
            { value: 'arm', label: 'A1.Flex (ARM)' },
            { value: 'amd', label: 'E2.1.Micro (AMD)' }
          ],
          ariaLabel: '规格',
          'onUpdate:modelValue': (v: string | number | boolean) => { val.value = String(v) }
        })
      }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const group = host.querySelector('[role="radiogroup"]')!
    const groupCls = group.getAttribute('class') || ''
    expect(groupCls).toContain('w-fit')
    expect(groupCls).not.toContain('self-start')

    const radios = host.querySelectorAll('[role="radio"]')
    expect(radios.length).toBe(2)
    expect(radios[0]!.getAttribute('class')).toContain('h-[30px]')
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')

    // 方向键切换
    radios[0]!.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'ArrowRight' }) as unknown as Event)
    await nextTick()
    expect(val.value).toBe('amd')
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')

    app.unmount()
  })
})

describe('Wave E 原语单测: SelectMenu 防掉行尺寸与原生可搜索过滤', () => {
  const manyAccounts = [
    { value: 'a1', label: 'TYO · 东京主力', keywords: 'ap-tokyo-1 japan' },
    { value: 'a2', label: 'OSA · 大阪备机', keywords: 'ap-osaka-1 japan' },
    { value: 'a3', label: 'SIN · 新加坡节点', keywords: 'ap-singapore-1 sg' },
    { value: 'a4', label: 'ICN · 首尔测试', keywords: 'ap-seoul-1 kr' },
    { value: 'a5', label: 'SJC · 圣何塞', keywords: 'us-sanjose-1 us' },
    { value: 'a6', label: 'PHX · 凤凰城', keywords: 'us-phoenix-1 us' },
    { value: 'a7', label: 'FRA · 法兰克福', keywords: 'eu-frankfurt-1 de' }
  ]

  it('超过 6 项时自动启用搜索框，支持中英文/代号/区域代码过滤与 IME 组字保护', async () => {
    const SelectMenu = await loadSfc('components/SelectMenu.vue')
    const picked = ref('a1')
    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SelectMenu, {
          modelValue: picked.value,
          groups: [{ label: 'OCI 账号', options: manyAccounts }],
          minWidth: 200,
          ariaLabel: 'OCI 账号',
          'onUpdate:modelValue': (v: string) => { picked.value = v }
        })
      }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const trigger = host.querySelector('.sm__trigger')!
    expect(String(trigger.style.minWidth || '')).toContain('calc(100vw')
    expect(String(trigger.style.minWidth || '')).not.toContain('100%')

    // 点击展开
    trigger.dispatchEvent(clickEvent())
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const panel = doc.querySelector('.sm__panel')!
    expect(panel).toBeTruthy()
    expect(panel.getAttribute('data-searchable')).toBe('true')

    const searchInput = doc.querySelector<FakeElement>('[data-select-search]')!
    expect(searchInput).toBeTruthy()
    expect(doc.querySelectorAll('.sm__option').length).toBe(7)

    // 1. IME 组字中不触发过早过滤
    searchInput.dispatchEvent({ type: 'compositionstart' })
    ;(searchInput as any).value = 'xinjiapo'
    searchInput.dispatchEvent({ type: 'input', target: searchInput })
    await new Promise(r => setTimeout(r, 130))
    await nextTick()
    expect(doc.querySelectorAll('.sm__option').length).toBe(7)

    // 2. IME 组字结束立即过滤中文关键词
    ;(searchInput as any).value = '新加坡'
    searchInput.dispatchEvent({ type: 'compositionend', target: searchInput })
    await nextTick()
    const sgOpts = doc.querySelectorAll('.sm__option')
    expect(sgOpts.length).toBe(1)
    expect(sgOpts[0]!.textContent).toContain('SIN')

    // 3. 区域代码检索 ap-osaka-1
    ;(searchInput as any).value = 'ap-osaka-1'
    searchInput.dispatchEvent({ type: 'input', target: searchInput })
    await new Promise(r => setTimeout(r, 130))
    await nextTick()
    const osaOpts = doc.querySelectorAll('.sm__option')
    expect(osaOpts.length).toBe(1)
    expect(osaOpts[0]!.textContent).toContain('OSA')

    // 4. 点击过滤结果选中并关闭弹层
    osaOpts[0]!.dispatchEvent(clickEvent())
    await nextTick()
    expect(picked.value).toBe('a2')
    expect(doc.querySelector('.sm__panel')).toBeNull()

    app.unmount()
  })

  it('选项 <= 6 项时默认关闭搜索框，支持显式 searchable=true 覆盖', async () => {
    const SelectMenu = await loadSfc('components/SelectMenu.vue')
    const picked = ref('a1')
    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      setup() {
        return () => h(SelectMenu, {
          modelValue: picked.value,
          groups: [{ label: '', options: manyAccounts.slice(0, 3) }],
          ariaLabel: '短列表',
          'onUpdate:modelValue': (v: string) => { picked.value = v }
        })
      }
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    host.querySelector('.sm__trigger')!.dispatchEvent(clickEvent())
    await nextTick()

    const doc = globalThis.document as unknown as FakeElement
    const panel = doc.querySelector('.sm__panel')!
    expect(panel.getAttribute('data-searchable')).toBe('false')
    expect(doc.querySelector('[data-select-search]')).toBeNull()
    app.unmount()
  })
})
