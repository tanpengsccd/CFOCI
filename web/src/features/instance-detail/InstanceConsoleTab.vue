<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { instances as instancesApi, terminal as terminalApi } from '@/api'
import { buildCloudShellUrl } from '@/lib/wave3'
import SectionCard from '@/components/SectionCard.vue'
import CheckList from '@/components/CheckList.vue'
import CodeBlock from '@/components/CodeBlock.vue'
import type { InstanceDetailWorkspace } from './useInstanceDetail'

const props = defineProps<{ ctx: InstanceDetailWorkspace }>()
const router = useRouter()
const { closeDrawer, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const sshPublicKey = ref('')
const consoleCreating = ref(false)
const consoleResult = ref<{ serialConsoleCommand: string; vncConsoleCommand: string } | null>(null)
const cloudShellUrl = ref('')

const effectiveCloudShellUrl = computed(() =>
  cloudShellUrl.value || buildCloudShellUrl(props.ctx.inst.value?.region)
)

async function loadCloudShellDeepLink() {
  const inst = props.ctx.inst.value
  if (!inst) return
  try {
    const res = await terminalApi.listConsoleConnections(inst.accountId, inst.id, inst.region)
    if (res.cloudShellUrl) cloudShellUrl.value = res.cloudShellUrl
  } catch {
    // fallback to region-derived Cloud Shell URL
  }
}

function openInWebSsh() {
  const inst = props.ctx.inst.value
  if (!inst) return
  closeDrawer()
  void router.push({
    path: '/terminal',
    query: {
      tab: 'ssh',
      accountId: inst.accountId,
      instanceId: inst.id
    }
  })
}

function openInNoVnc() {
  const inst = props.ctx.inst.value
  if (!inst) return
  closeDrawer()
  void router.push({
    path: '/terminal',
    query: {
      tab: 'vnc',
      accountId: inst.accountId,
      region: inst.region,
      instanceId: inst.id
    }
  })
}

async function createConsole() {
  const key = sshPublicKey.value.trim()
  if (!key) {
    toast({ tone: 'warning', title: t.instDrawer.needSshKey })
    return
  }
  if (!key.startsWith('ssh-rsa')) {
    toast({
      tone: 'warning',
      title: t.instDrawer.rsaOnlyTitle,
      body: t.instDrawer.rsaOnlyBody,
      command: 'ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console'
    })
    return
  }
  consoleCreating.value = true
  try {
    const result = await instancesApi.console(props.ctx.getId(), key)
    consoleResult.value = result
    toast({ tone: 'success', title: t.instDrawer.consoleCreated, body: result.notice })
  } catch (err) {
    toastError(t.instDrawer.consoleFailed, err)
  } finally {
    consoleCreating.value = false
  }
}

onMounted(() => {
  void loadCloudShellDeepLink()
})
</script>

<template>
  <div class="tab-stack">
    <SectionCard
      :title="isEn ? 'Browser Workbench & Rescue Quick Access' : '控制台 / 救砖直达入口'"
      :note="isEn ? 'Jump straight into WebSSH, noVNC rescue canvas, or Oracle Cloud Shell' : '一键进入浏览器 WebSSH 终端、noVNC 图形救砖或区域 Oracle Cloud Shell'"
    >
      <div class="pad">
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn--sm btn--primary" @click="openInWebSsh">
            <Icon icon="tabler:terminal-2" width="15" height="15" />
            <span>{{ isEn ? 'Open in WebSSH' : '在 WebSSH 中打开' }}</span>
          </button>
          <button type="button" class="btn btn--sm" @click="openInNoVnc">
            <Icon icon="tabler:device-desktop-analytics" width="15" height="15" />
            <span>{{ isEn ? 'Launch noVNC Rescue' : '启动 noVNC 救砖' }}</span>
          </button>
          <a
            :href="effectiveCloudShellUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn--sm"
          >
            <Icon icon="tabler:cloud-computing" width="15" height="15" />
            <span>{{ isEn ? 'Open Cloud Shell ↗' : '打开 Cloud Shell ↗' }}</span>
          </a>
        </div>
      </div>
    </SectionCard>

    <SectionCard :title="t.instDrawer.serialConsole" :note="t.instDrawer.serialNote">
      <CheckList :items="[
        { tone: 'info', text: t.instDrawer.serialInfo1 },
        { tone: 'info', text: t.instDrawer.serialInfo2 }
      ]" />
    </SectionCard>

    <SectionCard :title="t.instDrawer.createConn">
      <div class="pad">
        <div class="field">
          <label for="conkey">{{ t.instDrawer.rsaKey }}</label>
          <textarea id="conkey" v-model="sshPublicKey" class="textarea" style="height: 68px"
                    spellcheck="false" placeholder="ssh-rsa AAAAB3NzaC1yc2E…" />
          <p class="hint">
            {{ t.instDrawer.rsaHint }}
            <code>ssh-keygen -t rsa -b 4096 -f ~/.ssh/oci_console</code>
          </p>
        </div>
        <button class="btn btn--sm" :disabled="consoleCreating" @click="createConsole()">
          {{ consoleCreating ? t.instDrawer.creating : t.instDrawer.createConsole }}
        </button>
      </div>
    </SectionCard>

    <template v-if="consoleResult">
      <SectionCard :title="t.instDrawer.serialCmd" :note="t.instDrawer.runLocally">
        <CodeBlock copyable :code="consoleResult.serialConsoleCommand" />
      </SectionCard>
      <SectionCard :title="t.instDrawer.vncCmd" :note="t.instDrawer.vncNote">
        <CodeBlock copyable :code="consoleResult.vncConsoleCommand" />
      </SectionCard>
    </template>
  </div>
</template>

<style scoped>
.tab-stack { display: flex; flex-direction: column; gap: 12px; }
.pad { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
@media (max-width: 767px) {
  .pad { padding: 12px 14px; }
}
</style>
