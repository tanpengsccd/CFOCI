import { build } from 'esbuild'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(webDir, '..')
const tmpDir = mkdtempSync(path.join(tmpdir(), 'cfoci-web-tests-'))
const outfile = path.join(tmpDir, 'frontend.test.mjs')

const VITEST_SUITES = [
  'web/tests/ipv6-fix.test.ts',
  'web/tests/capacity-topbar-v3.test.ts',
  'web/tests/qa-systemic-gates.test.ts'
]

const vueSfcPlugin = {
  name: 'vue-sfc-test-loader',
  setup(b) {
    // Stub @iconify/vue in Node unit tests so SFCs using Tabler icons mount cleanly.
    b.onResolve({ filter: /^@iconify\/vue$/ }, () => ({
      path: 'iconify-stub',
      namespace: 'iconify-stub'
    }))
    b.onLoad({ filter: /.*/, namespace: 'iconify-stub' }, () => ({
      contents: `import { defineComponent, h } from 'vue'
export const Icon = defineComponent({
  name: 'Icon',
  props: { icon: String, width: [String, Number], height: [String, Number] },
  setup(props) { return () => h('span', { 'data-icon': props.icon }) }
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
  }
}

try {
  await build({
    entryPoints: [path.join(webDir, 'tests', 'frontend.test.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    tsconfig: path.join(webDir, 'tsconfig.json'),
    external: ['node:*'],
    plugins: [vueSfcPlugin],
    define: {
      'import.meta.env.VITE_DEMO': '"false"',
      'import.meta.env.VITE_APP_VERSION': '"test"',
      __CFOCI_BUILD_VERSION__: '"3.0.0"',
      __CFOCI_BUILD_CHANNEL__: '"stable"',
      __CFOCI_BUILD_COMMIT__: '""'
    }
  })

  const res = spawnSync(process.execPath, ['--test', outfile], {
    stdio: 'inherit'
  })
  if ((res.status ?? 1) !== 0) {
    process.exitCode = res.status ?? 1
  } else {
    const binName = process.platform === 'win32' ? 'vitest.cmd' : 'vitest'
    const vitestBin = [
      path.join(webDir, 'node_modules', '.bin', binName),
      path.join(repoRoot, 'node_modules', '.bin', binName)
    ].find(p => existsSync(p))

    if (vitestBin) {
      const vitestRes = spawnSync(vitestBin, ['run', ...VITEST_SUITES], {
        cwd: repoRoot,
        stdio: 'inherit'
      })
      process.exitCode = vitestRes.status ?? 1
    } else {
      console.warn('[cfoci-web test] root vitest binary not installed; skipped Vitest suites:', VITEST_SUITES.join(', '))
      process.exitCode = 0
    }
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true })
}
