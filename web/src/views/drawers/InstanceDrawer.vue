<script setup lang="ts">
/** §4.4.3 实例详情抽屉（720）：概览 / 网络 / 存储 / 监控 / 控制台 / 操作记录 */
import { Icon } from '@iconify/vue'
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { defineTrackedAsyncView } from '@/lib/asyncView'
import { pulseTabSwitch } from '@/lib/progress'
import { locale, t } from '@/i18n'
import { targetLabel } from '@/lib/confirmation'
import { useStore } from '@/store'
import { mask } from '@/lib/mask'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import DrawerHeader from '@/components/DrawerHeader.vue'
import DrawerTabs from '@/components/DrawerTabs.vue'
import StateBadge from '@/components/StateBadge.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import { useInstanceDetail } from '@/features/instance-detail/useInstanceDetail'

const InstanceOverviewTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceOverviewTab.vue'), { compact: true })
const InstanceNetworkTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceNetworkTab.vue'), { compact: true })
const InstanceStorageRescueTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceStorageRescueTab.vue'), { compact: true })
const InstanceMetricsTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceMetricsTab.vue'), { compact: true })
const InstanceConsoleTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceConsoleTab.vue'), { compact: true })
const InstanceHistoryTab = defineTrackedAsyncView(() => import('@/features/instance-detail/InstanceHistoryTab.vue'), { compact: true })

const props = defineProps<{ id: string; tab?: string }>()
const router = useRouter()
const isEn = computed(() => locale.value === 'en')
const {
  state, closeDrawer, closeDrawerIf, ask,
  start, requestStop, requestRestart, requestForceRestart, terminate, dismissInstanceError
} = useStore()

function goGeneralSafetySettings() {
  closeDrawer()
  void router.push({ path: '/settings', query: { section: 'general' } })
}

const TABS = ['overview', 'network', 'storage', 'metrics', 'console', 'history']
const active = ref(props.tab && TABS.includes(props.tab) ? props.tab : 'overview')
function switchTab(next: string) {
  if (next === active.value) return
  pulseTabSwitch()
  active.value = next
}

const ctx = useInstanceDetail(() => props.id)
const { inst, account, color, locked, runningJobs, detail, detailError } = ctx
const rescueJob = computed(() => runningJobs.value.find(j => j.kind === 'instance.auto_rescue'))

function askTerminate() {
  const i = inst.value
  if (!i) return
  const { id, name } = i
  const drawer = state.drawer
  ask({
    target: targetLabel(account.value?.code ?? '', i.region, name),
    level: 3,
    title: t.instDrawer.terminateTitle(i.name),
    body: t.instDrawer.terminateBody,
    noun: i.name,
    nounLabel: t.rowActions.instanceName,
    losses: [
      t.rowActions.lossInstance,
      t.instDrawer.lossBoot(i.bootGb),
      i.publicIp !== '—' ? t.rowActions.lossIp(state.privacyMode ? mask(i.publicIp, 'ip') : i.publicIp) : t.instDrawer.lossNet
    ],
    okLabel: t.rowActions.terminatePermanently,
    onConfirm: () => {
      if (drawer?.kind === 'instance' && drawer.id === id) closeDrawerIf(drawer)
      return terminate(id, name)
    }
  })
}
</script>

