<script setup lang="ts">
/** §4.3.1 添加账号弹窗：整段粘贴 OCI config 自动解析 + 逐项校验 */
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import { locale, t } from '@/i18n'
import { computed, reactive, ref, watch } from 'vue'
import { useStore } from '@/store'
import { markWorkspaceDirty } from '@/composables/usePageCache'
import { acctColor } from '@/lib/format'
import { accounts as accountsApi, errorText, type CheckStepDTO, type ConfigProfileDTO, type PermReportDTO } from '@/api'
import type { AccountColorIndex, CheckItem } from '@/types'
import ModalDialog from '@/components/cfsmx/ModalDialog.vue'
import { buildDraftFromConfigProfile, suggestAccountCode, formatCheckError, isOciConfig, pemIssue } from '@/lib/accountInput'
import SectionCard from '@/components/SectionCard.vue'
import CredentialField from '@/components/CredentialField.vue'
import CheckList from '@/components/CheckList.vue'
import PermissionReport from '@/components/PermissionReport.vue'
import ApiSetupGuide from '@/components/ApiSetupGuide.vue'

const { state, closeDrawer, toast, toastError, nextColorIndex, loadAccounts, syncNow } = useStore()

const form = reactive({
  paste: '',
  parsed: false,
  tenancy: '',
  user: '',
  fingerprint: '',
  region: '',
  key: '',
  alias: '',
  code: '',
  colorIndex: nextColorIndex() as AccountColorIndex
})

const testing = ref(false)
const saving = ref(false)
const parsingConfig = ref(false)
const steps = ref<CheckStepDTO[]>([])
const testError = ref('')
const testAdvice = ref('')

/* ---------- 权限自检 ---------- */

const permReport = ref<PermReportDTO | null>(null)
const permLoading = ref(false)
const permError = ref('')
let revision = 0
watch(draftBody, () => {
  revision++
  steps.value = []
  testError.value = testAdvice.value = permError.value = ''
  permReport.value = null
}, { flush: 'sync' })

function draftBody() {
  return {
    tenancyOcid: form.tenancy,
    userOcid: form.user,
    fingerprint: form.fingerprint,
    privateKeyPem: form.key,
    region: form.region
  }
}

/** 连接测试通过后接着查权限：凭据都不通时查权限没有意义。 */
async function runPermCheck() {
  const version = revision
  permLoading.value = true
  permError.value = ''
  try {
    const result = await accountsApi.checkDraftPermissions(draftBody())
    if (version === revision) permReport.value = result.report
  } catch (err) {
    if (version === revision) permError.value = errorText(err)
  } finally {
    permLoading.value = false
  }
}

/**
 * 一个交互消除 80% 的配置错误：整段粘贴 → 自动填充。
 *
 * 解析交给后端而不是前端正则：后端要处理 BOM、冒号分隔、
 * 缺少 [DEFAULT] 头、多 profile 等一堆边角情况，两边各写一遍
 * 只会让它们慢慢跑偏。
 */
const credential = ref<InstanceType<typeof CredentialField>>()
async function importConfig(file: File) {
  try {
    if (file.size <= 65536) {
      const text = await file.text()
      if (isOciConfig(text)) {
        form.paste = text
        await parseConfig()
        return
      }
    }
    await credential.value?.importFile(file)
  } catch { toast({ tone: 'danger', title: t.ui.pemReadError }) }
}
function pasteConfig(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text/plain')
  if (!text || !isOciConfig(text)) return
  event.preventDefault()
  form.paste = text
  void parseConfig()
}
const parsedProfiles = ref<ConfigProfileDTO[]>([])
const selectedProfileIndex = ref(0)
const lastSuggestedAlias = ref('')

