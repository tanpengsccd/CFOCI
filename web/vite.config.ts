import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'
import { localIcons } from './scripts/local-icons'

const srcDir = fileURLToPath(new URL('./src', import.meta.url))

// 产物 embed 进 Go 单二进制：输出到 ../internal/web/dist，相对路径引用
export default defineConfig({
  root: fileURLToPath(new URL('./', import.meta.url)),
  plugins: [localIcons(srcDir), vue(), tailwindcss()],
  base: './',
  resolve: { alias: { '@': srcDir } },
  build: {
    outDir: '../internal/web/dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    // 禁止将自托管字体内联为 data:font/woff2，确保独立输出至 assets/ 兼容严格 CSP font-src 'self'
    assetsInlineLimit: (filePath: string) => (/\.woff2?$/i.test(filePath) ? false : undefined),
    chunkSizeWarningLimit: 600,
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
          if (norm.includes('/src/i18n/messages/') && !norm.includes('/src/i18n/messages/en')) {
            return 'i18n-zh'
          }
        }
      }
    }
  },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8080' } }
})
