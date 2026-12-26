<script setup lang="ts">
/**
 * §4.1 登录：两步式，TOTP 六格自动跳格 + 粘贴分配 + 填满自动提交。
 *
 * 同一张卡片承载四个阶段：首次设置 → 登录 → 两步验证 → 保护管理员账户。
 * 做成一个视图而不是四个路由，是因为它们共用同一套外壳与动画，
 * 拆开只会让"设置完自动进入绑定"这类衔接变得别扭。
 */
import { Icon } from '@iconify/vue'
import { t, locale, setLocale } from '@/i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useStore } from '@/store'
import { useTheme } from '@/composables/useTheme'
import { auth, passkeys, ApiError, errorText } from '@/api'
import { copy, selectElementText } from '@/lib/format'
import { formatReleaseVersion } from '@/lib/buildInfo'
import { defaultEnrollMethod, passkeyLoginState, isPasskeySupported, mapPasskeyError, unwrapWebAuthnOptions } from '@/lib/wave4'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import BrandMark from '@/components/BrandMark.vue'
import QrCode from '@/components/QrCode.vue'

type Mode = 'setup' | 'login' | 'totp' | 'enroll'

const router = useRouter()
const { state, afterLogin, toast } = useStore()
const { themeMode, cycleThemeMode } = useTheme()

const themeIcon = computed(() =>
  themeMode.value === 'dark' ? 'tabler:moon-stars' : themeMode.value === 'light' ? 'tabler:sun' : 'tabler:device-desktop'
)
const themeLabel = computed(() => {
  const isEn = locale.value === 'en'
  if (themeMode.value === 'dark') return isEn ? 'Theme: Dark' : '外观：深色'
  if (themeMode.value === 'light') return isEn ? 'Theme: Light' : '外观：浅色'
  return isEn ? 'Theme: System' : '外观：跟随系统'
})

const mode = ref<Mode>('login')
const username = ref('admin')
const password = ref('')
const passwordConfirm = ref('')
const setupToken = ref('')
const totpCode = ref('')
const totpInput = ref<HTMLInputElement | null>(null)
const totpFocused = ref(false)
const error = ref('')
const passkeyHint = ref('')
const busy = ref(false)
const passkeyBusy = ref(false)
const shakeKey = ref(0)
const passkeySupport = computed(() => isPasskeySupported(undefined, locale.value))
const status = ref<Awaited<ReturnType<typeof passkeys.status>> | null>(null)
const loginState = computed(() => passkeyLoginState(status.value, passkeySupport.value.supported))
const setupPassword = ref('')
const method = ref(defaultEnrollMethod(passkeySupport.value.supported))
const deviceName = ref('')
const registeredName = ref('')
const qrError = ref('')
let disposed = false

onBeforeUnmount(() => {
  disposed = true
  setupPassword.value = ''
  password.value = passwordConfirm.value = ''
})

watch(method, () => {
  error.value = passkeyHint.value = ''
  totpFocused.value = false
})

/** 当前输入焦点所在的视觉格下标（0..5） */
const activeSlot = computed(() => Math.min(totpCode.value.length, 5))

/** 绑定验证器时后端下发的密钥与 otpauth URI */
const totpSecret = ref('')
const totpUri = ref('')
const totpSecretEl = ref<HTMLElement | null>(null)

async function copyTotpSecret() {
  const ok = await copy(totpSecret.value)
  if (ok) {
    toast({ tone: 'success', title: t.common.copied })
  } else {
    selectElementText(totpSecretEl.value)
    toast({
      tone: 'warning',
      title: locale.value === 'en' ? 'Copy failed — secret selected for manual copy' : '复制失败，已自动选中密钥请手动复制'
    })
  }
}

/** 密钥按 4 位分组渲染为不可断行的独立块，避免 4 字符组中段折行 */
const secretChunks = computed(() =>
  totpSecret.value.replace(/\s+/g, '').match(/.{1,4}/g) ?? []
)