function applyParsedProfile(idx: number, announce = true) {
  const p = parsedProfiles.value[idx]
  if (!p) return
  selectedProfileIndex.value = idx
  const applied = buildDraftFromConfigProfile(p, {
    locale: locale.value,
    existingCodes: state.accounts.map(a => a.code),
    currentAlias: form.alias,
    lastSuggestedAlias: lastSuggestedAlias.value,
    manualCode: manual.value,
    currentCode: form.code
  })
  form.tenancy = applied.tenancy
  form.user = applied.user
  form.fingerprint = applied.fingerprint
  form.region = applied.region
  form.parsed = true
  profile.value = applied.profileName
  form.alias = applied.alias
  lastSuggestedAlias.value = applied.suggestedAlias
  if (!manual.value) form.code = applied.code

  if (!announce) return
  if (p.hasPassPhrase) {
    toast({
      tone: 'warning',
      title: t.addAcctProxy.add.passphraseTitle,
      body: t.addAcctProxy.add.passphraseBody
    }, 12000)
    return
  }

  toast({
    tone: p.complete ? 'success' : 'warning',
    title: t.addAcctProxy.add.parsed(applied.foundFields.length),
    body: p.complete
      ? applied.foundFields.join(' · ')
      : t.addAcctProxy.add.stillMissing((p.missing ?? []).join(t.addAcctProxy.add.listSep))
  })
}

let parseVersion = 0
async function parseConfig() {
  if (parsingConfig.value || !form.paste.trim()) return
  const version = ++parseVersion
  const source = form.paste
  parsingConfig.value = true
  try {
    const { profiles } = await accountsApi.parseConfig(source)
    if (version !== parseVersion || source !== form.paste) return
    parsedProfiles.value = profiles
    selectedProfileIndex.value = 0
    if (!profiles[0]) return
    applyParsedProfile(0, true)
  } catch (err) {
    toastError(t.addAcctProxy.add.parseFailed, err)
  } finally {
    if (version === parseVersion) parsingConfig.value = false
  }
}

const profile = ref('')
const custom = ref(false)
const manual = ref(false)
watch(() => suggestAccountCode(profile.value, form.region, state.accounts.map(a => a.code)), code => {
  if (!manual.value) form.code = code
}, { immediate: true })
const validCode = computed(() => /^[A-Z0-9]{2,4}$/.test(form.code))
const takenColors = computed(() => new Set(state.accounts.map(a => a.colorIndex)))
const codeTaken = computed(() =>
  state.accounts.some(a => a.code.toUpperCase() === form.code.toUpperCase())
)

const canTest = computed(() =>
  !!form.tenancy.trim() && !!form.user.trim() && !!form.fingerprint.trim() && !!form.region.trim() && !pemIssue(form.key)
)

const canSave = computed(() =>
  canTest.value && !testing.value && !!form.alias.trim() &&
  validCode.value && !codeTaken.value
)

/** 把后端的逐项校验结果映射成 CheckList 的条目。 */
const checks = computed<CheckItem[]>(() => {
  if (testing.value && steps.value.length === 0) {
    return [{ tone: 'info', text: t.addAcctProxy.add.checking }]
  }
  if (steps.value.length === 0) {
    return [{ tone: 'info', text: t.addAcctProxy.add.clickTest }]
  }

  const items: CheckItem[] = steps.value.map(s => ({
    tone: s.ok ? 'ok' : 'fail',
    text: s.detail ? `${s.label} · ${s.detail}` : s.label
  }))
  if (testError.value) {
    items.push({ tone: 'fail', text: testError.value })
  }
  if (testAdvice.value) {
    items.unshift({ tone: 'warn', text: testAdvice.value })
  }
  return items
})

async function runTest() {
  if (!canTest.value || testing.value) return
  const version = revision
  testing.value = true
  steps.value = []
  testError.value = ''
  testAdvice.value = ''
  permReport.value = null
  permError.value = ''

  let passed = false
  try {
    const result = await accountsApi.checkDraft(draftBody())
    if (version !== revision) return
    passed = result.ok
    steps.value = result.steps
    if (!result.ok) {
      testError.value = formatCheckError(result.errorCode, result.errorText)
      testAdvice.value = result.accountMayBeInvalid ? t.ui.invalidAccount : result.advice ?? ''
    } else if (result.advice) {
      testAdvice.value = result.advice
    }
    // 校验顺带把区域订阅带回来了，用主区域补全默认区域。
    if (result.ok && result.homeRegion && !form.region) form.region = result.homeRegion
  } catch (err) {
    if (version === revision) testError.value = errorText(err)
  } finally {
    testing.value = false
  }
  if (passed) void runPermCheck()
}

