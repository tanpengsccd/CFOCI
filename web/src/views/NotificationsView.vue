<script setup lang="ts">
/**
 * §4.7 通知：渠道卡片 + 事件订阅矩阵。
 *
 * 渠道的配置字段由后端下发（kinds），前端据此动态渲染表单——
 * 这样后端新增一种渠道时前端不用跟着改。
 */
import { Icon } from '@iconify/vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import { locale, t } from '@/i18n'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useStore } from '@/store'
import SelectMenu from '@/components/SelectMenu.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import {
  notifications as notifyApi,
  type ChannelDTO, type ChannelKindDTO, type NotifyEventDTO
} from '@/api'
import SectionCard from '@/components/SectionCard.vue'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import CheckList from '@/components/CheckList.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'

const props = withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
const { toast, toastError, ask } = useStore()

const channels = ref<ChannelDTO[]>([])
const kinds = ref<ChannelKindDTO[]>([])

/** 渠道类型选项（<=6 项用行内 Radio，超过退回下拉） */
const kindOptions = computed(() => kinds.value.map(k => ({ value: k.kind, label: k.label })))
const kindGroups = computed(() => [{
  label: '',
  options: kindOptions.value
}])
const events = ref<NotifyEventDTO[]>([])
const loading = ref(true)
const testing = ref<string | null>(null)

/** 新建/编辑表单。editingId 为 null 表示新建。 */
const editingId = ref<string | null>(null)
const formOpen = ref(false)
const saving = ref(false)
const draftTestError = ref('')
const draftTestOk = ref('')
const form = reactive({
  kind: 'telegram',
  name: '',
  config: {} as Record<string, string>,
  events: [] as string[]
})

function clearDraftTestState() {
  draftTestError.value = ''
  draftTestOk.value = ''
}

function switchChannelKind(nextKind: string) {
  if (form.kind === nextKind) return
  form.kind = nextKind
  form.config = {}
  clearDraftTestState()
}

watch(() => [form.kind, form.name, JSON.stringify(form.config)], () => {
  clearDraftTestState()
})

const currentKind = computed(() => kinds.value.find(k => k.kind === form.kind))

const en = computed(() => locale.value === 'en')
function missing(kind: string, config: Record<string, string>) {
  const def = kinds.value.find(k => k.kind === kind)
  if (!def) {
    return en.value ? `Select ${t.capNotify.ntf.type} first` : `请先选择${t.capNotify.ntf.type}`
  }
  const fields = def.fields.filter(f => f.required && !config[f.key]?.trim()).map(f => f.label)
  if (fields.length === 0) return ''
  return en.value
    ? `Fill in ${fields.join(', ')} first`
    : `请先填写 ${fields.join('、')}`
}
const required = computed(() => missing(form.kind, form.config))
const saveReason = computed(() => !form.name.trim() ? t.capNotify.ntf.nameRequired : required.value)
const testReason = computed(() => required.value || (Object.values(form.config).some(v => v.includes('••••'))
  ? (en.value ? 'Re-enter masked credentials for a draft test.' : '草稿直测需重新输入已打码的凭据。') : ''))
async function testDraft() {
  if (testing.value || testReason.value) return
  testing.value = 'draft'
  clearDraftTestState()
  try {
    const result = await notifyApi.testDraft({ kind: form.kind, name: form.name, config: form.config })
    if (result.ok) {
      draftTestOk.value = t.capNotify.ntf.testSent(form.name || form.kind)
    } else {
      draftTestError.value = result.error || t.capNotify.ntf.testFailedShort
    }
    toast(result.ok
      ? { tone: 'success', title: t.capNotify.ntf.testSent(form.name || form.kind) }
      : { tone: 'danger', title: t.capNotify.ntf.testFailedShort, body: result.error })
  } catch (err) {
    draftTestError.value = err instanceof Error ? err.message : t.capNotify.ntf.testFailedShort
    toastError(t.capNotify.ntf.testFailedShort, err)
  } finally { testing.value = null }
}

async function load() {
  loading.value = true
  try {
    const [list, evt] = await Promise.all([notifyApi.list(), notifyApi.events()])
    channels.value = list.channels
    kinds.value = list.kinds
    events.value = evt.events
    if (!kinds.value.some(k => k.kind === form.kind)) {
      form.kind = kinds.value[0]?.kind ?? ''
    }
  } catch (err) {
    toastError(t.capNotify.ntf.loadFailed, err)
  } finally {
    loading.value = false
  }
}

