import { defineAsyncComponent, defineComponent, h, type Component } from 'vue'
import { beginChunkLoading } from '@/lib/progress'
import { locale } from '@/i18n'
import AsyncPageSkeleton from '@/components/cfsmx/AsyncPageSkeleton.vue'

interface TrackedAsyncOptions {
  /** 页内子区域使用 compact 骨架，不重复渲染完整 page-head */
  compact?: boolean
  timeout?: number
}

const CompactSkeleton = defineComponent({
  name: 'TrackedAsyncCompactSkeleton',
  setup() {
    return () => h(AsyncPageSkeleton, { compact: true })
  }
})

const FullPageSkeleton = defineComponent({
  name: 'TrackedAsyncPageSkeleton',
  setup() {
    return () => h(AsyncPageSkeleton, { compact: false })
  }
})

const AsyncLoadError = defineComponent({
  name: 'TrackedAsyncError',
  setup() {
    return () => {
      const isEn = locale.value === 'en'
      return h('div', { class: 'page' }, [
        h('section', {
          class: 'card p-5 space-y-2 border-destructive/40',
          role: 'alert'
        }, [
          h('div', { class: 'text-sm font-semibold text-destructive' },
            isEn ? 'Failed to load view module' : '页面模块加载失败'
          ),
          h('p', { class: 'm-0 text-xs text-muted-foreground' },
            isEn
              ? 'Check your network connection and click reload.'
              : '请检查网络连接后点击重新加载。'
          ),
          h('button', {
            type: 'button',
            class: 'btn btn--sm',
            onClick: () => { if (typeof window !== 'undefined') window.location.reload() }
          }, isEn ? 'Reload Page' : '刷新页面')
        ])
      ])
    }
  }
})

/**
 * 统一受控异步组件工厂：
 * 1. 分包下载期间自动驱动全局顶部快闪进度条（beginChunkLoading）；
 * 2. delay: 0 立即渲染等结构骨架，彻底消除切页/切子标签的空白期；
 * 3. 分包下载异常时给出可恢复错误卡。
 */
export function defineTrackedAsyncView(
  loader: () => Promise<{ default: Component }>,
  opts: TrackedAsyncOptions = {}
): Component {
  return defineAsyncComponent({
    loader: async () => {
      const done = beginChunkLoading()
      try {
        return await loader()
      } finally {
        done()
      }
    },
    loadingComponent: opts.compact ? CompactSkeleton : FullPageSkeleton,
    errorComponent: AsyncLoadError,
    delay: 0,
    timeout: opts.timeout ?? 25_000
  })
}