async function save() {
  if (!canSave.value || saving.value) return

  saving.value = true
  try {
    const { account, check } = await accountsApi.create({
      alias: form.alias.trim(),
      code: manual.value ? form.code : undefined,
      colorIndex: form.colorIndex,
      tenancyOcid: form.tenancy,
      userOcid: form.user,
      fingerprint: form.fingerprint,
      privateKeyPem: form.key,
      defaultRegion: form.region
    })

    await loadAccounts()
    state.accountFilter.add(account.id)
    markWorkspaceDirty(account.id)
    closeDrawer()
    if (check && !check.ok) {
      toast({ tone: 'danger', title: check.accountMayBeInvalid ? t.ui.invalidAccount : t.acctDrawer.checkFailed,
        body: check.errorText }, 9000)
      return
    }
    toast({
      tone: 'success',
      title: t.addAcctProxy.add.connected(account.alias),
      body: t.addAcctProxy.add.connectedBody(account.code)
    })
    // 新账号刚接进来，立刻拉一次它的实例。
    void syncNow(account.id)
  } catch (err) {
    toastError(t.addAcctProxy.add.saveFailed, err)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <ModalDialog :title="t.addAcctProxy.add.title" @close="closeDrawer()" @file="importConfig">
      <ApiSetupGuide />

      <SectionCard :title="t.addAcctProxy.add.pasteTitle" :note="t.addAcctProxy.add.pasteNote">
        <div class="pad">
          <textarea v-model="form.paste" @paste="pasteConfig" class="textarea paste" spellcheck="false"
                    placeholder="[DEFAULT]&#10;user=ocid1.user.oc1..aaaa…&#10;fingerprint=20:3b:97:13:…&#10;tenancy=ocid1.tenancy.oc1..aaaa…&#10;region=ap-tokyo-1&#10;key_file=/path/to/key.pem" />
          <div class="row">
            <button v-if="form.paste.trim()" type="button" data-parse-config-btn class="btn btn--sm"
                    style="border-color: var(--primary); color: var(--primary)"
                    :disabled="parsingConfig"
                    @click="parseConfig()">
              <span v-if="parsingConfig" class="btn-spin" aria-hidden="true" />
              <span>{{ parsingConfig ? (locale === 'en' ? 'Parsing…' : '解析中…') : t.addAcctProxy.add.parseFill }}</span>
            </button>
          </div>
          <div v-if="parsedProfiles.length > 1" class="profile-switcher" data-profile-switcher>
            <p class="profile-switcher__hint">
              {{ locale === 'en'
                ? `Detected ${parsedProfiles.length} profiles — click to switch and autofill:`
                : `检测到 ${parsedProfiles.length} 个配置段，可一键切换回填：` }}
            </p>
            <div class="profile-switcher__pills" role="group" :aria-label="locale === 'en' ? 'Detected OCI config profiles' : '识别到的 OCI 配置段'">
              <button
                v-for="(p, idx) in parsedProfiles"
                :key="`${p.name}-${idx}`"
                type="button"
                class="pill profile-pill"
                :class="{ 'is-active': selectedProfileIndex === idx }"
                :aria-pressed="selectedProfileIndex === idx"
                @click="applyParsedProfile(idx, true)"
              >
                <span class="mono font-semibold">[{{ p.name }}]</span>
                <span>· {{ p.region || '—' }}</span>
              </button>
            </div>
          </div>
        </div>
      </SectionCard>

      <SectionCard :title="t.addAcctProxy.add.credTitle" :note="t.addAcctProxy.add.credNote">
        <div class="pad">
          <div v-for="fld in [
            { key: 'tenancy', label: t.addAcctProxy.add.tenancy, ph: 'ocid1.tenancy.oc1..' },
            { key: 'user', label: t.addAcctProxy.add.user, ph: 'ocid1.user.oc1..' },
            { key: 'fingerprint', label: t.addAcctProxy.add.fingerprint, ph: '20:3b:97:13:…' },
            { key: 'region', label: t.addAcctProxy.add.region, ph: 'ap-tokyo-1' }
          ]" :key="fld.key" class="field">
            <label>
              {{ fld.label }}
              <span v-if="form.parsed && (form as any)[fld.key]" class="ok-tag">{{ t.addAcctProxy.add.recognized }}</span>
            </label>
            <input v-model="(form as any)[fld.key]" class="input mono"
                   :class="{ 'is-ok': form.parsed && (form as any)[fld.key] }" :placeholder="fld.ph" />
          </div>
          <CredentialField ref="credential" v-model="form.key" :fingerprint="form.fingerprint" />
        </div>
      </SectionCard>

      <SectionCard :title="t.addAcctProxy.add.identityTitle">
        <div class="pad">
          <div class="field">
            <label for="acct-alias">{{ t.addAcctProxy.add.alias }}</label>
            <input id="acct-alias" required v-model="form.alias" class="input" :placeholder="t.addAcctProxy.add.aliasPlaceholder" />
          </div>
          <div class="preview">
            <span class="preview__bar" :style="{ background: acctColor(form.colorIndex) }" />
            <span class="mono preview__code" :style="{ color: acctColor(form.colorIndex) }">{{ form.code || '???' }}</span>
            <span class="t-xs dim">{{ form.alias || t.addAcctProxy.add.unnamedAccount }}</span>
            <span class="preview__hint t-xs dim">{{ t.addAcctProxy.add.previewHint }}</span>
            <button class="btn btn--sm" :aria-expanded="custom" @click="custom = !custom">{{ locale === 'en' ? 'Customize badge and color' : '自定义短徽标与颜色' }}</button>
          </div>
          <div class="badge-options" :class="{ expanded: custom }" :inert="!custom">
            <div class="min-h-0 overflow-hidden">
              <div class="space-y-3 p-1">
                <p class="text-xs text-muted-foreground">{{ locale === 'en' ? 'Compact badge for instances and filters. Generated by region to avoid duplicates.' : '仅用于实例表与筛选器的紧凑徽标，已按区域自动生成并避重' }}</p>
                <div class="field">
                  <label for="acct-code">{{ t.addAcctProxy.add.code }}</label>
                  <input id="acct-code" :value="form.code" class="input mono code-input" pattern="[A-Z0-9]{2,4}" :aria-invalid="!validCode || codeTaken" placeholder="TYO"
                         :style="{ color: acctColor(form.colorIndex) }"
                         @input="manual = true; form.code = ($event.target as HTMLInputElement).value.toUpperCase()" />
                </div>
                <p v-if="codeTaken" class="warn-note">{{ t.addAcctProxy.add.codeTaken }}</p>
                <p v-else-if="!validCode" class="warn-note">{{ t.addAcctProxy.add.codeLength }}</p>

                <div class="field">
                  <label>{{ t.addAcctProxy.add.color }}</label>
                  <div class="swatches">
                    <button v-for="n in 8" :key="n" class="swatch"
                            :class="{ 'is-picked': form.colorIndex === n, 'is-taken': takenColors.has(n as AccountColorIndex) }"
                            :style="{ background: acctColor(n) }"
                            :aria-label="t.addAcctProxy.add.colorN(n, takenColors.has(n as AccountColorIndex))"
                            @click="form.colorIndex = n as AccountColorIndex" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </SectionCard>

      <SectionCard :title="t.addAcctProxy.add.testTitle" :note="t.addAcctProxy.add.testNote">
        <template #action>
          <LockedControlGuard :block="false" :locked="!canTest"
            :reason="locale === 'en' ? 'Complete credentials and region first.' : '请先填写完整凭据与区域。'">
          <button type="button" class="btn btn--sm" style="border-color: var(--primary); color: var(--primary)"
                  :disabled="testing" @click="runTest()">
            <span v-if="testing" class="btn-spin" aria-hidden="true" />
            <span>{{ testing ? t.addAcctProxy.add.checking : steps.length ? t.addAcctProxy.add.retest : t.addAcctProxy.add.test }}</span>
          </button>
          </LockedControlGuard>
        </template>
        <CheckList :items="checks" />
      </SectionCard>

      <SectionCard :title="t.perm.title" :note="t.perm.draftNote">
        <template v-if="permReport || permError" #action>
          <button class="btn btn--sm" :disabled="permLoading" @click="runPermCheck()">
            {{ permLoading ? t.perm.running : t.perm.rerun }}
          </button>
        </template>
        <CheckList v-if="permError" :items="[{ tone: 'fail', text: `${t.perm.failed} · ${permError}` }]" />
        <PermissionReport v-else :report="permReport" :loading="permLoading" :empty-text="t.perm.draftWait" />
      </SectionCard>
    <template #footer>
    <footer class="foot">
      <span class="foot__note t-2xs dim-3">{{ t.addAcctProxy.add.keyNote }}</span>
      <button class="btn whitespace-nowrap shrink-0" @click="closeDrawer()">{{ t.common.cancel }}</button>
      <LockedControlGuard class="shrink-0" :block="false" :visible-reason="false" :locked="!canSave"
        :reason="locale === 'en' ? 'Enter credentials, alias and a unique code.' : '请补齐凭据、别名和唯一短代号。'">
      <button type="button" class="btn btn--primary whitespace-nowrap shrink-0" :disabled="saving" @click="save()">
        <span v-if="saving" class="btn-spin" aria-hidden="true" />
        <span>{{ saving ? t.common.saving : t.addAcctProxy.add.saveAccount }}</span>
      </button>
      </LockedControlGuard>
    </footer>
  </template>
  </ModalDialog>
</template>

<style scoped>
.badge-options { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 180ms cubic-bezier(.23,1,.32,1); }
.badge-options.expanded { grid-template-rows: 1fr; transition-duration: 240ms; }
.badge-options:not(.expanded) { visibility: hidden; }
@media (prefers-reduced-motion: reduce) { .badge-options { transition: none; } }
.pad { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.paste { min-height: 132px; height: 132px; }
.row { display: flex; gap: 8px; }
.profile-switcher {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border);
  background: var(--bg-inset);
}
.profile-switcher__hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted-foreground);
}
.profile-switcher__pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.profile-pill {
  gap: 4px;
}
.ok-tag { margin-left: 6px; font-size: 12px; color: var(--success); }
.input.is-ok { border-color: var(--success); background: var(--success-soft); }