function openCreate() {
  editingId.value = null
  form.kind = kinds.value[0]?.kind ?? ''
  form.name = ''
  form.config = {}
  form.events = events.value.map(e => e.key)
  clearDraftTestState()
  formOpen.value = true
}

function openEdit(ch: ChannelDTO) {
  editingId.value = ch.id
  form.kind = ch.kind
  form.name = ch.name
  // 直接回填后端给的（已打码）配置。提交时若某字段仍是打码值，
  // 后端会保留原值，所以原样回填是安全的。
  form.config = { ...ch.config }
  form.events = [...ch.events]
  clearDraftTestState()
  formOpen.value = true
}

function closeForm() {
  clearDraftTestState()
  form.config = {}
  formOpen.value = false
}

async function save() {
  if (saving.value || required.value) return
  if (!form.name.trim()) {
    toast({ tone: 'danger', title: t.capNotify.ntf.nameRequired })
    return
  }
  saving.value = true
  try {
    if (editingId.value) {
      await notifyApi.update(editingId.value, {
        name: form.name.trim(), config: form.config, events: form.events
      })
    } else {
      await notifyApi.create({
        kind: form.kind, name: form.name.trim(), config: form.config, events: form.events
      })
    }
    formOpen.value = false
    await load()
    toast({ tone: 'success', title: editingId.value ? t.capNotify.ntf.updated : t.capNotify.ntf.added })
  } catch (err) {
    toastError(t.capNotify.ntf.saveFailed, err)
  } finally {
    saving.value = false
  }
}

async function toggleEnabled(ch: ChannelDTO) {
  try {
    await notifyApi.update(ch.id, { enabled: !ch.enabled })
    await load()
  } catch (err) {
    toastError(t.capNotify.ntf.actionFailed, err)
  }
}

function removeChannel(ch: ChannelDTO) {
  ask({
    level: 2,
    title: t.capNotify.ntf.deleteTitle(ch.name),
    body: t.capNotify.ntf.deleteBody,
    okLabel: t.common.delete,
    onConfirm: async () => {
      try {
        await notifyApi.remove(ch.id)
        await load()
        toast({ tone: 'warning', title: t.capNotify.ntf.deleted(ch.name) })
      } catch (err) {
        toastError(t.capNotify.ntf.deleteFailed, err)
      }
    }
  })
}

/** 测试发送始终返回 200，成功与否看 ok 字段。 */
async function sendTest(ch: ChannelDTO) {
  testing.value = ch.id
  try {
    const result = await notifyApi.test(ch.id)
    if (result.ok) {
      toast({
        tone: 'success', title: t.capNotify.ntf.testSent(ch.name),
        body: t.capNotify.ntf.testSentBody
      })
    } else {
      toast({ tone: 'danger', title: t.capNotify.ntf.testFailed(ch.name), body: result.error }, 9000)
    }
    await load()
  } catch (err) {
    toastError(t.capNotify.ntf.testFailedShort, err)
  } finally {
    testing.value = null
  }
}

/** 订阅矩阵：行=事件，列=已配置的渠道。 */
const enabledChannels = computed(() => channels.value.filter(c => c.enabled))

const subscribed = (ch: ChannelDTO, eventKey: string) => ch.events.includes(eventKey)

async function toggleSubscription(ch: ChannelDTO, eventKey: string) {
  const next = subscribed(ch, eventKey)
    ? ch.events.filter(e => e !== eventKey)
    : [...ch.events, eventKey]
  try {
    await notifyApi.update(ch.id, { events: next })
    ch.events = next
  } catch (err) {
    toastError(t.capNotify.ntf.subFailed, err)
  }
}

const kindLabel = (kind: string) => kinds.value.find(k => k.kind === kind)?.label ?? kind