onMounted(async () => {
  if (state.authed === null) await useStore().loadStatus()
  mode.value = state.setupRequired ? 'setup' : state.totpRequired ? 'totp' : 'login'
  await nextTick()
  if (mode.value === 'totp') totpInput.value?.focus()
  if (mode.value === 'login') {
    status.value = await passkeys.status().catch(() => null)
  }
})

function fail(message: string) {
  error.value = message
  shakeKey.value++
}

function resetCode() {
  totpCode.value = ''
  if (totpInput.value) totpInput.value.value = ''
  nextTick(() => totpInput.value?.focus())
}

/* ---------- 首次设置 ---------- */

async function doSetup() {
  if (busy.value) return
  error.value = ''
  if (state.setupTokenRequired && !setupToken.value.trim()) { fail(t.loginPage.setupTokenRequired); return }
  if (!username.value.trim()) { fail(t.loginPage.usernameRequired); return }
  if (password.value.length < 10) { fail(t.loginPage.passwordTooShort); return }
  if (password.value !== passwordConfirm.value) { fail(t.loginPage.passwordMismatch); return }

  busy.value = true
  try {
    await auth.setup(username.value.trim(), password.value, setupToken.value.trim() || undefined)
    setupToken.value = ''
    if (disposed) return
    await auth.login(username.value.trim(), password.value)
    if (disposed) return
    setupPassword.value = password.value
    password.value = passwordConfirm.value = ''
    mode.value = 'enroll'
    void prepareTotp()
  } catch (err) {
    fail(errorText(err))
  } finally {
    busy.value = false
  }
}

async function prepareTotp() {
  qrError.value = ''
  try {
    const setup = await auth.totpSetup()
    totpSecret.value = setup.secret
    totpUri.value = setup.uri
    await nextTick()
    if (method.value === 'totp') totpInput.value?.focus()
  } catch (err) {
    qrError.value = errorText(err)
  }
}

async function registerPasskey() {
  if (busy.value || passkeyBusy.value || !passkeySupport.value.supported || !setupPassword.value) return
  error.value = passkeyHint.value = ''
  passkeyBusy.value = true
  let stage: 'options' | 'ceremony' | 'verify' = 'options'
  try {
    const { challengeId, options } = await passkeys.registerOptions(setupPassword.value)
    const { startRegistration } = await import('@simplewebauthn/browser')
    if (disposed) return
    stage = 'ceremony'
    const credential = await startRegistration({
      optionsJSON: unwrapWebAuthnOptions(options) as unknown as Parameters<typeof startRegistration>[0]['optionsJSON']
    })
    if (disposed) return
    stage = 'verify'
    const { item } = await passkeys.registerVerify({
      challengeId, credential, name: deviceName.value.trim() || t.loginPage.deviceHint,
      admin_password: setupPassword.value
    })
    setupPassword.value = ''
    registeredName.value = item.name
  } catch (err) {
    const mapped = mapPasskeyError(err, stage, locale.value)
    if (mapped.cancelled) passkeyHint.value = mapped.message
    else fail(mapped.message)
  } finally {
    passkeyBusy.value = false
  }
}

/* ---------- 登录 ---------- */

async function doLogin() {
  error.value = ''
  passkeyHint.value = ''
  if (!username.value || !password.value) { fail(t.loginPage.credentialsRequired); return }

  busy.value = true
  try {
    const result = await auth.login(username.value.trim(), password.value)
    password.value = ''
    if (result.totpRequired) {
      totpCode.value = ''
      mode.value = 'totp'
      await nextTick()
      totpInput.value?.focus()
      return
    }
    await enter()
  } catch (err) {
    // 后端对"用户名不存在"和"口令错误"返回完全一致的响应（防枚举），
    // 因此这里也只能原样透传，不做任何区分。
    fail(errorText(err))
  } finally {
    busy.value = false
  }
}

/* ---------- WebAuthn Passkey 快捷登录 ---------- */