.code-input { font-weight: 600; text-transform: uppercase; }
.warn-note { margin: 0; font-size: 12px; color: var(--warning); }
.swatches { display: flex; flex-wrap: wrap; gap: 8px; }
.swatch { width: 28px; height: 28px; border: 0; border-radius: var(--radius-full); cursor: pointer; opacity: 0.8; }
.swatch.is-taken { opacity: 0.4; }
.swatch.is-picked { opacity: 1; box-shadow: 0 0 0 2px var(--popover), 0 0 0 4px var(--primary); }
.preview { display: flex; flex-wrap: wrap; overflow-wrap: anywhere; align-items: center; gap: 9px; padding: 10px 12px; border-radius: var(--radius-md); background: var(--bg-inset); }
.preview__bar { width: 3px; height: 22px; }
.preview__code { font-size: 12px; font-weight: 600; }
.preview__hint { margin-left: auto; }
.foot {
  flex: 0 0 auto; padding: 14px 20px; border-top: 1px solid var(--border-subtle);
  background: var(--card); display: flex; align-items: center; gap: 10px;
}
.foot > .foot__note { flex: 1 1 0%; min-width: 0; line-height: 1.45; }

@media (max-width: 767px) {

  .pad { padding: 14px; }
  .row { flex-wrap: wrap; }

  .swatches { flex-wrap: wrap; }
  .swatch { width: 44px; height: 44px; }
  .foot {
    padding: 12px 14px calc(12px + env(safe-area-inset-bottom, 0px));
    flex-wrap: wrap; justify-content: flex-end;
  }
  .foot > .foot__note { flex-basis: 100%; }
}
</style>
