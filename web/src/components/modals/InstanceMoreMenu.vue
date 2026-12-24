<script setup lang="ts">
/**
 * 实例行「更多」顶层 Portal 菜单（Teleport to body + 视口碰撞自动翻转）：
 * 承载 救砖 / 详情、电源操作（开机/关机/软重启/强重启）、Cloud Shell、终止删除（L3）
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { useOverlayStack } from '@/composables/useOverlayStack'
import { buildCloudShellUrl } from '@/lib/wave3'
import { isTransitional } from '@/lib/lifecycle'
import { targetLabel } from '@/lib/confirmation'
import { mask } from '@/lib/mask'
import type { WorkspaceInstanceModel } from '@/lib/workspaceTable'

const props = defineProps<{
  instance: WorkspaceInstanceModel
}>()

const {
  state, openDrawer, ask,
  start, requestStop, requestRestart, requestForceRestart, terminate
} = useStore()

const isEn = computed(() => locale.value === 'en')
const open = ref(false)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const pos = reactive({ top: 0, right: 8, origin: 'top right' })

const locked = computed(() => isTransitional(props.instance.state) || !!props.instance.busy)

function place() {
  const btn = triggerRef.value
  const menu = menuRef.value
  if (!btn || !menu) return
  const r = btn.getBoundingClientRect()
  const h = menu.offsetHeight || 240
  let top = r.bottom + 6
  let above = false
  if (top + h > window.innerHeight - 10) {
    top = Math.max(10, r.top - 6 - h)
    above = true
  }
  pos.top = top
  pos.right = Math.max(10, window.innerWidth - r.right)
  pos.origin = above ? 'bottom right' : 'top right'
}

async function toggle() {
  if (open.value) {
    open.value = false
    return
  }
  open.value = true
  await nextTick()
  place()
}

function onViewport() {
  if (open.value) place()
}

useOverlayStack({
  active: open,
  getContainer: () => menuRef.value,
  onEscape: () => {
    open.value = false
  },
  trapFocus: false,
  restoreFocus: true,
  lockBackground: false
})

watch(open, (v) => {
  const fn = v ? window.addEventListener : window.removeEventListener
  fn('scroll', onViewport, true)
  fn('resize', onViewport)
})
onBeforeUnmount(() => {
  window.removeEventListener('scroll', onViewport, true)
  window.removeEventListener('resize', onViewport)
})

function shownIp(ip: string) {
  return ip && ip !== '—' && state.privacyMode ? mask(ip, 'ip') : ip
}

function askTerminate() {
  const i = props.instance
  const target = targetLabel(i.accountCode, i.region, i.name)
  ask({
    level: 3,
    target,
    title: t.rowActions.terminateTitle(i.name),
    body: t.rowActions.terminateBody,
    noun: i.name,
    nounLabel: t.rowActions.instanceName,
    losses: [
      t.rowActions.lossInstance,
      t.rowActions.lossBoot(i.name, i.bootGb),
      t.rowActions.lossIp(shownIp(i.publicIp))
    ],
    okLabel: t.rowActions.terminatePermanently,
    onConfirm: () => terminate(i.id, i.name)
  })
}
</script>

<template>
  <button
    ref="triggerRef"
    type="button"
    class="wb-act-btn"
    aria-haspopup="menu"
    :aria-expanded="open"
    @click.stop="toggle"
  >
    <span>{{ isEn ? 'More' : '更多' }}</span>
  </button>

  <Teleport to="body">
    <div v-if="open" class="fixed inset-0 z-[52]" @click="open = false" />
    <div
      v-if="open"
      ref="menuRef"
      role="menu"
      class="wb-portal-menu fixed z-[53] w-56 max-w-[calc(100vw-16px)] rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-2xl"
      :style="{ top: `${pos.top}px`, right: `${pos.right}px`, transformOrigin: pos.origin }"
    >
      <button
        type="button"
        role="menuitem"
        class="wb-menu-item"
        @click="open = false; openDrawer({ kind: 'instance', id: instance.id, tab: 'storage' })"
      >
        <Icon icon="tabler:first-aid-kit" width="15" height="15" class="text-primary" />
        <span>{{ isEn ? 'Rescue & Details' : '救砖 / 详情' }}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        class="wb-menu-item"
        @click="open = false; openDrawer({ kind: 'instance', id: instance.id, tab: 'console' })"
      >
        <Icon icon="tabler:terminal-2" width="15" height="15" class="text-muted-foreground" />
        <span>{{ isEn ? 'Serial Console' : '串口控制台' }}</span>
      </button>

      <a
        role="menuitem"
        class="wb-menu-item"
        :href="buildCloudShellUrl(instance.region)"
        target="_blank"
        rel="noopener noreferrer"
        @click="open = false"
      >
        <Icon icon="tabler:cloud-code" width="15" height="15" class="text-muted-foreground" />
        <span>Cloud Shell</span>
        <Icon icon="tabler:external-link" width="13" height="13" class="ml-auto text-muted-foreground" />
      </a>

      <hr class="my-1 border-border">

      <button
        v-if="instance.state === 'STOPPED'"
        type="button"
        role="menuitem"
        class="wb-menu-item text-success"
        :disabled="locked"
        @click="open = false; start(instance.id)"
      >
        <Icon icon="tabler:player-play" width="15" height="15" />
        <span>{{ isEn ? 'Power On' : '开机' }}</span>
      </button>
      <button
        v-else
        type="button"
        role="menuitem"
        class="wb-menu-item"
        :disabled="locked"
        @click="open = false; requestStop(instance.id)"
      >
        <Icon icon="tabler:power" width="15" height="15" class="text-warning" />
        <span>{{ isEn ? 'Soft Stop' : '关机' }}</span>
        <span class="ml-auto text-xs text-muted-foreground">L2</span>
      </button>

      <button
        type="button"
        role="menuitem"
        class="wb-menu-item"
        :disabled="locked || instance.state !== 'RUNNING'"
        @click="open = false; requestRestart(instance.id)"
      >
        <Icon icon="tabler:refresh" width="15" height="15" class="text-muted-foreground" />
        <span>{{ isEn ? 'Soft Reboot' : '软重启' }}</span>
        <span class="ml-auto text-xs text-muted-foreground">L2</span>
      </button>

      <button
        type="button"
        role="menuitem"
        class="wb-menu-item text-warning"
        :disabled="locked || instance.state !== 'RUNNING'"
        @click="open = false; requestForceRestart(instance.id)"
      >
        <Icon icon="tabler:bolt" width="15" height="15" />
        <span>{{ isEn ? 'Force Reboot' : '强制重启' }}</span>
        <span class="ml-auto text-xs text-muted-foreground">L2</span>
      </button>

      <hr class="my-1 border-border">

      <button
        v-if="state.options.allowTerminate"
        type="button"
        role="menuitem"
        class="wb-menu-item text-destructive hover:!bg-destructive/10"
        :disabled="locked"
        @click="open = false; askTerminate()"
      >
        <Icon icon="tabler:trash" width="15" height="15" />
        <span>{{ isEn ? 'Terminate Instance' : '删除 / 终止实例' }}</span>
        <span class="ml-auto text-xs opacity-80">L3</span>
      </button>
      <button v-else type="button" role="menuitem" class="wb-menu-item opacity-50" disabled>
        <Icon icon="tabler:lock" width="15" height="15" />
        <span>{{ t.rowActions.disabledInSettings }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.wb-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}
.wb-act-btn:hover {
  background: var(--bg-hover);
  border-color: var(--border-control);
}
.wb-portal-menu {
  animation: pop var(--dur-fast) var(--ease-out);
}
.wb-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--foreground);
  font-size: 12.5px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  text-align: left;
  transition: background-color var(--dur-fast) var(--ease-out);
}
.wb-menu-item:hover:not(:disabled) {
  background: var(--muted);
  text-decoration: none;
}
.wb-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
@media (max-width: 767px), (pointer: coarse) {
  .wb-act-btn {
    height: auto;
    min-height: 44px;
    min-width: 44px;
    padding: 0 12px;
  }
  .wb-menu-item {
    min-height: 44px;
    font-size: 13px;
  }
}
</style>