async function doPasskeyLogin() {
  if (busy.value || passkeyBusy.value) return
  error.value = ''
  passkeyHint.value = ''

  if (!passkeySupport.value.supported) {
    passkeyHint.value = passkeySupport.value.reason
    return
  }

  passkeyBusy.value = true
  let stage: 'options' | 'ceremony' | 'verify' = 'options'
  try {
    const challenge = await passkeys.loginOptions()
    if (!challenge?.challengeId || !challenge?.options) {
      throw new Error('Missing passkey challenge')
    }
    const optionsJSON = unwrapWebAuthnOptions(challenge.options)
    stage = 'ceremony'
    const { startAuthentication } = await import('@simplewebauthn/browser')
    const credential = await startAuthentication({
      optionsJSON: optionsJSON as unknown as Parameters<typeof startAuthentication>[0]['optionsJSON']
    })
    stage = 'verify'
    await passkeys.loginVerify(challenge.challengeId, credential)
    await enter()
  } catch (err) {
    const mapped = mapPasskeyError(err, stage, locale.value, 'login')
    if (mapped.cancelled) {
      passkeyHint.value = mapped.message
    } else {
      fail(mapped.message)
    }
  } finally {
    passkeyBusy.value = false
  }
}

/* ---------- 两步验证 ---------- */

async function submitCode() {
  const code = totpCode.value.replace(/\D/g, '').slice(0, 6)
  if (code.length !== 6 || busy.value) return

  busy.value = true
  error.value = ''
  try {
    if (mode.value === 'enroll') {
      await auth.totpEnable(code)
      toast({ tone: 'success', title: t.loginPage.totpEnabled })
    } else {
      await auth.verifyTotp(code)
    }
    await enter()
  } catch (err) {
    const hint = err instanceof ApiError && err.code === 'code_reused'
      ? t.loginPage.codeReused
      : errorText(err)
    fail(hint)
    resetCode()
  } finally {
    busy.value = false
  }
}

async function enter() {
  setupPassword.value = ''
  await afterLogin()
  router.push('/')
}

/** 跳过绑定。允许但要说清后果——面板持有全部租户的控制权。 */
async function skipEnroll() {
  setupPassword.value = ''
  toast({
    tone: 'warning',
    title: t.loginPage.skippedTitle,
    body: t.loginPage.skippedBody
  }, 9000)
  await enter()
}

/* ---------- 六格验证码输入（单真实 input 覆盖六格视觉，兼容 1Password 等自动填充） ---------- */

function setTotpCode(raw: string) {
  const cleaned = raw.replace(/\D/g, '').slice(0, 6)
  totpCode.value = cleaned
  if (totpInput.value && totpInput.value.value !== cleaned) {
    totpInput.value.value = cleaned
  }
  error.value = ''
  if (cleaned.length === 6) void submitCode()
}

function onTotpInput(e: Event) {
  const el = e.target as HTMLInputElement
  setTotpCode(el.value)
}

function onTotpPaste(e: ClipboardEvent) {
  setTotpCode(e.clipboardData?.getData('text') ?? '')
}
</script>

