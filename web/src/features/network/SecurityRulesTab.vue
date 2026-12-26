<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, reactive, ref, watch } from 'vue'
import { snapshot, targetLabel } from '@/lib/confirmation'
import { locale, t } from '@/i18n'
import { useStore } from '@/store'
import { markWorkspaceDirty } from '@/composables/usePageCache'
import { acctColor } from '@/lib/format'
import AccountChip from '@/components/AccountChip.vue'
import {
  PROTO_NAME,
  buildEgress,
  buildIngress,
  cidrError,
  flattenSecurityRules,
  isWideOpenIngress,
  parsePorts,
  type RuleRow
} from '@/lib/securityRules'
import {
  ApiError,
  network,
  type EgressRuleDTO,
  type IngressRuleDTO,
  type RuleDirection,
  type RuleTemplateDTO,
  type SecurityListDTO
} from '@/api'
import SectionCard from '@/components/SectionCard.vue'
import SelectMenu, { type SelectGroup } from '@/components/SelectMenu.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import Checkbox from '@/components/cfsmx/Checkbox.vue'
import { isMobile } from '@/lib/columns'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import { listKey, type Located, type NetworkWorkspace } from './useNetworkWorkspace'

const props = defineProps<{ ws: NetworkWorkspace }>()
const { accountById, ask, toast, toastError } = useStore()

const savingRules = ref(false)

const selectedList = computed(() =>
  props.ws.securityLists.value.find(l => listKey(l) === props.ws.selectedListKey.value)
)

const listGroups = computed<SelectGroup[]>(() => {
  const byId = new Map<string, Located<SecurityListDTO>[]>()
  for (const l of props.ws.securityLists.value) {
    const list = byId.get(l.accountId)
    if (list) list.push(l)
    else byId.set(l.accountId, [l])
  }
  return [...byId.entries()].map(([id, rows]) => {
    const a = accountById(id)
    return {
      label: `${a.code} · ${a.alias}`,
      options: rows.map(l => ({
        value: listKey(l),
        label: `${l.region} · ${l.item.displayName}`,
        dot: acctColor(a.colorIndex)
      }))
    }
  })
})

const templateTargetNote = computed(() => {
  const l = selectedList.value
  if (!l) return isEn.value ? 'Select a security list above first.' : '请先在上方选择要编辑的安全列表。'
  return t.networkPage.appendTo(accountById(l.accountId).alias, l.region, l.item.displayName)
})

const ruleRows = computed<RuleRow[]>(() => flattenSecurityRules(selectedList.value?.item))

function freezeList() {
  const list = selectedList.value
  if (!list) return
  const { accountId, region, item } = list
  const accountCode = accountById(accountId).code
  return snapshot({
    accountId, accountCode, region, listId: item.id, displayName: item.displayName,
    key: listKey(list), target: targetLabel(accountCode, region, item.displayName || item.id),
    etag: item.etag || undefined, rulesVersion: item.rulesVersion,
    ingress: item.ingressSecurityRules ?? [], egress: item.egressSecurityRules ?? []
  })
}

type ListSnapshot = NonNullable<ReturnType<typeof freezeList>>

function isCurrent(frozen: ListSnapshot) {
  return props.ws.selectedListKey.value === frozen.key
}

async function saveRules(
  frozen: ListSnapshot,
  ingress: IngressRuleDTO[],
  egress: EgressRuleDTO[],
  successText: string,
  confirmed = false
): Promise<boolean> {
  savingRules.value = true
  try {
    const updated = await network.updateSecurityList(
      frozen.listId, frozen.accountId, frozen.region, ingress, egress, confirmed, frozen.etag, frozen.rulesVersion
    )
    const row = props.ws.securityLists.value.find(l => listKey(l) === frozen.key)
    if (row) row.item = { ...updated, allowAllRules: updated.allowAllRules ?? null }
    markWorkspaceDirty(frozen.accountId)
    toast({ tone: 'success', title: successText })
    return true
  } catch (err) {
    if (!confirmed && err instanceof ApiError && err.needsConfirm) {
      ask({
        level: 2,
        target: frozen.target,
        title: egress.length === 0 ? t.networkPage.noInternet : t.networkPage.allowAllTitle,
        body: err.message || t.networkPage.allowAllBody,
        okLabel: t.common.ok,
        onConfirm: () => { void saveRules(frozen, ingress, egress, successText, true) }
      })
      return false
    }
    toastError(t.networkPage.saveFailed, err)
    if (isCurrent(frozen)) await props.ws.loadNetwork()
    return false
  } finally {
    savingRules.value = false
  }
}

