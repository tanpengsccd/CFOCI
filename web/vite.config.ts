import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import fs from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { localIcons } from './scripts/local-icons'
import { resolveBuildMeta, syncBuildMetaCache } from '../scripts/build-meta.mjs'

const srcDir = fileURLToPath(new URL('./src', import.meta.url))
const rootPkgPath = fileURLToPath(new URL('../package.json', import.meta.url))
const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8')) as { version?: string }

const buildMeta = resolveBuildMeta(process.env, { pkgVersion: rootPkg.version })

// 产物输出至 ../dist，供 Cloudflare Workers Assets 单源直出（相对路径引用）
export default defineConfig(({ command }) => {
  if (command === 'build') {
    syncBuildMetaCache(buildMeta, process.env)
  }
  return {
    root: fileURLToPath(new URL('./', import.meta.url)),
    plugins: [localIcons(srcDir), vue(), tailwindcss()],
    base: './',
    resolve: { alias: { '@': srcDir } },
    define: {
      __CFOCI_BUILD_VERSION__: JSON.stringify(buildMeta.version),
      __CFOCI_BUILD_CHANNEL__: JSON.stringify(buildMeta.channel),
      __CFOCI_BUILD_COMMIT__: JSON.stringify(buildMeta.commit)
    },
    optimizeDeps: {
      esbuildOptions: {
        target: 'es2022'
      }
    },
    build: {
      outDir: '../dist',
      emptyOutDir: true,
      assetsDir: 'assets',
      target: 'es2022',
      // 禁止将自托管字体内联为 data:font/woff2，确保独立输出至 assets/ 兼容严格 CSP font-src 'self'
      assetsInlineLimit: (filePath: string) => (/\.woff2?$/i.test(filePath) ? false : undefined),
      chunkSizeWarningLimit: 650,
      rollupOptions: {
        output: {
          manualChunks(id) {
            const norm = id.replace(/\\/g, '/')
            if (
              norm.includes('node_modules/vue/') ||
              norm.includes('node_modules/@vue/') ||
              norm.includes('node_modules/vue-router/')
            ) {
              return 'vue-vendor'
            }
            if (norm.includes('node_modules/echarts/') || norm.includes('node_modules/zrender/') || norm.includes('node_modules/vue-echarts/')) {
              return 'echarts-vendor'
            }
            if (norm.includes('/src/i18n/messages/') && !norm.includes('/src/i18n/messages/en')) {
              return 'i18n-zh'
            }
          }
        }
      }
    },
    server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8787' } }
  }
})
