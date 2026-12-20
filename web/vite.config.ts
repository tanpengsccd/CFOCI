import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'
import { localIcons } from './scripts/local-icons'

const srcDir = fileURLToPath(new URL('./src', import.meta.url))

/**
 * `@novnc/novnc@1.7.0` 在 `core/util/browser.js` 中使用了一条 top-level await 检测 WebCodecs H264。
 * 将其转为异步非阻塞初始化，确保 Vite 6 默认构建目标下零报错且兼容旧版浏览器，无外部 CDN。
 */
function novncCompat(): Plugin {
  return {
    name: 'cfoci-novnc-compat',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').includes('@novnc/novnc/core/util/browser.js')) return null
      const target = 'supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();'
      if (!code.includes(target)) return null
      return {
        code: code.replace(
          target,
          '_checkWebCodecsH264DecodeSupport().then(v => { supportsWebCodecsH264Decode = Boolean(v); }).catch(() => { supportsWebCodecsH264Decode = false; });'
        ),
        map: null
      }
    }
  }
}

// 产物 embed 进 Go 单二进制：输出到 ../internal/web/dist，相对路径引用
export default defineConfig({
  root: fileURLToPath(new URL('./', import.meta.url)),
  plugins: [localIcons(srcDir), novncCompat(), vue(), tailwindcss()],
  base: './',
  resolve: { alias: { '@': srcDir } },
  optimizeDeps: {
    esbuildOptions: {
      target: 'es2022'
    }
  },
  build: {
    outDir: '../internal/web/dist',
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
          if (norm.includes('node_modules/@xterm/')) {
            return 'xterm-vendor'
          }
          if (norm.includes('node_modules/@novnc/')) {
            return 'novnc-vendor'
          }
          if (norm.includes('/src/i18n/messages/') && !norm.includes('/src/i18n/messages/en')) {
            return 'i18n-zh'
          }
        }
      }
    }
  },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8080' } }
})