<template>
  <div class="login">
    <div class="login__bg" aria-hidden="true">
      <div class="login__glow login__glow--a" />
      <div class="login__glow login__glow--b" />
    </div>

    <div :key="shakeKey" class="login__card glass" :class="{ 'is-shaking': error }">
      <div class="login__brand">
        <span class="login__mark">
          <BrandMark :size="16" />
        </span>
        <span class="flex-1">CFOCI</span>
        <button
          type="button"
          class="inline-flex size-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
          :title="themeLabel"
          :aria-label="themeLabel"
          @click="cycleThemeMode()"
        >
          <Icon :icon="themeIcon" width="16" height="16" />
        </button>
      </div>

      <!-- 首次设置 -->
      <form v-if="mode === 'setup'" class="login__form" :inert="busy" @submit.prevent="doSetup">
        <h1 class="login__step-title">{{ t.loginPage.setupTitle }}</h1>
        <p class="login__step-sub">{{ t.loginPage.setupSub }}</p>
        <div v-if="state.setupTokenRequired" class="field">
          <label for="setup-token">{{ t.loginPage.setupToken }}</label>
          <input id="setup-token" v-model="setupToken" type="password" class="input mono"
                 :placeholder="t.loginPage.setupTokenPlaceholder" autocomplete="off" spellcheck="false" required />
          <span class="login__hint">{{ t.loginPage.setupTokenHint }}</span>
        </div>
        <div class="field">
          <label for="u">{{ t.loginPage.username }}</label>
          <input id="u" v-model="username" class="input mono" autocomplete="username" />
        </div>
        <div class="field">
          <label for="p">{{ t.loginPage.password }}</label>
          <input id="p" v-model="password" type="password" class="input" autocomplete="new-password" />
        </div>
        <div class="field">
          <label for="p2">{{ t.loginPage.passwordConfirm }}</label>
          <input id="p2" v-model="passwordConfirm" type="password" class="input" autocomplete="new-password" />
        </div>
        <p v-if="error" class="login__error" role="alert">{{ error }}</p>
        <button class="btn btn--primary login__submit" type="submit" :disabled="busy">
          {{ busy ? t.loginPage.creating : t.loginPage.createAccount }}
        </button>
      </form>

      <!-- 登录 -->
      <form v-else-if="mode === 'login'" class="login__form" @submit.prevent="doLogin">
        <h1 class="login__step-title">{{ locale === 'en' ? 'Sign in to CFOCI' : '登录 CFOCI 控制台' }}</h1>
        <div class="field">
          <label for="u2">{{ t.loginPage.username }}</label>
          <input id="u2" v-model="username" class="input mono" autocomplete="username" />
        </div>
        <div class="field">
          <label for="p3">{{ t.loginPage.password }}</label>
          <input id="p3" v-model="password" type="password" class="input" autocomplete="current-password" />
        </div>
        <p v-if="error" class="login__error" role="alert">{{ error }}</p>
        <p v-else-if="passkeyHint" class="login__passkey-hint" role="status">{{ passkeyHint }}</p>
        <button class="btn btn--primary login__submit" type="submit" :disabled="busy || passkeyBusy">
          {{ busy ? t.loginPage.signingIn : t.loginPage.signIn }}
        </button>

        <template v-if="loginState === 'ready'">
          <div class="login__divider" aria-hidden="true">
            <span>{{ t.loginPage.or }}</span>
          </div>
          <button
            type="button"
            class="btn login__passkey"
            :disabled="busy || passkeyBusy"
            @click="doPasskeyLogin"
          >
            <span v-if="passkeyBusy" class="btn-spin" aria-hidden="true" />
            <Icon v-else icon="tabler:fingerprint" width="16" height="16" />
            <span>
              {{ passkeyBusy
                ? t.loginPage.waiting
                : t.loginPage.quickLogin }}
            </span>
          </button>
        </template>
        <p v-else-if="loginState === 'unbound' || loginState === 'restricted'" class="login__note" role="status">
          {{ t.loginPage[loginState] }}
        </p>
      </form>

      <div v-else-if="mode === 'enroll'" class="login__form">
        <h1 class="login__step-title">{{ t.loginPage.enrollTitle }}</h1>
        <p v-if="passkeySupport.supported && !registeredName" class="login__step-sub">{{ t.loginPage.enrollSub }}</p>
        <SegmentedControl v-model="method" block class="login__methods" :disabled="busy || passkeyBusy"
          :aria-label="t.loginPage.enrollTitle" :options="[
            { value: 'passkey', label: t.loginPage.passkeyTab },
            { value: 'totp', label: t.loginPage.totpTab }
          ]" />
        <p v-if="registeredName" role="status" class="login__success">
          {{ t.loginPage.registered }} · <bdi>{{ registeredName }}</bdi>
        </p>
        <template v-if="method === 'passkey'">
          <form v-if="!registeredName" class="login__form" @submit.prevent="registerPasskey">
            <p class="login__note">
              <span v-if="passkeySupport.supported" class="login__badge">{{ t.loginPage.recommended }}</span>
              {{ t.loginPage.passkeySub }}
            </p>
            <div v-if="passkeySupport.supported" class="field">
              <label for="device-name">{{ t.loginPage.deviceName }}</label>
              <input id="device-name" v-model="deviceName" class="input" maxlength="80" autocomplete="off"
                     :readonly="passkeyBusy" :placeholder="t.loginPage.deviceHint" />
            </div>
            <LockedControlGuard :locked="!passkeySupport.supported" :reason="passkeySupport.reason">
              <button type="submit" class="btn btn--primary w-full" :disabled="passkeyBusy">
                {{ passkeyBusy ? t.loginPage.waiting : t.loginPage.register }}
              </button>
            </LockedControlGuard>
          </form>
        </template>
        <template v-else>
          <p class="login__note">{{ t.loginPage.totpGuide }}</p>
          <template v-if="qrError">
            <p role="alert" class="login__error">{{ qrError }}</p>
            <button class="btn" type="button" @click="prepareTotp">{{ t.loginPage.retry }}</button>
          </template>
          <span v-else-if="!totpUri" class="btn-spin self-center" aria-busy="true" />
          <form v-else class="login__form" @submit.prevent="submitCode">
            <QrCode class="login__qr" :value="totpUri" :label="t.loginPage.enrollQr" />

            <div class="login__secret">
              <code ref="totpSecretEl" class="login__secret-value mono">
                <span v-for="(chunk, idx) in secretChunks" :key="idx" class="whitespace-nowrap">{{ chunk }}</span>
              </code>
              <button class="btn login__copy" type="button" @click="copyTotpSecret">{{ t.common.copy }}</button>
            </div>
            <a class="login__uri mono" :href="totpUri">{{ t.loginPage.openInApp }}</a>

            <label class="sr-only" for="totp-code">{{ t.loginPage.totpTitle }}</label>
            <div class="login__totp">
              <div class="login__boxes" aria-hidden="true">
                <span v-for="i in 6" :key="i" class="login__box mono"
                      :class="{ 'is-active': totpFocused && activeSlot === i - 1, 'is-error': error }">
                  {{ totpCode[i - 1] ?? '' }}
                </span>
              </div>
              <input id="totp-code" ref="totpInput" :value="totpCode" class="login__totp-input mono"
                     name="totp" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6"
                     autocomplete="one-time-code" spellcheck="false" autocapitalize="off"
                     @focus="totpFocused = true" @blur="totpFocused = false"
                     @input="onTotpInput" @paste.prevent="onTotpPaste" />
            </div>
          </form>
        </template>
        <p v-if="error" class="login__error" role="alert">{{ error }}</p>
        <p v-else-if="passkeyHint" class="login__note" role="status">{{ passkeyHint }}</p>
        <button v-if="registeredName" class="btn btn--primary" type="button" :disabled="busy" @click="enter">
          {{ t.loginPage.finish }}
        </button>
        <button v-else class="btn login__skip" type="button" :disabled="busy || passkeyBusy" @click="skipEnroll">
          {{ t.loginPage.enrollLater }}
        </button>
      </div>

      <!-- 两步验证 -->
      <form v-else class="login__form" @submit.prevent="submitCode">
        <h1 class="login__step-title">{{ t.loginPage.totpTitle }}</h1>
        <p class="login__step-sub">{{ t.loginPage.totpSub }}</p>
        <label class="sr-only" for="totp-code">{{ t.loginPage.totpTitle }}</label>
        <div class="login__totp">
          <div class="login__boxes" aria-hidden="true">
            <span v-for="i in 6" :key="i" class="login__box mono"
                  :class="{ 'is-active': totpFocused && activeSlot === i - 1, 'is-error': error }">
              {{ totpCode[i - 1] ?? '' }}
            </span>
          </div>
          <input id="totp-code" ref="totpInput" :value="totpCode" class="login__totp-input mono"
                 name="totp" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6"
                 autocomplete="one-time-code" spellcheck="false" autocapitalize="off"
                 @focus="totpFocused = true" @blur="totpFocused = false"
                 @input="onTotpInput" @paste.prevent="onTotpPaste" />
        </div>
        <p v-if="error" class="login__error" role="alert">{{ error }}</p>
      </form>

      <footer class="login__foot">
        <!-- 这里原来写着"本面板持有你的 OCI 密钥"。登录页对未认证的访客
             是公开可达的，等于主动告诉每个扫到它的人这台机器上有什么值得偷，
             属于白送的信息。该提醒的对象是部署者，位置应该在 README 与
             服务端启动日志里，不是登录页。 -->
        <span v-if="formatReleaseVersion(state.version)" class="login__ver mono">
          <span>CFOCI {{ formatReleaseVersion(state.version) }}</span>
          <span v-if="state.channel === 'beta'" class="login__beta">Beta</span>
        </span>
        <button type="button" class="login__lang" @click="setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')">
          {{ t.nav.switchLanguage }}
        </button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.login__lang { margin-left: auto; border: 0; background: none; color: var(--text-tertiary); font-size: 12px; cursor: pointer; }
