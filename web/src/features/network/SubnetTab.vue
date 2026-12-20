<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '@/i18n'
import { useStore } from '@/store'
import { network, type SubnetDTO } from '@/api'
import { acctColor } from '@/lib/format'
import { groupByAccount } from '@/lib/grouping'
import SectionCard from '@/components/SectionCard.vue'
import AccountChip from '@/components/AccountChip.vue'
import AccountGroupRow from '@/components/AccountGroupRow.vue'
import EmptyState from '@/components/EmptyState.vue'
import SkeletonRows from '@/components/SkeletonRows.vue'
import type { Located, NetworkWorkspace } from './useNetworkWorkspace'

const props = defineProps<{ ws: NetworkWorkspace }>()
const { state, accountById, ask, toast, toastError } = useStore()

const deletingId = ref('')

const subnetGroups = computed(() =>
  groupByAccount(props.ws.subnets.value, state.groupByAccount, accountById)
)

function askDeleteSubnet(row: Located<SubnetDTO>) {
  const name = row.item.displayName || row.item.id
  ask({
    level: 3,
    title: t.networkPage.deleteSubnetTitle(name),
    body: t.networkPage.deleteSubnetBody,
    target: `${accountById(row.accountId).code} · ${row.region} · ${name}`,
    noun: name,
    nounLabel: t.networkPage.subnetTitle,
    losses: [t.networkPage.deleteSubnetLoss(name, row.item.cidrBlock)],
    okLabel: t.common.delete,
    onConfirm: async () => {
      deletingId.value = row.item.id
      try {
        await network.deleteSubnet(row.accountId, row.item.id, row.region)
        toast({ tone: 'success', title: t.networkPage.deleteSubnetDone(name) })
        await props.ws.loadNetwork()
      } catch (err) {
        toastError(t.networkPage.deleteSubnetFailed, err)
      } finally {
        deletingId.value = ''
      }
    }
  })
}
</script>

<template>
  <SectionCard :title="t.networkPage.subnetTitle">
    <SkeletonRows v-if="ws.loading.value && !ws.hasNet.value" :rows="3" />
    <EmptyState v-else-if="ws.subnets.value.length === 0" :title="t.networkPage.noSubnets" />
    <template v-else>
      <div class="table-scroll"><div class="table-scroll__inner" style="min-width: 880px">
        <div class="head cols-subnet">
          <span>{{ t.networkPage.colName }}</span>
          <span>{{ t.networkPage.colAccount }}</span>
          <span>{{ t.networkPage.colRegion }}</span>
          <span>CIDR</span>
          <span>{{ t.networkPage.colType }}</span>
          <span>IPv6</span>
          <span />
        </div>
        <template v-for="g in subnetGroups" :key="g.key">
          <AccountGroupRow v-if="g.account" :account="g.account" :count="g.rows.length" unit="subnet" />
          <div v-for="s in g.rows" :key="s.accountId + s.item.id" class="row cols-subnet">
            <span class="acct-bar" :style="{ background: acctColor(accountById(s.accountId).colorIndex) }" />
            <span class="mono t-xs">{{ s.item.displayName }}</span>
            <AccountChip :account="accountById(s.accountId)" />
            <span class="mono t-xs dim">{{ s.region }}</span>
            <span class="mono t-xs">{{ s.item.cidrBlock }}</span>
            <span class="t-xs" :class="{ dim: s.item.prohibitPublicIpOnVnic }">
              {{ s.item.prohibitPublicIpOnVnic ? t.networkPage.private : t.networkPage.public }}
            </span>
            <span class="mono t-xs dim">{{ s.item.ipv6CidrBlock || '—' }}</span>
            <button
              type="button"
              class="btn btn--xs btn--danger"
              :disabled="deletingId === s.item.id"
              @click="askDeleteSubnet(s)"
            >
              {{ t.common.delete }}
            </button>
          </div>
        </template>
      </div></div>
    </template>
  </SectionCard>
</template>

<style scoped src="./network.css"></style>