/** 渠道配置的一行摘要，机密字段已由后端打码。 */
function configSummary(ch: ChannelDTO): string {
  const parts = Object.entries(ch.config)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${v}`)
  return parts.length ? parts.join(' · ') : t.capNotify.ntf.notConfigured
}

onMounted(load)
</script>

<template>
  <div :class="props.embedded ? 'space-y-4' : 'page'">
    <header v-if="!formOpen && !props.embedded" class="page-head">
      <div>
        <h1 class="page-title">{{ t.capNotify.ntf.title }}</h1>
        <p class="page-sub">{{ t.capNotify.ntf.subtitle }}</p>
      </div>
      <button class="btn" @click="openCreate()">{{ t.capNotify.ntf.addChannel }}</button>
    </header>

    <SectionCard v-if="!formOpen" :title="t.capNotify.ntf.channels + ' · ' + enabledChannels.length + '/' + channels.length" :note="t.capNotify.ntf.channelsNote">
      <template v-if="props.embedded" #action>
        <button class="btn btn--sm" @click="openCreate()">{{ t.capNotify.ntf.addChannel }}</button>
      </template>
      <!-- 只在还没有数据时画骨架：每次保存后都会重拉，若一律显示骨架，列表会闪一下 -->
      <SkeletonRows v-if="loading && channels.length === 0" :rows="3" />
      <EmptyState v-else-if="channels.length === 0" :title="t.capNotify.ntf.emptyTitle"
                  :sub="t.capNotify.ntf.emptyBody" />
      <div v-else class="cards reveal">
        <article v-for="ch in channels" :key="ch.id" class="chcard" :class="{ 'is-on': ch.enabled }">
          <header class="chcard__head">
            <h3 class="chcard__title">{{ ch.name }}</h3>
            <span class="chcard__kind">{{ kindLabel(ch.kind) }}</span>
            <LockedControlGuard class="shrink-0" :block="false" :visible-reason="false" :locked="!ch.enabled && !!missing(ch.kind, ch.config)" :reason="missing(ch.kind, ch.config)">
            <button :aria-label="ch.name" class="track" role="switch" :aria-checked="ch.enabled"
                    :class="{ 'is-on': ch.enabled }" @click="toggleEnabled(ch)">
              <span class="knob" />
            </button>
            </LockedControlGuard>
          </header>

          <p class="chcard__config mono">{{ configSummary(ch) }}</p>
          <p class="mt-2 text-xs text-muted-foreground">{{ t.capNotify.ntf.subscribedEvents }} · {{ ch.events.length }}/{{ events.length }}</p>
          <p v-if="ch.lastError" class="chcard__err">{{ ch.lastError }}</p>

          <div class="chcard__foot">
            <LockedControlGuard :block="false" :visible-reason="false" :locked="!!missing(ch.kind, ch.config)" :reason="missing(ch.kind, ch.config)">
            <button class="btn btn--sm" :disabled="!!testing" @click="sendTest(ch)">
              {{ testing === ch.id ? t.capNotify.ntf.sending : t.capNotify.ntf.sendTest }}
            </button>
            </LockedControlGuard>
            <button class="btn btn--sm" @click="openEdit(ch)">{{ t.common.edit }}</button>
            <button class="btn btn--sm btn--danger" @click="removeChannel(ch)">{{ t.common.delete }}</button>
            <span class="t-2xs chcard__state" :style="{
              color: ch.lastError ? 'var(--destructive)' : ch.enabled ? 'var(--success)' : 'var(--text-tertiary)'
            }">
              {{ ch.lastError ? t.capNotify.ntf.lastFailed : ch.enabled ? t.capNotify.ntf.on : t.capNotify.ntf.off }}
            </span>
          </div>
          <p
            v-if="missing(ch.kind, ch.config)"
            data-lock-reason
            class="mt-2 mb-0 flex items-center gap-1 text-xs leading-5 break-words text-warning"
          >
            <Icon icon="tabler:info-circle" width="14" height="14" class="shrink-0" />
            <span>{{ missing(ch.kind, ch.config) }}</span>
          </p>
        </article>
      </div>
    </SectionCard>

    <SectionCard v-if="formOpen" :title="editingId ? t.capNotify.ntf.editChannel : t.capNotify.ntf.addChannel" class="mt">
      <div class="form">
        <div v-if="!editingId" class="field">
          <span class="t-xs dim">{{ t.capNotify.ntf.type }}</span>
          <SegmentedControl
            v-if="kindOptions.length > 0 && kindOptions.length <= 6"
            :model-value="form.kind"
            :options="kindOptions"
            wrap
            :aria-label="t.capNotify.ntf.channelType"
            @update:model-value="v => switchChannelKind(String(v))"
          />
          <SelectMenu
            v-else
            :model-value="form.kind"
            :groups="kindGroups"
            :min-width="200"
            :aria-label="t.capNotify.ntf.channelType"
            @update:model-value="v => switchChannelKind(String(v))"
          />
        </div>

        <div class="field">
          <label for="cname">{{ t.capNotify.ntf.name }}</label>
          <input id="cname" v-model="form.name" class="input" :placeholder="t.capNotify.ntf.namePlaceholder" />
        </div>

        <div v-for="f in currentKind?.fields ?? []" :key="f.key" class="field">
          <label :for="`cfg-${f.key}`">
            {{ f.label }}<span v-if="f.required" class="req">*</span>
          </label>
          <SegmentedControl
            v-if="f.options?.length && f.options.length <= 6"
            :model-value="form.config[f.key] ?? ''"
            :options="f.options"
            wrap
            :aria-label="f.label"
            @update:model-value="v => (form.config[f.key] = String(v))"
          />
          <SelectMenu
            v-else-if="f.options?.length"
            :model-value="form.config[f.key] ?? ''"
            :groups="[{ label: '', options: f.options }]"
            :aria-label="f.label"
            @update:model-value="v => (form.config[f.key] = v)"
          />
          <input v-else :id="`cfg-${f.key}`" v-model="form.config[f.key]" class="input mono" autocomplete="off"
                 :type="f.secret ? 'password' : 'text'" :placeholder="f.hint" />
          <p v-if="f.hint" class="hint">{{ f.hint }}</p>
        </div>

        <LockedControlGuard class="self-start" :block="false" :locked="!!testReason" :reason="testReason">
          <button class="btn" :disabled="!!testing" @click="testDraft">
            {{ testing ? t.capNotify.ntf.sending : t.capNotify.ntf.sendTest }}
          </button>
        </LockedControlGuard>
        <p v-if="draftTestError" role="alert" data-notify-draft-error class="m-0 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {{ draftTestError }}
        </p>
        <p v-else-if="draftTestOk" role="status" data-notify-draft-ok class="m-0 rounded-lg border border-primary/30 bg-success/10 px-3 py-2 text-xs text-success">
          {{ draftTestOk }}
        </p>
        <CollapsibleSection
          id="notify-subscribed-events"
          :title="t.capNotify.ntf.subscribedEvents"
          :badge="`${form.events.length}/${events.length}`"
          icon="tabler:bell-ringing"
          :default-open="false"
        >
          <div class="evt-list">
            <Checkbox
              v-for="e in events"
              :key="e.key"
              v-model="form.events"
              :value="e.key"
              align="start"
              class="evt"
            >
              <span class="evt__label">{{ e.label }}</span>
              <span class="evt__desc">{{ e.description }}</span>
            </Checkbox>
          </div>
        </CollapsibleSection>

        <div class="form__foot">
          <button class="btn" @click="closeForm()">{{ t.common.cancel }}</button>
          <LockedControlGuard :block="false" :locked="!!saveReason" :reason="saveReason">
          <button class="btn btn--primary" :disabled="saving" @click="save()">
            {{ saving ? t.common.saving : t.common.save }}
          </button>
          </LockedControlGuard>
        </div>
      </div>
    </SectionCard>

    <!-- 还没有启用的渠道时订阅矩阵没有列，整块不显示；但用户正是在这时候
         决定要不要配渠道，得先让他知道能收到什么（静态参考清单默认折叠）。 -->
    <SectionCard v-if="!formOpen && !loading && enabledChannels.length === 0 && events.length > 0"
                 :default-collapsed="true"
                 :title="t.capNotify.ntf.eventsTitle" :note="t.capNotify.ntf.eventsNote" class="mt">
      <CheckList :items="events.map(e => ({ tone: 'info', text: `${e.label} —— ${e.description}` }))" />
    </SectionCard>

    <SectionCard v-if="!formOpen && enabledChannels.length > 0" :title="t.capNotify.ntf.matrixTitle" :note="t.capNotify.ntf.matrixNote" class="mt">
      <div class="table-scroll">
        <div class="matrix" :style="{ gridTemplateColumns: `minmax(150px, 1fr) repeat(${enabledChannels.length}, 88px)` }">
          <span />
          <span v-for="c in enabledChannels" :key="c.id" class="matrix__col">{{ c.name }}</span>
          <template v-for="e in events" :key="e.key">
            <span class="matrix__label" :title="e.description">{{ e.label }}</span>
            <span v-for="c in enabledChannels" :key="c.id" class="matrix__cell">
              <button class="check" :class="{ 'is-on': subscribed(c, e.key) }"
                      role="checkbox" :aria-checked="subscribed(c, e.key)"
                      :aria-label="`${e.label} → ${c.name}`"
                      @click="toggleSubscription(c, e.key)">
                <Icon v-if="subscribed(c, e.key)" icon="tabler:check" width="12" height="12" />
              </button>
            </span>
          </template>
        </div>
      </div>
    </SectionCard>
  </div>
</template>

<style scoped>
.mt { margin-top: 16px; }
.cards { padding: 16px 20px; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(320px, 100%), 1fr)); gap: 14px; }
.chcard { min-width: 0; overflow-wrap: anywhere; padding: 16px; border-radius: var(--radius-md); border: 1px solid var(--border-subtle); background: var(--bg-inset); }
.chcard.is-on { border-color: var(--border-control); }
.chcard__head { display: flex; align-items: center; gap: 10px; }
.chcard__title { margin: 0; flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; font-size: 14px; font-weight: 600; }
.chcard__kind { flex: 0 0 auto; font-size: 12px; color: var(--text-tertiary); }
.chcard__config { margin: 8px 0 0; font-size: 12px; color: var(--text-tertiary); word-break: break-all; }
.chcard__err { margin: 8px 0 0; font-size: 12px; color: var(--destructive); word-break: break-all; }
.chcard__foot { margin-top: 12px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.chcard__state { background: var(--card); padding: 3px 8px; border-radius: var(--radius-full); margin-left: auto; }

.track { width: 36px; height: 20px; flex: 0 0 auto; border: 0; border-radius: var(--radius-full); background: var(--border-control); position: relative; cursor: pointer; }
.track.is-on { background: var(--primary); }
.knob { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: var(--radius-full); background: #fff; transition: transform var(--dur-fast) var(--ease-standard); }
.track.is-on .knob { transform: translateX(16px); }

.form { padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; max-width: 520px; }
.form__foot { flex-wrap: wrap; display: flex; align-items: flex-start; gap: 10px; justify-content: flex-end; }
.req { color: var(--destructive); margin-left: 3px; }
.hint { margin: 4px 0 0; font-size: 12px; color: var(--text-tertiary); }
.evt-list { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
.evt { display: flex; align-items: flex-start; gap: 9px; cursor: pointer; }
.evt__label { display: block; font-size: 13px; }
.evt__desc { display: block; font-size: 12px; color: var(--text-tertiary); }

.matrix { padding: 16px 20px; display: grid; gap: 4px; align-items: center; }
.matrix__col { font-size: 12px; color: var(--text-tertiary); text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.matrix__label { font-size: 13px; padding: 7px 0; }
.matrix__cell { display: flex; justify-content: center; padding: 7px 0; }
.check {
  width: 17px; height: 17px; display: flex; align-items: center; justify-content: center;
  border-radius: 5px; border: 1px solid var(--border-control); background: transparent;
  color: transparent; font-size: 12px; cursor: pointer;
}
.check.is-on { background: var(--primary); border-color: var(--primary); color: var(--primary-foreground); }

@media (max-width: 767px) {
  .cards { padding: 14px; }
  .form { padding: 14px; max-width: none; }
  .form__foot { flex-wrap: wrap; }
  .matrix { padding: 14px; }
  .check { width: 24px; height: 24px; font-size: 12px; }
}
@media (max-width: 480px) {
  .cards, .form, .chcard { padding: 10px; }
  .chcard__foot { gap: 4px; }
  .chcard__foot .btn { padding-inline: 7px; }
  .track::after, .check::after { content: ''; position: absolute; inset: -12px -4px; }
  .check { position: relative; }
  .check::after { inset: -10px; }
  .matrix__cell { min-height: 44px; }
}
</style>