<template>
  <ModalDialog v-if="inst && account" size="xl" :title="inst.name" @close="closeDrawer()">
    <template #header>
    <DrawerHeader :color="color" :code="account.code" :title="inst.name"
                  :sub="`${inst.region} · ${inst.shape} · ocid1…${inst.ocidTail}`"
                  @close="closeDrawer()">
      <template #badge>
        <StateBadge :state="inst.state" :settled="!!inst.settledAt" />
      </template>
      <template v-if="!locked" #actions>
        <button v-if="inst.state === 'STOPPED'" class="btn btn--sm"
                style="border-color: var(--success); color: var(--success)"
                :disabled="locked" @click="start(inst.id)">{{ t.instDrawer.start }}</button>
        <button v-else class="btn btn--sm" :disabled="locked" @click="requestStop(inst.id)">{{ t.instDrawer.stop }}</button>
        <button class="btn btn--sm" :disabled="locked || inst.state !== 'RUNNING'"
                @click="requestRestart(inst.id)">{{ t.instDrawer.softReboot }}</button>
        <button class="btn btn--sm" :disabled="locked || inst.state !== 'RUNNING'"
                @click="requestForceRestart(inst.id)">{{ t.rowActions.forceReboot }}</button>
        <LockedControlGuard
          :locked="!state.options.allowTerminate"
          :block="false"
          :visible-reason="false"
          :reason="isEn
            ? 'Instance termination is disabled in General & Policy settings.'
            : '系统安全策略已关闭「允许终止实例」，请先在常规与策略中开启。'"
          :action-label="isEn ? 'Open Safety Policy' : '前往安全策略'"
          :action="goGeneralSafetySettings"
        >
          <button class="btn btn--sm btn--danger" :disabled="locked"
                  @click="askTerminate()">{{ t.instDrawer.terminate }}</button>
        </LockedControlGuard>
      </template>
    </DrawerHeader>
    </template>

    <template #tabs><DrawerTabs :tabs="TABS" :labels="t.instDrawer.tabs" :active="active" @update:active="switchTab" /></template>

      <p v-if="locked" class="warn" role="status">
        {{ inst.state }} · {{ isEn ? 'Actions require a verified account and a stable, active instance.' : '操作需要账号认证通过，且实例未终止、状态稳定、无执行中任务。' }}
      </p>
      <RouterLink v-for="j in runningJobs" :key="j.id" to="/jobs" class="job-banner" @click="closeDrawer()">
        <span class="job-banner__spin" />
        <span class="job-banner__text">{{ j.status === 'queued' ? t.instDrawer.queued : t.instDrawer.running }}: {{ j.title }}</span>
        <span class="mono job-banner__pct">{{ j.progress }}%</span>
      </RouterLink>
      <div v-if="inst.lastError" class="err err--dismissible" role="alert">
        <span class="err__text">{{ inst.lastError }}</span>
        <button type="button" class="err__close" :aria-label="t.common.close"
                @click="dismissInstanceError(inst.id)">
          <Icon icon="tabler:x" width="14" height="14" />
        </button>
      </div>
      <p v-if="detailError" class="err">{{ detailError }}</p>
      <p v-for="w in detail?.warnings ?? []" :key="w" class="warn">{{ w }}</p>

      <div :key="active">
        <InstanceOverviewTab v-if="active === 'overview'" :ctx="ctx" @navigate-tab="(tab: string) => switchTab(tab)" />
        <CollapsibleSection v-else-if="active === 'storage' && rescueJob" id="active-rescue"
          :title="isEn ? 'Auto-Rescue' : '9 步自动救砖'" tone="on" :badge="isEn ? 'Running' : '救砖中'">
          <RouterLink to="/jobs" @click="closeDrawer()">{{ rescueJob.title }} · {{ rescueJob.progress }}%</RouterLink>
        </CollapsibleSection>
        <template v-else-if="locked && ['network', 'storage', 'console'].includes(active)" />
        <InstanceNetworkTab v-else-if="active === 'network'" :ctx="ctx" />
        <InstanceStorageRescueTab v-else-if="active === 'storage'" :ctx="ctx" />
        <InstanceMetricsTab v-else-if="active === 'metrics'" :ctx="ctx" />
        <InstanceConsoleTab v-else-if="active === 'console'" :ctx="ctx" />
        <InstanceHistoryTab v-else :ctx="ctx" />
      </div>
  </ModalDialog>
</template>

<style scoped>
.err, .warn {
  margin: 12px 16px 0; padding: 10px 12px; border-radius: var(--radius-md);
  font-size: 12px; line-height: 18px;
}
.err { border: 1px solid var(--destructive); background: var(--danger-soft); color: var(--destructive); }
.warn { border: 1px solid var(--warning); background: var(--warning-soft); color: var(--warning); }
.err--dismissible {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
}
.err__text { flex: 1 1 auto; min-width: 0; word-break: break-word; }
.err__close {
  flex: 0 0 auto; border: 0; background: transparent; color: inherit;
  opacity: 0.75; cursor: pointer; padding: 0 2px; font-size: 12px; line-height: 18px;
}
.err__close:hover { opacity: 1; }
.job-banner {
  display: flex; align-items: center; gap: 10px; margin: 0 0 10px; padding: 9px 12px;
  border-radius: var(--radius-md); border: 1px solid var(--primary);
  background: var(--bg-inset); color: var(--foreground); font-size: 12px; text-decoration: none;
}
.job-banner:hover { background: var(--bg-hover); }
.job-banner__spin {
  width: 10px; height: 10px; flex: 0 0 auto; border-radius: var(--radius-full);
  border: 2px solid var(--primary); border-right-color: transparent; animation: job-spin 0.9s linear infinite;
}
.job-banner__text { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.job-banner__pct { color: var(--muted-foreground); }
@keyframes job-spin { to { transform: rotate(360deg); } }
</style>
