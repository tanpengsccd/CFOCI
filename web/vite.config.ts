import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'
import { localIcons } from './scripts/local-icons'

const srcDir = fileURLToPath(new URL('./src', import.meta.url))

// 产物输出至 ../dist，供 Cloudflare Workers Assets 单源直出（相对路径引用）
export default defineConfig({
  root: fileURLToPath(new URL('./', import.meta.url)),
  plugins: [localIcons(srcDir), vue(), tailwindcss()],
  base: './',
  resolve: { alias: { '@': srcDir } },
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
})
