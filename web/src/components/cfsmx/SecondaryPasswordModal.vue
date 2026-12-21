<script setup lang="ts">
/**
 * Tier 2 管理员密码二次校验弹窗：
 * 对接 POST /api/auth/verify-password（自动附带 X-OCI-Tools: 1），
 * 校验失败（403 invalid_admin_password）在弹窗内原地提示且不踢出当前会话。
 */
import { Icon } from '@iconify/vue'
import { computed, nextTick, ref, watch } from 'vue'
import { locale, t } from '@/i18n'
import { errorText } from '@/api'
import { secondaryAuthState, submitSecondaryPassword } from '@/store/secondaryAuth'
import { useOverlayStack } from '@/composables/useOverlayStack'

const req = computed(() => secondaryAuthState.request)
const password = ref('')
const busy = ref(false)
const errMsg = ref('')
const dlgRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)

function cancel() {
  if (busy.value) return
  req.value?.resolve({ verified: false })
}

async function onSubmit() {
  if (!req.value || busy.value) return
  if (!password.value) {
    errMsg.value = locale.value === 'en' ? 'Please enter your current password.' : '请输入当前管理员登录密码。'
    return
  }
  busy.value = true
  errMsg.value = ''
  try {
    const res = await submitSecondaryPassword(password.value)
    if (res.ok) {
      const pw = password.value
      password.value = ''
      req.value.resolve({ verified: true, password: pw })
    } else {
      errMsg.value = locale.value === 'en' ? 'Password verification failed.' : '管理员密码校验未通过。'
    }
  } catch (err) {
    errMsg.value = errorText(err)
  } finally {
    busy.value = false
  }
}

watch(req, async (next) => {
  password.value = ''
  errMsg.value = ''
  if (next) {
    await nextTick()
    inputRef.value?.focus()
  }
}, { immediate: true })

useOverlayStack({
  active: () => !!req.value,
  getContainer: () => dlgRef.value,
  onEscape: cancel,
  trapFocus: true,
  lockBackground: true
})
</script>

<template>
  <Teleport to="body">
    <Transition name="scrim">
      <div
        v-if="req"
        class="fixed inset-0 z-[74] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[3px]"
        style="-webkit-backdrop-filter: blur(3px)"
        role="dialog"
        aria-modal="true"
        :aria-label="req.title"
        @click.self="cancel"
      >
        <form
          ref="dlgRef"
          class="modal-pop w-full max-w-[26rem] rounded-2xl border border-border bg-card p-6 text-foreground shadow-2xl"
          @submit.prevent="onSubmit"
        >
          <div class="flex items-start gap-3">
            <span class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent text-accent-foreground">
              <Icon icon="tabler:shield-lock" width="20" height="20" />
            </span>
            <div class="min-w-0 flex-1">
              <h2 class="m-0 text-base leading-6 font-semibold text-foreground">{{ req.title }}</h2>
              <p class="mt-1 mb-0 text-xs leading-5 text-muted-foreground">{{ req.description }}</p>
            </div>
          </div>

          <div class="field mt-4">
            <label for="tier2-admin-password">
              {{ locale === 'en' ? 'Current admin password' : '当前管理员登录密码' }}
            </label>
            <input
              id="tier2-admin-password"
              ref="inputRef"
              v-model="password"
              type="password"
              class="input w-full"
              autocomplete="current-password"
              :disabled="busy"
              :placeholder="locale === 'en' ? 'Enter password to verify…' : '输入当前登录密码以完成 Tier 2 验密…'"
            >
          </div>

          <p
            v-if="errMsg"
            role="alert"
            class="mt-2.5 mb-0 flex items-center gap-1.5 text-xs font-medium text-rose-700 dark:text-rose-300"
          >
            <Icon icon="tabler:alert-circle" width="14" height="14" class="shrink-0" />
            <span>{{ errMsg }}</span>
          </p>

          <footer class="mt-5 flex flex-wrap justify-end gap-2">
            <button type="button" class="btn" :disabled="busy" @click="cancel">
              {{ t.common.cancel }}
            </button>
            <button type="submit" class="btn btn--primary" :disabled="busy || !password">
              <span v-if="busy" class="btn-spin" aria-hidden="true" />
              {{ locale === 'en' ? 'Verify & Continue' : '验证并继续' }}
            </button>
          </footer>
        </form>
      </div>
    </Transition>
  </Teleport>
</template>