function addTemplate(tpl: RuleTemplateDTO) {
  const frozen = freezeList()
  if (!frozen) {
    toast({ tone: 'warning', title: t.networkPage.selectListFirst })
    return
  }

  const ingress = [...frozen.ingress]
  const egress = [...frozen.egress]
  const range = tpl.port > 0 ? { min: tpl.port, max: tpl.port } : undefined
  if (tpl.direction === 'egress') {
    egress.push(buildEgress(tpl.protocol, '0.0.0.0/0', tpl.description, range))
  } else {
    ingress.push(buildIngress(tpl.protocol, '0.0.0.0/0', tpl.description, range))
  }
  const success = t.networkPage.templateAdded(tpl.label)
  if (tpl.dangerous) {
    ask({
      level: 2,
      target: frozen.target,
      title: t.networkPage.allowAllTitle,
      body: t.networkPage.allowAllBody,
      okLabel: t.networkPage.addAnyway,
      onConfirm: () => { void saveRules(frozen, ingress, egress, success, true) }
    })
    return
  }
  void saveRules(frozen, ingress, egress, success)
}

function restoreEgress() {
  const frozen = freezeList()
  if (!frozen) return
  const egress = [...frozen.egress, buildEgress('all', '0.0.0.0/0', t.networkPage.defaultEgressDesc)]
  void saveRules(frozen, frozen.ingress, egress, t.networkPage.egressRestored)
}

const isEn = computed(() => locale.value === 'en')

const manual = reactive({
  direction: 'ingress' as RuleDirection,
  protocol: '6',
  cidr: '0.0.0.0/0',
  ports: '',
  allowAllPorts: false,
  description: ''
})

// 切换目标安全列表时清空自定义规则草稿，防止把上一个 VCN/账号的端口或备注误写入新列表
watch(() => props.ws.selectedListKey.value, (next, prev) => {
  if (!prev || next === prev) return
  manual.cidr = '0.0.0.0/0'
  manual.ports = ''
  manual.allowAllPorts = false
  manual.description = ''
})

const PORT_PRESETS = [
  { port: '443', label: '443 · HTTPS' },
  { port: '80', label: '80 · HTTP' },
  { port: '22', label: '22 · SSH' },
  { port: '8080', label: '8080' }
]

function pickPortPreset(port: string) {
  manual.allowAllPorts = false
  manual.ports = port
}

function onToggleAllPorts() {
  if (manual.allowAllPorts) manual.ports = ''
}

const DIRECTION_OPTIONS = computed(() => [
  { value: 'ingress', label: t.networkPage.dir.ingress },
  { value: 'egress', label: t.networkPage.dir.egress }
])

const PROTOCOL_RADIO_OPTIONS = computed(() => [
  { value: '6', label: 'TCP' },
  { value: '17', label: 'UDP' },
  { value: '1', label: 'ICMP' },
  { value: 'all', label: isEn.value ? 'All' : '全部' }
])

const manualHasPorts = computed(() => manual.protocol === '6' || manual.protocol === '17')

const manualError = computed(() => {
  const bad = cidrError(manual.cidr)
  if (bad) return bad
  if (!manualHasPorts.value) return ''
  if (manual.allowAllPorts) return ''
  if (!manual.ports.trim()) {
    return isEn.value
      ? 'Enter a destination port/range (e.g. 443, 80, 22), or check "All ports".'
      : '请填写目标端口或范围（如 443、80、22），或显式勾选「全部端口」。'
  }
  const ports = parsePorts(manual.ports)
  return typeof ports === 'string' ? ports : ''
})

const manualParsedRange = computed(() => {
  if (!manualHasPorts.value || manual.allowAllPorts) return null
  const parsed = parsePorts(manual.ports)
  return typeof parsed === 'string' ? null : parsed
})

const manualWideOpenRisk = computed(() => {
  if (manualHasPorts.value && !manual.allowAllPorts && manualParsedRange.value === null) {
    return false
  }
  return isWideOpenIngress(manual.direction, manual.protocol, manual.cidr.trim(), manualParsedRange.value)
})

