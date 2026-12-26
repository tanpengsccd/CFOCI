<script setup lang="ts">
/**
 * 进度条组件：
 * - mode="global"：挂载于视口最顶层（fixed top:0, z-index:9999, height:3px），
 *   采用清晰但不刺眼的翡翠绿快速流光/脉冲高光条，覆盖路由分包 + 子标签切换 + 前台 API 全周期；
 *   结束时 180ms 快速推进至 100% 后淡出；prefers-reduced-motion 下退化为稳态清晰高亮色条。
 * - mode="inline"（默认）：页内低调不定进度条，固定占位不引起布局跳动。
 */
import { computed } from 'vue'
import { locale } from '@/i18n'

const props = withDefaults(defineProps<{
  active: boolean
  mode?: 'global' | 'inline'
  finishing?: boolean
}>(), {
  mode: 'inline',
  finishing: false
})

const isGlobal = computed(() => props.mode === 'global')
const visible = computed(() => props.active || (isGlobal.value && props.finishing))
const ariaLabel = computed(() => (locale.value === 'en' ? 'Loading content' : '正在加载页面内容'))
</script>

<template>
  <div
    class="lbar cf-lbar"
    :class="{
      'lbar--global cf-lbar--global': isGlobal,
      'is-on': active,
      'is-finishing': !active && isGlobal && finishing,
      'is-visible': visible
    }"
    :role="isGlobal ? 'progressbar' : undefined"
    :aria-label="isGlobal ? ariaLabel : undefined"
    :aria-busy="isGlobal ? active : undefined"
    :aria-hidden="isGlobal ? undefined : 'true'"
  >
    <span class="lbar__beam cf-lbar__beam" />
    <span v-if="isGlobal" class="lbar__pulse cf-lbar__pulse" />
  </div>
</template>

<style scoped>
/* 页内模式（向后兼容） */
.lbar {
  height: 2px;
  margin: -14px 0 12px;
  overflow: hidden;
  border-radius: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--dur-normal) var(--ease-standard);
}
.lbar.is-on {
  opacity: 1;
}
.lbar__beam {
  display: block;
  height: 100%;
  width: 40%;
  background: var(--primary);
  transform: translateX(-100%);
}
.lbar.is-on .lbar__beam {
  animation: indeterminate 1.4s var(--ease-standard) infinite;
}

/* 全局视口最顶层醒目快闪进度条 */
.lbar--global {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 3px;
  z-index: 9999;
  margin: 0 !important;
  border-radius: 0 !important;
  background: rgba(16, 185, 129, 0.16);
  background: color-mix(in srgb, var(--primary) 18%, transparent);
  opacity: 0;
  transition: opacity 180ms var(--ease-out);
}
.lbar--global.is-visible {
  opacity: 1;
}
.lbar--global .lbar__beam {
  position: absolute;
  inset: 0 auto 0 0;
  width: 46%;
  height: 100%;
  border-radius: 9999px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--primary) 28%,
    #10b981 68%,
    #6ee7b7 92%,
    transparent 100%
  );
  box-shadow: 0 0 8px rgba(16, 185, 129, 0.55);
  box-shadow: 0 0 8px color-mix(in srgb, var(--primary) 58%, transparent);
  transform: translateX(-110%);
  will-change: transform;
}
.lbar--global .lbar__pulse {
  position: absolute;
  inset: 0;
  background: var(--primary);
  opacity: 0;
  pointer-events: none;
}
.lbar--global.is-on .lbar__beam {
  animation: cfoci-fast-shimmer 0.85s linear infinite;
}
.lbar--global.is-on .lbar__pulse {
  animation: cfoci-bar-pulse 0.85s ease-in-out infinite;
}
.lbar--global.is-finishing {
  opacity: 0;
  transition: opacity 180ms var(--ease-out);
}
.lbar--global.is-finishing .lbar__beam {
  width: 100%;
  transform: translateX(0);
  animation: none;
  background: var(--primary);
  transition: transform 180ms var(--ease-out), width 180ms var(--ease-out);
}

@keyframes cfoci-fast-shimmer {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(240%);
  }
}

@keyframes cfoci-bar-pulse {
  0%, 100% {
    opacity: 0.14;
  }
  50% {
    opacity: 0.34;
  }
}

/* 尊重减弱动效：绝不完全隐身，退化为清晰稳态翡翠高亮条 */
@media (prefers-reduced-motion: reduce) {
  .lbar--global.is-on .lbar__beam {
    animation: none !important;
    width: 100%;
    transform: translateX(0);
    background: var(--primary);
    opacity: 0.92;
  }
  .lbar--global.is-on .lbar__pulse {
    animation: none !important;
    opacity: 0;
  }
}
</style>

<style>
/* 依赖祖先状态（深色模式 / 减弱动效）的规则必须位于非 scoped <style> 中，
   防止 Vue SFC scoped 编译器剥离 :global(...) 后代选择器导致污染 html / :root。 */
html.dark .cf-lbar--global .cf-lbar__beam,
html[data-theme='dark'] .cf-lbar--global .cf-lbar__beam {
  background: linear-gradient(
    90deg,
    transparent 0%,
    #10b981 26%,
    #34d399 68%,
    #a7f3d0 94%,
    transparent 100%
  );
  box-shadow: 0 0 10px rgba(52, 211, 153, 0.65);
}

html[data-motion='reduced'] .cf-lbar--global.is-on .cf-lbar__beam {
  animation: none !important;
  width: 100%;
  transform: translateX(0);
  background: var(--primary);
  opacity: 0.92;
}

html[data-motion='reduced'] .cf-lbar--global.is-on .cf-lbar__pulse {
  animation: none !important;
  opacity: 0;
}
</style>