.login__lang:hover { color: var(--foreground); }
.login__ver { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-tertiary); }
.login__beta {
  display: inline-flex; align-items: center; height: 18px; padding: 0 6px;
  border-radius: var(--radius-full); background: var(--warning-soft);
  border: 1px solid var(--warning-soft); border-color: color-mix(in srgb, var(--warning) 28%, transparent);
  color: var(--warning); font-family: var(--font-sans); font-size: 12px; font-weight: 600; line-height: 1;
}
.login {
  position: relative; flex: 1 1 auto; min-height: 0;
  display: flex; overflow-y: auto; overflow-x: hidden; -webkit-overflow-scrolling: touch;
  padding: 20px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  background: var(--background);
}
.login__bg { position: fixed; inset: 0; overflow: hidden; pointer-events: none; }
.login__glow { position: absolute; border-radius: var(--radius-full); filter: blur(30px); }
.login__glow--a {
  top: -140px; left: 14%; width: 600px; height: 600px; opacity: 0.13;
  background: radial-gradient(circle, var(--primary) 0%, transparent 62%);
  animation: drift 60s ease-in-out infinite;
}
.login__glow--b {
  bottom: -200px; right: 10%; width: 560px; height: 560px; opacity: 0.10;
  background: radial-gradient(circle, var(--info) 0%, transparent 62%);
  animation: drift 74s ease-in-out infinite reverse;
}
.login__card {
  position: relative; z-index: 1; margin: auto;
  width: 400px; max-width: 100%; padding: 32px;
  border-radius: var(--radius-xl); box-shadow: var(--shadow-4);
}
.login__card.is-shaking { animation: shake var(--dur-slow) var(--ease-standard); }
.login__brand { display: flex; align-items: center; gap: 10px; margin-bottom: 24px; font-size: 16px; font-weight: 700; }
.login__mark {
  display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; border-radius: 9px;
  background: var(--accent-surface); color: var(--primary);
}
.login__form { display: flex; flex-direction: column; gap: 14px; }
.login__methods :deep(button) { padding-inline: 4px; min-height: 36px; }
.login__methods :deep([aria-checked="true"]) { background: var(--accent-surface); color: var(--foreground); transition: none; }
.login__note, .login__success { margin: 0; color: var(--muted-foreground); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.login__badge { display: block; width: fit-content; margin-bottom: 8px; padding: 2px 8px; background: var(--bg-inset); border-radius: var(--radius-md); font-size: 12px; }
.login__success { padding: 12px; background: var(--success-soft); color: color-mix(in oklch, var(--success) 80%, var(--foreground)); border-radius: var(--radius-md); }
.login__form .input::placeholder { color: var(--muted-foreground); opacity: 1; }
.login__form .btn { min-height: 36px; white-space: nowrap; }
.login__submit { margin-top: 6px; height: 40px; }
.login__divider {
  display: flex; align-items: center; gap: 10px;
  margin: 2px 0; font-size: 12px; color: var(--text-tertiary);
}
.login__divider::before,
.login__divider::after {
  content: ''; flex: 1 1 0; height: 1px; background: var(--border-subtle);
}
.login__passkey {
  height: 40px; width: 100%;
  border-color: var(--border-control);
  background: var(--bg-inset);
}
.login__passkey-hint {
  margin: 0; padding: 8px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--border); background: var(--bg-inset); color: var(--muted-foreground);
  font-size: 12px; line-height: 18px;
}
.login__skip { margin-top: 2px; height: 34px; font-size: 12px; }
.login__step-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; color: var(--foreground); }
.login__step-sub { margin: -8px 0 0; font-size: 12px; color: var(--muted-foreground); line-height: 18px; }
.login__hint { display: block; margin-top: 4px; font-size: 12px; color: var(--text-tertiary); line-height: 16px; }
.login__secret {
  display: flex; align-items: center; gap: 8px;
  padding: 10px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--border); background: var(--bg-inset);
}
.login__secret-value {
  flex: 1 1 auto; display: flex; flex-wrap: wrap; gap: 2px 8px;
  font-size: 12.5px; letter-spacing: 0.05em; line-height: 1.5;
}
.login__copy { flex: none; height: 28px; font-size: 12px; }
.login__qr { align-self: center; max-width: 100%; }
.login__uri { margin-top: -6px; font-size: 12px; color: var(--primary); }
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.login__totp { position: relative; }
.login__boxes { display: flex; gap: 8px; }
.login__box {
  flex: 1 1 0; height: 52px; display: flex; align-items: center; justify-content: center;
  border-radius: var(--radius-md); border: 1px solid var(--border); background: var(--bg-inset);
  color: var(--foreground); font-size: 22px; font-weight: 600;
  transition: border-color var(--dur-fast), box-shadow var(--dur-fast);
}
.login__box.is-active { border-color: var(--primary); box-shadow: var(--glow-accent); }
.login__box.is-error { border-color: var(--destructive); }
/* 保持 opacity: 1 与完整宽高覆盖六格，避免 1Password 等密码管理器跳过隐藏输入框 */
.login__totp-input {
  position: absolute; inset: 0; width: 100%; height: 100%; opacity: 1;
  color: transparent; background: transparent; border: 0; outline: none; caret-color: transparent;
  font-size: 22px; letter-spacing: 0.5em;
}
.login__totp-input::selection { background: transparent; color: transparent; }
.login__error {
  margin: 0; padding: 9px 12px; border-radius: var(--radius-md);
  border: 1px solid var(--destructive); background: var(--danger-soft); color: var(--destructive);
  font-size: 12px; line-height: 18px; white-space: pre-line;
}
.login__foot {
  margin-top: 24px; padding-top: 14px; border-top: 1px solid var(--border-subtle);
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  font-size: 12px; line-height: 16px; color: var(--text-tertiary);
}

@media (max-width: 480px) {
  .login { padding: 16px 12px calc(16px + env(safe-area-inset-bottom, 0px)); }
  .login__card { padding: 24px 18px; border-radius: var(--radius-lg); }
  .login__brand { margin-bottom: 20px; }
  .login__form .btn, .login__methods :deep(button) { min-height: 44px; }
  .login__form .input { font-size: 16px; }
  .login__skip { height: 38px; }
  .login__boxes { gap: 6px; }
  .login__box { height: 46px; font-size: 20px; }
  .login__totp-input { font-size: 20px; }
  .login__secret { flex-wrap: wrap; }
}
</style>