const manualPreview = computed(() => {
  const dir = t.networkPage.dir[manual.direction]
  const proto = PROTO_NAME[manual.protocol] ?? manual.protocol
  const ports = manualHasPorts.value
    ? (manual.allowAllPorts ? t.networkPage.allPorts : (manual.ports.trim() || '?'))
    : t.networkPage.allPorts
  const side = manual.direction === 'egress' ? t.networkPage.target : t.networkPage.source
  return `${dir} · ${proto} · ${side} ${manual.cidr.trim() || '?'} · ${ports}`
})

function addManualRule() {
  const frozen = freezeList()
  if (!frozen) {
    toast({ tone: 'warning', title: t.networkPage.selectListFirst })
    return
  }
  if (manualError.value) {
    toast({ tone: 'warning', title: manualError.value })
    return
  }

  const cidr = manual.cidr.trim()
  const parsed = manualHasPorts.value && !manual.allowAllPorts ? parsePorts(manual.ports) : null
  const range = typeof parsed === 'string' ? null : parsed
  const desc = manual.description.trim()

  const ingress = [...frozen.ingress]
  const egress = [...frozen.egress]
  if (manual.direction === 'egress') {
    egress.push(buildEgress(manual.protocol, cidr, desc, range ?? undefined))
  } else {
    ingress.push(buildIngress(manual.protocol, cidr, desc, range ?? undefined))
  }
  const commit = async (confirmed: boolean) => {
    const ok = await saveRules(frozen, ingress, egress, t.networkPage.customAdded, confirmed)
    if (ok && isCurrent(frozen) && manual.description.trim() === desc) manual.description = ''
  }

  if (isWideOpenIngress(manual.direction, manual.protocol, cidr, range)) {
    ask({
      level: 2,
      target: frozen.target,
      title: t.networkPage.wideOpenTitle,
      body: t.networkPage.wideOpenBody(manualPreview.value, cidr),
      okLabel: t.networkPage.addAnyway,
      onConfirm: () => commit(true)
    })
    return
  }
  commit(false)
}

function removeRule(row: RuleRow) {
  const frozen = freezeList()
  if (!frozen) return

  const lastEgress = row.dir === 'egress' && frozen.egress.length <= 1
  const ruleLabel = `${t.networkPage.dir[row.dir]} ${row.proto} ${row.cidr} ${row.ports}`
  const body = lastEgress
    ? `${t.networkPage.deleteRuleBody(ruleLabel)}\n\n${t.networkPage.noEgressWarn}${t.networkPage.noInternet}${t.networkPage.noEgressTail}`
    : t.networkPage.deleteRuleBody(ruleLabel)

  const ingress = [...frozen.ingress]
  const egress = [...frozen.egress]
  if (row.dir === 'ingress') ingress.splice(row.index, 1)
  else egress.splice(row.index, 1)
  ask({
    level: 2,
    target: frozen.target,
    title: t.networkPage.deleteRuleTitle,
    body,
    okLabel: t.networkPage.deleteRule,
    onConfirm: () => { void saveRules(frozen, ingress, egress, t.networkPage.ruleDeleted, true) }
  })
}
</script>

<template>
  <div>
    <!-- 顶部锚定上下文条：先选定目标账号 / 区域 / 安全列表，再操作下方模板与自定义规则 -->
    <SectionCard
      class="target-anchor mb-4"
      data-security-target-anchor
      :title="t.networkPage.editTarget"
      :note="selectedList ? `${accountById(selectedList.accountId).code} · ${selectedList.region} · ${selectedList.item.displayName}` : t.networkPage.noEditable"
    >
      <div class="picker">
        <div class="field picker__select">
          <span class="lbl">{{ t.networkPage.editTargetLabel }}</span>
          <SelectMenu
            :model-value="ws.selectedListKey.value"
            :groups="listGroups"
            :min-width="320"
            :aria-label="t.networkPage.editTargetLabel"
            :placeholder="t.networkPage.noEditable"
            @update:model-value="ws.selectedListKey.value = $event"
          />
        </div>
        <div v-if="selectedList" class="target-anchor__meta">
          <AccountChip :account="accountById(selectedList.accountId)" />
          <span class="mono t-xs dim">{{ selectedList.region }}</span>
          <span class="t-xs font-medium text-foreground truncate">{{ selectedList.item.displayName }}</span>
        </div>
      </div>
    </SectionCard>

    <div v-if="selectedList?.item.noEgress" class="warn-bar">
      <span class="t-xs inline-flex items-start gap-1.5">
        <Icon icon="tabler:alert-triangle" width="14" height="14" class="shrink-0 mt-0.5" aria-hidden="true" />
        <span>
          {{ t.networkPage.noEgressWarn }}
          <strong>{{ t.networkPage.noInternet }}</strong>{{ t.networkPage.noEgressTail }}
        </span>
      </span>
      <button class="btn btn--sm btn--warning" :disabled="savingRules" @click="restoreEgress">
        {{ t.networkPage.restoreEgress }}
      </button>
    </div>

    <SectionCard :title="t.networkPage.templatesTitle" :note="templateTargetNote">
      <LockedControlGuard
        :locked="!selectedList"
        :reason="t.networkPage.noEditable"
      >
        <div v-if="!isMobile" class="table-scroll sec-desktop"><div class="table-scroll__inner" style="min-width: 680px">
          <div v-for="tpl in ws.templates.value" :key="tpl.key" class="row cols-tpl">
            <span class="acct-bar" :style="{ background: tpl.dangerous ? 'var(--destructive)' : 'var(--success)' }" />
            <span class="t-xs inline-flex items-center gap-1" :style="{ color: tpl.dangerous ? 'var(--destructive)' : 'var(--success)', fontWeight: 600 }">
              <Icon v-if="tpl.dangerous" icon="tabler:alert-triangle" width="13" height="13" />
              <span>{{ tpl.label }}</span>
            </span>
            <span class="t-xs dim">{{ tpl.description }}</span>
            <span class="mono t-xs dim">
              {{ t.networkPage.dir[tpl.direction === 'egress' ? 'egress' : 'ingress'] }}
              {{ PROTO_NAME[tpl.protocol] ?? tpl.protocol }} 0.0.0.0/0{{ tpl.port ? ' : ' + tpl.port : '' }}
            </span>
            <button class="btn btn--sm" :class="tpl.dangerous ? 'btn--danger' : ''"
                    :disabled="savingRules" @click="addTemplate(tpl)">{{ t.networkPage.add }}</button>
          </div>
        </div></div>
        <div v-else class="sec-cards">
          <article v-for="tpl in ws.templates.value" :key="tpl.key" class="sec-card">
            <span class="acct-bar" :style="{ background: tpl.dangerous ? 'var(--destructive)' : 'var(--success)' }" />
            <div class="sec-card__top">
              <span class="t-sm font-semibold inline-flex items-center gap-1" :style="{ color: tpl.dangerous ? 'var(--destructive)' : 'var(--success)' }">
                <Icon v-if="tpl.dangerous" icon="tabler:alert-triangle" width="13" height="13" />
                <span>{{ tpl.label }}</span>
              </span>
              <span class="mono t-xs dim">
                {{ t.networkPage.dir[tpl.direction === 'egress' ? 'egress' : 'ingress'] }}
                {{ PROTO_NAME[tpl.protocol] ?? tpl.protocol }} 0.0.0.0/0{{ tpl.port ? ' : ' + tpl.port : '' }}
              </span>
            </div>
            <p class="m-0 t-xs dim">{{ tpl.description }}</p>
            <div class="sec-card__foot">
              <button type="button" class="btn btn--sm" :class="tpl.dangerous ? 'btn--danger' : ''"
                      :disabled="savingRules" @click="addTemplate(tpl)">{{ t.networkPage.add }}</button>
            </div>
          </article>
        </div>
      </LockedControlGuard>
    </SectionCard>

    <SectionCard :title="t.networkPage.customTitle" class="mt" :note="templateTargetNote">
      <LockedControlGuard
        :locked="!selectedList"
        :reason="t.networkPage.noEditable"
      >
        <div>
          <div class="manual">
            <div class="field">
              <span class="lbl">{{ t.networkPage.direction }}</span>
              <SegmentedControl
                :model-value="manual.direction"
                :options="DIRECTION_OPTIONS"
                :aria-label="t.networkPage.ruleDirection"
                @update:model-value="manual.direction = $event as RuleDirection"
              />
            </div>
            <div class="field">
              <span class="lbl">{{ t.networkPage.protocol }}</span>
              <SegmentedControl
                :model-value="manual.protocol"
                :options="PROTOCOL_RADIO_OPTIONS"
                :aria-label="t.networkPage.ruleProtocol"
                @update:model-value="manual.protocol = String($event)"
              />
            </div>
            <div class="field">
              <label for="rule-cidr">{{ manual.direction === 'egress' ? t.networkPage.targetCidr : t.networkPage.sourceCidr }}</label>
              <input id="rule-cidr" v-model="manual.cidr" class="input mono" placeholder="0.0.0.0/0" />
              <p class="field-help">{{ t.networkPage.cidrFormat }}</p>
            </div>
            <div v-if="manualHasPorts" class="field manual-ports">
              <label for="rule-ports">{{ t.networkPage.ports }}</label>
              <input id="rule-ports" v-model="manual.ports" class="input mono"
                     :disabled="manual.allowAllPorts"
                     :placeholder="manual.allowAllPorts ? t.networkPage.allPorts : (isEn ? 'e.g. 443 or 8000-8080' : '必填，如 443 或 8000-8080')" />
              <p class="field-help">{{ t.networkPage.portFormat }}</p>
              <div class="port-presets">
                <button
                  v-for="preset in PORT_PRESETS"
                  :key="preset.port"
                  type="button"
                  class="pill port-preset"
                  :class="{ 'is-active': !manual.allowAllPorts && manual.ports.trim() === preset.port }"
                  @click="pickPortPreset(preset.port)"
                >
                  {{ preset.label }}
                </button>
                <Checkbox
                  v-model="manual.allowAllPorts"
                  class="all-ports-toggle"
                  @change="onToggleAllPorts"
                >
                  <span>{{ isEn ? 'All ports (1–65535)' : '全部端口（1–65535）' }}</span>
                </Checkbox>
              </div>
            </div>
            <div class="field manual-desc">
              <label for="rule-desc">{{ t.networkPage.description }}</label>
              <input id="rule-desc" v-model="manual.description" class="input" :placeholder="t.networkPage.descPlaceholder" />
            </div>
          </div>

          <div
            v-if="manualWideOpenRisk"
            role="alert"
            data-wide-open-banner
            class="wide-open-banner"
          >
            <strong>{{ isEn ? 'High Risk · Wide-Open Public Ingress:' : '高危风险 · 公网全端口暴露：' }}</strong>
            <span>
              {{ isEn
                ? `Allowing ${manual.cidr.trim()} to access all ports exposes every service on this subnet directly to the public internet.`
                : `来源 ${manual.cidr.trim()} 叠加全部端口会将该子网下所有实例端口完全暴露至公网，请尽量仅放行明确端口（如 443 / 80 / 22）。` }}
            </span>
          </div>

          <div class="manual-foot">
            <span class="t-xs" :style="{ color: manualError ? 'var(--destructive)' : 'var(--muted-foreground)' }">
              {{ manualError || manualPreview }}
            </span>
            <button class="btn btn--sm btn--primary"
                    :disabled="savingRules || !!manualError" @click="addManualRule">
              {{ t.networkPage.addRule }}
            </button>
          </div>
        </div>
      </LockedControlGuard>
    </SectionCard>

    <SectionCard :title="t.networkPage.listTitle" class="mt"
                 :note="selectedList ? `${accountById(selectedList.accountId).code} · ${selectedList.region} · ${selectedList.item.displayName}` : ''">
      <SkeletonRows v-if="ws.loading.value && !ws.hasNet.value" :rows="4" />
      <EmptyState v-else-if="!selectedList" :title="t.networkPage.noLists" />
      <template v-else>
        <div v-if="!isMobile" class="table-scroll sec-desktop"><div class="table-scroll__inner" style="min-width: 690px">
          <div class="head cols-rule">
            <span>{{ t.networkPage.colDir }}</span>
            <span>{{ t.networkPage.colProto }}</span>
            <span>{{ t.networkPage.colCidr }}</span>
            <span>{{ t.networkPage.colPorts }}</span>
            <span>{{ t.networkPage.colDesc }}</span>
            <span />
          </div>
          <div v-for="r in ruleRows" :key="r.dir + r.index" class="row cols-rule">
            <span class="acct-bar" :style="{ background: r.danger ? 'var(--destructive)' : 'var(--success)' }" />
            <span class="t-xs" :style="{ color: r.danger ? 'var(--destructive)' : 'var(--foreground)' }">{{ t.networkPage.dir[r.dir] }}</span>
            <span class="mono t-xs">{{ r.proto }}</span>
            <span class="mono t-xs">{{ r.cidr }}</span>
            <span class="mono t-xs">{{ r.ports }}</span>
            <span class="t-xs inline-flex items-center gap-1" :style="{ color: r.danger ? 'var(--destructive)' : 'var(--muted-foreground)' }">
              <Icon v-if="r.danger" icon="tabler:alert-triangle" width="13" height="13" class="shrink-0" aria-hidden="true" />
              <span class="truncate">{{ r.danger ? t.networkPage.openWarn : r.desc }}</span>
            </span>
            <button class="btn btn--sm btn--danger" :disabled="savingRules" @click="removeRule(r)">{{ t.common.delete }}</button>
          </div>
        </div></div>
        <div v-else class="sec-cards">
          <article v-for="r in ruleRows" :key="r.dir + r.index" class="sec-card">
            <span class="acct-bar" :style="{ background: r.danger ? 'var(--destructive)' : 'var(--success)' }" />
            <div class="sec-card__top">
              <span class="t-sm font-semibold" :style="{ color: r.danger ? 'var(--destructive)' : 'var(--foreground)' }">
                {{ t.networkPage.dir[r.dir] }} · <span class="mono">{{ r.proto }}</span>
              </span>
              <span class="mono t-xs sec-card__pill">{{ r.ports }}</span>
            </div>
            <div class="mono t-xs dim">{{ r.cidr }}</div>
            <div class="sec-card__foot">
              <span class="t-xs min-w-0 flex-1 inline-flex items-start gap-1" :style="{ color: r.danger ? 'var(--destructive)' : 'var(--muted-foreground)' }">
                <Icon v-if="r.danger" icon="tabler:alert-triangle" width="13" height="13" class="shrink-0 mt-0.5" aria-hidden="true" />
                <span>{{ r.danger ? t.networkPage.openWarn : (r.desc || '—') }}</span>
              </span>
              <button type="button" class="btn btn--sm btn--danger" :disabled="savingRules" @click="removeRule(r)">{{ t.common.delete }}</button>
            </div>
          </article>
        </div>
      </template>
    </SectionCard>
  </div>
</template>

<style scoped src="./network.css"></style>
<style scoped>
.target-anchor .picker {
  border-bottom: 0;
  flex-wrap: wrap;
}
.target-anchor__meta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin-left: auto;
}
.picker { display: flex; align-items: flex-end; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--border-subtle); }
.picker__select { flex: 0 1 420px; min-width: 0; }
.picker .lbl { font-size: 12px; color: var(--muted-foreground); }
.picker .input { max-width: 420px; height: 36px; }
.port-presets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.port-preset {
  height: 24px;
  padding: 0 8px;
  font-size: 12px;
}
@media (max-width: 767px), (pointer: coarse) {
  .port-preset {
    height: auto;
    min-height: 44px;
    min-width: 44px;
    padding: 0 12px;
  }
}
.all-ports-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted-foreground);
  cursor: pointer;
}
.wide-open-banner {
  margin: 0 20px 12px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--destructive);
  background: var(--danger-soft);
  color: var(--destructive);
  font-size: 12px;
  line-height: 18px;
}
.manual {
  display: grid; gap: 14px; padding: 16px 20px; align-items: start;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}
.manual-ports { grid-column: 1 / -1; }
.manual-desc { grid-column: 1 / -1; }
.manual .lbl { font-size: 12px; font-weight: 500; color: var(--muted-foreground); line-height: 18px; }
.manual :deep(.sm__trigger) { width: 100%; }
.manual .input { height: 36px; }
@media (max-width: 1023px) {
  .manual { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.manual-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 0 20px 16px;
}
.warn-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
  margin-bottom: 16px; padding: 12px 16px;
  border: 1px solid var(--warning); border-radius: var(--radius-md);
  background: var(--warning-soft); color: var(--warning); line-height: 18px;
}
.warn-bar .btn { flex-shrink: 0; }

.sec-cards { display: flex; flex-direction: column; }
.sec-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px 12px 17px;
  border-bottom: 1px solid var(--border-subtle);
  min-width: 0;
}
.sec-card:last-child { border-bottom: 0; }
.sec-card__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sec-card__pill {
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--bg-inset);
  color: var(--foreground);
}
.sec-card__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding-top: 4px;
}

@media (max-width: 767px) {
  .picker { flex-direction: column; align-items: stretch; padding: 12px 14px; }
  .picker :deep(.sm__trigger) { width: 100%; }
  .warn-bar { flex-direction: column; align-items: stretch; gap: 10px; }
  .manual { padding: 14px; grid-template-columns: 1fr; }
  .manual-foot { flex-direction: column; align-items: stretch; padding: 0 14px 14px; }
}
</style>
