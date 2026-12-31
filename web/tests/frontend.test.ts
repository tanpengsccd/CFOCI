import './confirmation.test'
import './p1a.test'
import './v3.test'
import './stage1b.test'
import './r2.test'
import './goal-ux-cascade.test'
import { suggestAccountCode, suggestAlias } from '@/lib/accountInput'
import { readFileSync, readdirSync } from 'node:fs'
import { FakeElement, FakeKeyboardEvent } from './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { defineComponent, h, nextTick, ref, createApp } from 'vue'
import { ApiError, isSessionAuthCode, resolveSecurityErrorMessage } from '@/api/http'
import { getLifecycleMeta, isTransitional, LIFECYCLE } from '@/lib/lifecycle'
import {
  mask,
  maskEmail,
  maskFingerprint,
  maskHostPort,
  maskIP,
  maskOCID,
  maskSensitiveText
} from '@/lib/mask'
import { isBillingDataStatus } from '@/lib/billing'
import { ocidTail, shortAd, sshUserFor, toAccount, toInstance, toQuota } from '@/lib/adapt'
import { cidrError, isWideOpenIngress, parsePorts } from '@/lib/securityRules'
import { overlayLockCount, useOverlayStack } from '@/composables/useOverlayStack'
import {
  normalizeThemeMode,
  readStoredThemeMode,
  resolveDarkState,
  syncDarkReaderMeta
} from '@/composables/useTheme'
import {
  NAV_TREE,
  SETTINGS_SECTIONS,
  breadcrumbTier,
  findActiveNavContext,
  normalizeSettingsSection,
  resolveBreadcrumbs,
  resolveDocumentTitle,
  resolveVisibleBreadcrumbTokens
} from '@/lib/navigation'
import { actionLabel, actorKindLabel, auditDetail } from '@/lib/audit'
import {
  BACKUP_MIN_PASSPHRASE_LEN,
  BACKUP_RESTORE_PHRASE,
  buildAccountCloudShellTargets,
  buildCloudShellUrl,
  buildTgWebhookUrl,
  computeFreeQuotaPercent,
  evaluateBackupRestoreGate,
  evaluatePassphraseStrength,
  evaluateTgBotGuards,
  formatBackupFilename,
  formatTrafficBps,
  formatTrafficBytes,
  formatTrafficTimestamp,
  generateWebhookSecret,
  OCI_FREE_EGRESS_BYTES,
  parseBackupJsonText,
  parseTgChatIds,
  recommendedGranularityForWindow,
  resolveConsoleCommands,
  formatBackupConflictAction,
  formatBackupEntityLabel,
  normalizeBackupConflict,
  validateTgBotForm
} from '@/lib/wave3'
import {
  buildMcpHttpSnippet,
  buildMcpStdioMultiSnippet,
  buildMcpStdioSingleSnippet,
  buildOpenApiCurlSnippet,
  buildUtoolsConfigSnippet,
  DEFAULT_EXAMPLE_ORIGIN,
  DEMO_TOKEN_PLACEHOLDER,
  defaultEnrollMethod,
  passkeyLoginState,
  evaluatePasskeySectionGate,
  formatOAuthClientId,
  formatPasskeyTransport,
  formatTokenStatus,
  groupMcpTools,
  isBareIpHostname,
  isPasskeySupported,
  mapPasskeyError,
  normalizeOriginForSnippet,
  partitionTokens,
  unwrapWebAuthnOptions,
  validateIssueTokenForm
} from '@/lib/wave4'
import { setLocale } from '@/i18n'
import {
  formatTagSummary,
  mergeTagTokens,
  parseTagTokens,
  validateChatIdToken,
  validateCidrToken,
  validateFqdnToken
} from '@/lib/tagChips'
import {
  createDefaultAutoRescueForm,
  DEFAULT_CF_TOKEN_URL,
  evaluateCloudflareGuards,
  evaluateIdentityDomainsGuard,
  evaluateNlb500mGuard,
  formatCloudflarePermissionLabel,
  formatNlbIpAddresses,
  validateAutoRescueForm,
  validateEmailToken,
  validateIpRotateTaskForm,
  validateResizeTaskForm
} from '@/lib/wave2'
import {
  cancelUndoAction,
  clearAllUndoTasks,
  executeUndoNow,
  scheduleUndoAction,
  TOAST_STACK_TOP_OFFSET,
  useBottomStack
} from '@/store/bottomStack'
import { formatDisplayVersion } from '@/lib/format'
import { normalizeAdminActionDelay, updateAdminActionDelay } from '@/store/data'
import { state } from '@/store/state'
import CollapsibleSection from '@/components/cfsmx/CollapsibleSection.vue'
import FormTemplateBanner from '@/components/cfsmx/FormTemplateBanner.vue'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import SegmentedControl from '@/components/cfsmx/SegmentedControl.vue'
import {
  FORM_TEMPLATE_PREFIX,
  adaptContextOption,
  adaptContextSelection,
  applySafeFormTemplate,
  clearFormTemplate,
  dedupeTemplateName,
  isSensitiveFieldKey,
  loadFormTemplate,
  saveFormTemplate,
  stripSensitiveFields,
  templateStorageKey,
  type StorageLike
} from '@/lib/formTemplate'
import type { AccountDTO, AccountQuotaDTO, IamSettingsDTO, InstanceDTO } from '@/api/types'

describe('isSessionAuthCode (401 re-auth scoping)', () => {
  it('treats missing or session-level codes as requiring session re-authentication', () => {
    assert.equal(isSessionAuthCode(undefined), true)
    assert.equal(isSessionAuthCode(''), true)
    assert.equal(isSessionAuthCode('unauthenticated'), true)
    assert.equal(isSessionAuthCode('session_expired'), true)
    assert.equal(isSessionAuthCode('totp_required'), true)
  })

  it('does NOT kick out active sessions on credential/TOTP verification errors', () => {
    assert.equal(isSessionAuthCode('invalid_credentials'), false)
    assert.equal(isSessionAuthCode('invalid_code'), false)
    assert.equal(isSessionAuthCode('code_reused'), false)
    assert.equal(isSessionAuthCode('danger_totp_invalid'), false)
    assert.equal(isSessionAuthCode('danger_totp_required'), false)
  })
})

describe('Lifecycle metadata & transitional safety', () => {
  it('marks CREATING_IMAGE, MOVING, and standard transitional states as transitional', () => {
    for (const state of ['PROVISIONING', 'STARTING', 'STOPPING', 'CREATING_IMAGE', 'MOVING', 'TERMINATING'] as const) {
      const meta = getLifecycleMeta(state)
      assert.equal(meta.transitional, true, `${state} should be transitional`)
      assert.equal(isTransitional(state), true)
      assert.equal(LIFECYCLE[state].transitional, true)
      assert.ok(meta.label.length > 0)
    }
  })

  it('marks steady states as non-transitional', () => {
    for (const state of ['RUNNING', 'STOPPED', 'TERMINATED'] as const) {
      assert.equal(getLifecycleMeta(state).transitional, false)
      assert.equal(isTransitional(state), false)
    }
  })

  it('returns a safe non-crashing fallback for unknown or empty OCI lifecycle states', () => {
    const unknown = getLifecycleMeta('FUTURE_OCI_STATE')
    assert.equal(unknown.transitional, false)
    assert.equal(unknown.solid, false)
    assert.equal(unknown.label, 'FUTURE_OCI_STATE')
    assert.equal((LIFECYCLE as Record<string, typeof unknown>)['FUTURE_OCI_STATE']?.label, 'FUTURE_OCI_STATE')

    const empty = getLifecycleMeta('')
    assert.equal(empty.transitional, false)
    assert.equal(empty.label, 'UNKNOWN')
  })
})

describe('Privacy masking utilities (lib/mask.ts)', () => {
  it('masks IPv4 and IPv6 while preserving network prefix and passing placeholders through', () => {
    assert.equal(maskIP('198.51.100.42'), '198.51.•.•')
    assert.equal(maskIP('2001:db8:85a3::8a2e:370:7334'), '2001:db8:••••')
    assert.equal(maskIP('—'), '—')
    assert.equal(maskIP(''), '')
    assert.equal(mask('未分配', 'ip'), '未分配')
    assert.equal(mask('Not assigned', 'ip'), 'Not assigned')
  })

  it('masks emails, OCIDs, fingerprints, and proxy host:port strings', () => {
    assert.equal(maskEmail('tok@example.com'), 't•••@example.com')
    assert.equal(maskOCID('ocid1.instance.oc1.ap-tokyo-1.aaaa1234wxyz'), 'ocid1.instance•••wxyz')
    assert.equal(maskFingerprint('de:mo:00:11:22:33:44:55'), 'de:mo:••••:55')
    assert.equal(maskHostPort('http://203.0.113.20:3128'), 'http://203.0.•.•:3128')
    assert.equal(maskHostPort('socks5://user:p@ss@proxy-a.example.net:1080'), 'socks5://user:p@ss@pr••••••••et:1080')
  })

  it('masks embedded OCIDs, IPv6/CIDR, and IPv4/CIDR in prose while preserving 0.0.0.0/0, ::/0, and timestamps', () => {
    const raw = '14:05:32 已为 2001:db8:4000:aa03::abcd（子网 2001:db8:4000:aa03::/64，公网 198.51.100.42）写入 ::/0 与 0.0.0.0/0，WR ocid1.workrequest.oc1.ap-tokyo-1.aaaa9999z123'
    const masked = maskSensitiveText(raw)
    assert.ok(masked.includes('14:05:32'), 'timestamps must not be masked')
    assert.ok(masked.includes('::/0'), 'default IPv6 route ::/0 must be preserved')
    assert.ok(masked.includes('0.0.0.0/0'), 'default IPv4 route 0.0.0.0/0 must be preserved')
    assert.ok(masked.includes('2001:db8:••••/64'), 'IPv6 CIDR prefix must stay masked with mask length')
    assert.ok(masked.includes('198.51.•.•'), 'IPv4 must be masked')
    assert.ok(masked.includes('ocid1.workrequest•••z123'), 'OCID must be masked')
    assert.equal(masked.includes('aa03::abcd'), false)
    assert.equal(masked.includes('198.51.100.42'), false)
    assert.equal(masked.includes('aaaa9999z123'), false)
  })
})

describe('Billing egress status helper & Boot volume VPU>=10 contract (v0.8.1 upstream alignment)', () => {
  it('treats both ok and free billing egress statuses as successful data responses', () => {
    assert.equal(isBillingDataStatus('ok'), true)
    assert.equal(isBillingDataStatus('free'), true)
    assert.equal(isBillingDataStatus('no_permission'), false)
    assert.equal(isBillingDataStatus('disabled'), false)
    assert.equal(isBillingDataStatus('error'), false)
    assert.equal(isBillingDataStatus(undefined), false)
  })

  it('forbids 0 Low Cost VPU options on boot volume editors, launch/hunt drawers, and demo server', () => {
    const bootEditor = readFileSync('src/components/BootVolumeEditor.vue', 'utf8')
    const createDrawer = readFileSync('src/views/drawers/CreateInstanceDrawer.vue', 'utf8')
    const batchHunt = readFileSync('src/features/automation/BatchHuntDrawer.vue', 'utf8')
    const launchDraft = readFileSync('src/features/launch/useLaunchDraft.ts', 'utf8')
    const demoServer = readFileSync('src/demo/server.ts', 'utf8')
    const billingView = readFileSync('src/views/BillingView.vue', 'utf8')

    for (const [name, src] of [
      ['BootVolumeEditor.vue', bootEditor],
      ['CreateInstanceDrawer.vue', createDrawer],
      ['BatchHuntDrawer.vue', batchHunt]
    ]) {
      assert.equal(/0\s*(?:低成本|Low Cost|Lower Cost)/.test(src), false, `${name} must not expose 0 Low Cost for boot volume`)
    }
    assert.match(bootEditor, /<input[^>]+type="range"[^>]+min="10"[^>]+max="120"/)
    assert.equal(/<input[^>]+type="range"[^>]+min="0"/.test(bootEditor), false)
    assert.match(launchDraft, /\[10,\s*20\]\.includes\(savedVpu\)/)
    assert.match(demoServer, /b\.vpusPerGb < 10/)
    assert.match(billingView, /isBillingDataStatus/)
    assert.match(billingView, /t\.billing\.status\[egress\.status\]/)
  })
})

describe('DTO adapters & security rule helpers', () => {
  it('adapts AccountDTO preserving full tenancyOcid, tail, tier, and quota', () => {
    const acctDto: AccountDTO = {
      id: 'acc-1',
      alias: 'Tokyo Main',
      code: 'TOK',
      colorIndex: 2,
      tenancyOcid: 'ocid1.tenancy.oc1..aaaaaaaaxxxxyzzzz',
      userOcid: 'ocid1.user.oc1..uuuu1234',
      fingerprint: 'aa:bb:cc:dd',
      defaultRegion: 'ap-tokyo-1',
      compartmentOcid: '',
      enabled: true,
      status: 'ok',
      statusMessage: '',
      lastCheckedAt: '2026-12-08T00:00:00Z',
      paymentModel: 'PAY_AS_YOU_GO',
      subscriptionState: 'ACTIVE',
      subscribedRegions: ['ap-tokyo-1', 'ap-osaka-1'],
      homeRegion: 'ap-tokyo-1',
      email: 'ops@example.com',
      createdAt: '2026-01-15T00:00:00Z',
      updatedAt: '2026-12-08T00:00:00Z'
    }
    const quotaDto: AccountQuotaDTO = {
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      fetchedAt: '2026-12-08T00:00:00Z',
      items: [
        { key: 'ocpu', name: 'standard-a1-core-regional-count', label: 'ARM OCPU', used: 2, limit: 100_000_000, known: true, unlimited: true },
        { key: 'memory', name: 'standard-a1-memory-regional-count', label: 'ARM Memory', used: 12, limit: 24, known: true },
        { key: 'block', name: 'total-free-storage-gb-regional', label: 'Block', used: 100, limit: 200, known: true }
      ]
    }

    const acct = toAccount(acctDto, quotaDto)
    assert.equal(acct.tenancyOcid, 'ocid1.tenancy.oc1..aaaaaaaaxxxxyzzzz')
    assert.equal(acct.tenancyTail, 'yzzzz')
    assert.equal(acct.tier, 'paid')
    assert.deepEqual(acct.regions, ['ap-tokyo-1', 'ap-osaka-1'])
    assert.equal(acct.quota.unlimited.ocpu, true)
    assert.equal(acct.quota.memUsed, 12)
    assert.equal(acct.quota.memLimit, 24)
    assert.equal(toQuota(undefined).ocpuLimit, 0)
  })

  it('adapts InstanceDTO with secondary IPs, AD shortener, and SSH user inference', () => {
    assert.equal(shortAd('Uocm:AP-TOKYO-1-AD-2'), 'AD-2')
    assert.equal(ocidTail('ocid1.instance.oc1.ap-tokyo-1.abcdef12345'), '12345')
    assert.equal(sshUserFor('Canonical Ubuntu 24.04'), 'ubuntu')
    assert.equal(sshUserFor('Debian 12'), 'debian')
    assert.equal(sshUserFor('Oracle Linux 9'), 'opc')

    const instDto: InstanceDTO = {
      id: 'ocid1.instance.oc1.ap-tokyo-1.demo98765',
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      compartmentId: 'ocid1.tenancy.oc1..demo',
      displayName: 'tok-web',
      availabilityDomain: 'Uocm:AP-TOKYO-1-AD-1',
      faultDomain: 'FAULT-DOMAIN-1',
      shape: 'VM.Standard.A1.Flex',
      ocpus: 2,
      memoryGb: 12,
      lifecycleState: 'CREATING_IMAGE',
      imageId: 'ocid1.image.oc1..img',
      imageOs: 'Canonical Ubuntu',
      publicIp: '203.0.113.10',
      privateIp: '10.0.0.10',
      ipv6: '2001:db8::1, 2001:db8::2',
      secondaryIpv4: '198.51.100.20',
      secondaryIpv6: '',
      vnicId: 'ocid1.vnic.oc1..v1',
      subnetId: 'ocid1.subnet.oc1..s1',
      bootVolumeId: 'ocid1.bootvolume.oc1..b1',
      bootVolumeGb: 50,
      bootVolumeVpus: 10,
      timeCreated: '2026-10-01T00:00:00Z',
      runningSince: null,
      note: 'prod',
      syncedAt: '2026-12-08T00:00:00Z',
      lastError: ''
    }
    const inst = toInstance(instDto)
    assert.equal(inst.state, 'CREATING_IMAGE')
    assert.equal(inst.ad, 'AD-1')
    assert.deepEqual(inst.ipv6, ['2001:db8::1', '2001:db8::2'])
    assert.deepEqual(inst.secondaryIpv4, ['198.51.100.20'])
    assert.equal(inst.sshUser, 'ubuntu')
  })

  it('validates CIDRs, port ranges, and wide-open ingress rules', () => {
    assert.equal(cidrError('0.0.0.0/0'), '')
    assert.equal(cidrError('::/0'), '')
    assert.ok(cidrError('999.1.1.1/24').length > 0)
    assert.deepEqual(parsePorts('443'), { min: 443, max: 443 })
    assert.deepEqual(parsePorts('8000-8080'), { min: 8000, max: 8080 })
    assert.equal(typeof parsePorts('8080-80'), 'string')
    assert.equal(isWideOpenIngress('ingress', 'all', '0.0.0.0/0', null), true)
    assert.equal(isWideOpenIngress('ingress', '6', '0.0.0.0/0', { min: 22, max: 22 }), false)
    assert.equal(isWideOpenIngress('egress', 'all', '0.0.0.0/0', null), false)
  })
})

describe('useOverlayStack (LIFO Escape & Tab focus trap)', () => {
  it('dispatches Escape strictly in LIFO order (ConfirmDialog over ModalDialog) and traps Tab focus', async () => {
    const drawerOpen = ref(true)
    const confirmOpen = ref(true)
    const events: string[] = []

    const drawerContainer = new FakeElement('DIV')
    const drawerBtn = drawerContainer.appendChild(new FakeElement('BUTTON'))

    const confirmContainer = new FakeElement('DIV')
    const confirmCancel = confirmContainer.appendChild(new FakeElement('BUTTON'))
    const confirmOk = confirmContainer.appendChild(new FakeElement('BUTTON'))

    const Harness = defineComponent({
      setup() {
        useOverlayStack({
          active: drawerOpen,
          onEscape: () => {
            events.push('drawer')
            drawerOpen.value = false
          },
          getContainer: () => drawerContainer as unknown as HTMLElement
        })
        useOverlayStack({
          active: confirmOpen,
          onEscape: () => {
            events.push('confirm')
            confirmOpen.value = false
          },
          getContainer: () => confirmContainer as unknown as HTMLElement
        })
        return () => h('div')
      }
    })

    const mountTarget = new FakeElement('DIV')
    const app = createApp(Harness)
    app.mount(mountTarget as unknown as Element)
    await nextTick()

    // Focus trap should cycle within topmost layer (confirmContainer), never escaping to drawerBtn
    drawerBtn.focus()
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Tab' }) as unknown as Event)
    assert.equal(document.activeElement, confirmCancel)

    confirmOk.focus()
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Tab' }) as unknown as Event)
    assert.equal(document.activeElement, confirmCancel)

    confirmCancel.focus()
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Tab', shiftKey: true }) as unknown as Event)
    assert.equal(document.activeElement, confirmOk)

    // First Escape must close ONLY the topmost ConfirmDialog, keeping ModalDialog open
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape' }) as unknown as Event)
    await nextTick()
    assert.deepEqual(events, ['confirm'])
    assert.equal(confirmOpen.value, false)
    assert.equal(drawerOpen.value, true)

    // Second Escape closes ModalDialog
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape' }) as unknown as Event)
    await nextTick()
    assert.deepEqual(events, ['confirm', 'drawer'])
    assert.equal(drawerOpen.value, false)

    app.unmount()
  })
})

describe('Theme & Dark Reader official <meta> lock protocol (useTheme)', () => {
  it('enforces exactly 1 darkreader-lock in dark mode and 0 in light mode, deduplicating extras', () => {
    const head = document.head
    // Seed 2 duplicate darkreader-lock metas
    const dup1 = document.createElement('meta')
    dup1.setAttribute('name', 'darkreader-lock')
    const dup2 = document.createElement('meta')
    dup2.setAttribute('name', 'darkreader-lock')
    head.appendChild(dup1)
    head.appendChild(dup2)

    syncDarkReaderMeta(true)
    assert.equal(head.querySelectorAll('meta[name="darkreader-lock"]').length, 1)
    assert.equal(head.querySelector('meta[name="color-scheme"]')?.getAttribute('content'), 'dark')
    assert.equal(document.documentElement.classList.contains('dark'), true)
    assert.equal(document.documentElement.style.colorScheme, 'dark')

    syncDarkReaderMeta(false)
    assert.equal(head.querySelectorAll('meta[name="darkreader-lock"]').length, 0)
    assert.equal(head.querySelector('meta[name="color-scheme"]')?.getAttribute('content'), 'light')
    assert.equal(document.documentElement.classList.contains('dark'), false)
    assert.equal(document.documentElement.style.colorScheme, 'light')
  })

  it('safely falls back to system mode when localStorage throws', () => {
    const brokenStorage = {
      getItem: () => { throw new Error('SecurityError: storage blocked') }
    }
    assert.equal(readStoredThemeMode(brokenStorage), 'system')
    assert.equal(normalizeThemeMode('auto'), 'system')
    assert.equal(resolveDarkState('system', true), true)
    assert.equal(resolveDarkState('system', false), false)
    assert.equal(resolveDarkState('light', true), false)
    assert.equal(resolveDarkState('dark', false), true)
  })
})

describe('Single-source navigation registry & full-path breadcrumbs', () => {
  it('v3 极简 5 项左侧导航与 4 个设置子域', () => {
    assert.deepEqual(NAV_TREE.map(n => n.id), ['workspace', 'tasks', 'api-mcp', 'notifications', 'settings'])
    assert.deepEqual(SETTINGS_SECTIONS.map(n => n.query?.section), ['general', 'auth', 'integrations', 'maintenance'])
    assert.equal(normalizeSettingsSection('cloudflare'), 'integrations')
    assert.equal(normalizeSettingsSection('security'), 'auth')
    assert.equal(normalizeSettingsSection('policy'), 'general')
    assert.equal(normalizeSettingsSection('unknown-x'), 'general')
  })

  it('resolves clickable breadcrumbs for workbench, legacy /overview, network?tab=, settings?section=, and /notifications', () => {
    const home = resolveBreadcrumbs('/', {}, 'zh-CN')
    assert.deepEqual(home.map(s => s.label), ['CFOCI', '账号与机器'])
    assert.equal(home[1]?.current, true)

    const ov = resolveBreadcrumbs('/overview', {}, 'zh-CN')
    assert.deepEqual(ov.map(s => s.label), ['CFOCI', '账号与机器'])

    const netRules = resolveBreadcrumbs('/network', { tab: 'rules' }, 'zh-CN')
    assert.deepEqual(netRules.map(s => s.label), ['CFOCI', '网络与存储', '安全组规则'])
    assert.equal(netRules[1]?.to?.path, '/network')
    assert.equal(netRules[2]?.current, true)

    const cfSettings = resolveBreadcrumbs('/settings', { section: 'cloudflare' }, 'zh-CN')
    assert.deepEqual(cfSettings.map(s => s.label), ['CFOCI', '系统设置', '外部集成'])
    assert.equal(cfSettings[1]?.to?.path, '/settings')
    assert.equal(cfSettings[2]?.current, true)

    const notifyCtx = findActiveNavContext('/notifications', {})
    assert.equal(notifyCtx.link?.id, 'notifications')
  })
})

describe('LockedControlGuard real disabled + inert keyboard trap protection', () => {
  it('applies real disabled & inert on fieldset when locked and removes them when unlocked', async () => {
    const locked = ref(true)
    const Harness = defineComponent({
      setup() {
        return () => h(
          LockedControlGuard,
          { locked: locked.value, reason: 'Tier 0 self-lockout protection' },
          { default: () => h('button', { type: 'button', id: 'inner-btn' }, 'Danger') }
        )
      }
    })

    const target = new FakeElement('DIV')
    const app = createApp(Harness)
    app.mount(target as unknown as Element)
    await nextTick()

    const fieldset = target.querySelector('fieldset')
    assert.ok(fieldset, 'LockedControlGuard must wrap children in a fieldset')
    assert.equal(fieldset.disabled, true)
    assert.equal(fieldset.inert, true)
    assert.ok(target.querySelector('[data-lock-trigger]'), 'Lock trigger button should exist when locked')
    assert.ok(target.querySelector('[data-lock-reason]'), 'Visible lock reason should render outside fieldset')

    locked.value = false
    await nextTick()
    assert.equal(fieldset.disabled, false)
    assert.equal(fieldset.inert, false)
    assert.equal(target.querySelector('[data-lock-trigger]'), null)

    app.unmount()
  })
})

describe('BottomStack global delayed undo (delay > 0 vs delay === 0)', () => {
  it('queues task when delay > 0 and prevents execution on cancelUndoAction', () => {
    clearAllUndoTasks()
    let ran = 0
    let cancelled = 0
    const { tasks } = useBottomStack()

    const res = scheduleUndoAction({
      title: 'Delete account demo',
      target: 'TOK',
      delaySecs: 10,
      run: () => { ran++ },
      onCancel: () => { cancelled++ }
    })

    assert.equal(res.immediate, false)
    assert.ok(res.taskId)
    assert.equal(tasks.value.length, 1)
    assert.equal(ran, 0)

    const ok = cancelUndoAction(res.taskId!)
    assert.equal(ok, true)
    assert.equal(tasks.value.length, 0)
    assert.equal(ran, 0)
    assert.equal(cancelled, 1)
  })

  it('executes immediately without queuing when delay === 0, and supports executeUndoNow', () => {
    clearAllUndoTasks()
    let immediateRan = 0
    const { tasks } = useBottomStack()

    const r0 = scheduleUndoAction({
      title: 'Immediate action',
      delaySecs: 0,
      run: () => { immediateRan++ }
    })
    assert.equal(r0.immediate, true)
    assert.equal(r0.taskId, undefined)
    assert.equal(immediateRan, 1)
    assert.equal(tasks.value.length, 0)

    let manualRan = 0
    const r1 = scheduleUndoAction({
      title: 'Queued then forced',
      delaySecs: 15,
      run: () => { manualRan++ }
    })
    assert.equal(tasks.value.length, 1)
    assert.equal(executeUndoNow(r1.taskId!), true)
    assert.equal(manualRan, 1)
    assert.equal(tasks.value.length, 0)
  })
})

describe('TagChipInput serialization, deduplication, validation & security error codes', () => {
  it('parses, deduplicates, validates CIDRs/FQDNs/ChatIDs and formats primary +N summary', () => {
    assert.deepEqual(
      parseTagTokens('192.0.2.0/24, 203.0.113.0/24;\n192.0.2.0/24 198.51.100.0/24'),
      ['192.0.2.0/24', '203.0.113.0/24', '198.51.100.0/24']
    )

    const merged = mergeTagTokens(
      ['192.0.2.0/24'],
      '192.0.2.0/24, 198.51.100.0/24, bad-cidr',
      validateCidrToken
    )
    assert.deepEqual(merged.tokens, ['192.0.2.0/24', '198.51.100.0/24'])
    assert.equal(merged.serialized, '192.0.2.0/24,198.51.100.0/24')
    assert.equal(merged.invalid.length, 1)
    assert.equal(merged.invalid[0]?.token, 'bad-cidr')

    assert.equal(validateFqdnToken('node-a.example.com'), true)
    assert.equal(validateFqdnToken('not a domain'), false)
    assert.equal(validateChatIdToken('-1001234567890'), true)
    assert.equal(validateChatIdToken('abc'), false)

    assert.equal(formatTagSummary(['a.example.com', 'b.example.com', 'c.example.com']).text, 'a.example.com +2')
    assert.equal(formatTagSummary(['only.example.com']).text, 'only.example.com')
    assert.equal(formatTagSummary([]).text, '—')
  })

  it('maps Tier 0 / Tier 2 error codes and clamps admin_action_delay_secs to 0..60 with default 10', () => {
    assert.ok(resolveSecurityErrorMessage('self_lockout_blocked')?.includes('Tier 0'))
    assert.ok(resolveSecurityErrorMessage('last_admin_protected')?.includes('Tier 0'))
    assert.ok(resolveSecurityErrorMessage('invalid_admin_password'))
    assert.equal(normalizeAdminActionDelay(undefined), 10)
    assert.equal(normalizeAdminActionDelay(0), 0)
    assert.equal(normalizeAdminActionDelay(99), 60)
    assert.equal(normalizeAdminActionDelay(-5), 0)
    assert.equal(normalizeAdminActionDelay(15.4), 15)
  })
})

describe('Wave 1 QA fixes: Tier 2 delay update, narrow breadcrumbs, audit i18n, login title', () => {
  it('P0-1: updateAdminActionDelay forces Tier 2 verification, passes admin_password, and rolls back on cancel/failure', async () => {
    state.options.adminActionDelaySecs = 10

    // 1. User cancels SecondaryPasswordModal -> must NOT call save, value rolls back to 10
    let saveCalls = 0
    let verifyOpts: { force?: boolean } | undefined
    const cancelled = await updateAdminActionDelay(5, {
      requestVerify: async (opts) => {
        verifyOpts = opts
        return { verified: false }
      },
      save: async () => {
        saveCalls++
        return true
      }
    })
    assert.equal(verifyOpts?.force, true)
    assert.equal(saveCalls, 0)
    assert.equal(cancelled.saved, false)
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.value, 10)
    assert.equal(state.options.adminActionDelaySecs, 10)

    // 2. Verification passes -> forwards admin_action_delay_secs + admin_password to PATCH /api/settings
    let sentPatch: Record<string, unknown> | undefined
    const succeeded = await updateAdminActionDelay(5, {
      requestVerify: async () => ({ verified: true, password: 'demo-admin-password' }),
      save: async (patch) => {
        sentPatch = patch as Record<string, unknown>
        state.options.adminActionDelaySecs = patch.admin_action_delay_secs ?? state.options.adminActionDelaySecs
        return true
      }
    })
    assert.equal(succeeded.saved, true)
    assert.equal(succeeded.cancelled, false)
    assert.equal(succeeded.value, 5)
    assert.deepEqual(sentPatch, { admin_action_delay_secs: 5, admin_password: 'demo-admin-password' })

    // 3. Backend save fails -> returns saved: false and preserves effective value
    const failed = await updateAdminActionDelay(30, {
      requestVerify: async () => ({ verified: true, password: 'demo-admin-password' }),
      save: async () => false
    })
    assert.equal(failed.saved, false)
    assert.equal(failed.cancelled, false)
    assert.equal(failed.value, 5)
    assert.equal(state.options.adminActionDelaySecs, 5)

    // Restore default
    state.options.adminActionDelaySecs = 10
  })

  it('P1-1: narrow-screen breadcrumbs hide parent segments together with trailing slashes (no leading "/")', () => {
    const cases = [
      resolveBreadcrumbs('/overview', {}, 'zh-CN'),
      resolveBreadcrumbs('/api-mcp', {}, 'zh-CN'),
      resolveBreadcrumbs('/settings', { section: 'general' }, 'zh-CN'),
      resolveBreadcrumbs('/network', { tab: 'rules' }, 'zh-CN')
    ]

    for (const crumbs of cases) {
      const compactTokens = resolveVisibleBreadcrumbTokens(crumbs, true)
      assert.equal(compactTokens.length, 1, 'Compact breadcrumb must show only leaf segment')
      assert.equal(compactTokens[0]?.kind, 'segment')
      assert.notEqual(compactTokens[0]?.kind, 'sep', 'Must never render a leading "/" separator')
      assert.equal(breadcrumbTier(crumbs.length - 1, crumbs.length), 'leaf')
      if (crumbs.length > 1) {
        assert.equal(breadcrumbTier(0, crumbs.length), 'root')
      }

      const fullTokens = resolveVisibleBreadcrumbTokens(crumbs, false)
      assert.equal(fullTokens[0]?.kind, 'segment')
      assert.equal(fullTokens.filter(tk => tk.kind === 'sep').length, crumbs.length - 1)
    }
  })

  it('P2-1: maps Wave 1 audit actions and detail identifiers in zh-CN and en without leaking raw keys', async () => {
    setLocale('zh-CN')
    for (const key of ['admin_password_verify', 'user_create', 'user_update', 'user_delete']) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN actionLabel(${key}) must be translated`)
      assert.ok(!label.includes('_'), `zh-CN actionLabel(${key}) must not contain underscores`)
    }
    assert.equal(auditDetail('endpoint'), '独立验密入口')
    assert.equal(auditDetail('inline'), '操作内联验密')
    assert.equal(auditDetail('rate_limited'), '触发频率限制')
    assert.equal(auditDetail('role=admin,disabled=true'), '角色：管理员 · 已禁用账号')
    assert.equal(auditDetail(''), '—')

    setLocale('en')
    // English locale bundle loads asynchronously; wait a tick if needed.
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of ['admin_password_verify', 'user_create', 'user_update', 'user_delete']) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en actionLabel(${key}) must be translated`)
      assert.ok(!label.includes('_'), `en actionLabel(${key}) must not contain underscores`)
    }
    assert.equal(auditDetail('endpoint'), 'Verify endpoint')
    assert.equal(auditDetail('inline'), 'Inline verification')
    assert.equal(auditDetail('rate_limited'), 'Rate limited')
    assert.equal(auditDetail('role=viewer,disabled=false'), 'Role: viewer · Account enabled')

    setLocale('zh-CN')
  })

  it('P3-1: login and initial setup document titles are localized and never expose raw /login', () => {
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: false, lang: 'zh-CN' }),
      '登录 · CFOCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: true, lang: 'zh-CN' }),
      '首次设置 · CFOCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: false, lang: 'en' }),
      'Sign in · CFOCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: true, lang: 'en' }),
      'Initial setup · CFOCI'
    )
    assert.ok(!resolveBreadcrumbs('/login', {}, 'zh-CN')[0]?.label.includes('/login'))
  })
})

describe('Wave 2: Cloudflare permission guard, CIDR rotation, AMD 500M NLB, Auto-Rescue, IAM & i18n', () => {
  it('evaluates Cloudflare 4-way permission guards and lock states accurately', () => {
    const empty = evaluateCloudflareGuards(null, 'zh-CN')
    assert.equal(empty.configured, false)
    assert.equal(empty.canManageDns, false)
    assert.equal(empty.canWriteDns, false)
    assert.equal(empty.chips.length, 4)
    assert.equal(empty.createTokenUrl, DEFAULT_CF_TOKEN_URL)
    assert.ok(empty.dnsLockReason.includes('Cloudflare'))

    const partial = evaluateCloudflareGuards({
      configured: true,
      tokenHint: 'cf_****1234',
      defaultZoneId: '',
      lastCheckedAt: '2026-12-21T00:00:00Z',
      permissions: { tokenVerify: true, zonesRead: true, dnsRead: true, dnsWrite: false },
      missing: ['dnsWrite'],
      createTokenUrl: 'https://dash.cloudflare.com/profile/api-tokens?custom=1'
    }, 'zh-CN')
    assert.equal(partial.canReadZones, true)
    assert.equal(partial.canReadDns, true)
    assert.equal(partial.canWriteDns, false)
    assert.equal(partial.canManageDns, false)
    assert.equal(partial.chips.find(c => c.key === 'dnsWrite')?.status, 'missing')
    assert.equal(partial.createTokenUrl, 'https://dash.cloudflare.com/profile/api-tokens?custom=1')
    assert.ok(partial.dnsLockReason.includes('DNS 写入'))

    const ready = evaluateCloudflareGuards({
      configured: true,
      tokenHint: 'cf_****9999',
      defaultZoneId: 'zone-1',
      lastCheckedAt: '2026-12-21T00:00:00Z',
      permissions: { tokenVerify: true, zonesRead: true, dnsRead: true, dnsWrite: true },
      missing: [],
      createTokenUrl: DEFAULT_CF_TOKEN_URL
    }, 'en')
    assert.equal(ready.canManageDns, true)
    assert.equal(ready.canWriteDns, true)
    assert.equal(ready.dnsLockReason, '')
    assert.ok(ready.chips.every(c => c.status === 'ok'))

    // P0-1: 后端 PermissionItem 对象结构（未配置态不得假绿）
    const unconfiguredObj = evaluateCloudflareGuards({
      configured: false,
      tokenHint: '',
      defaultZoneId: '',
      lastCheckedAt: '',
      permissions: {
        tokenVerify: { key: 'tokenVerify', status: 'missing', detail: '未配置 Cloudflare API Token' },
        zonesRead: { key: 'zonesRead', status: 'missing', detail: '未配置 Cloudflare API Token' },
        dnsRead: { key: 'dnsRead', status: 'missing', detail: '未配置 Cloudflare API Token' },
        dnsWrite: { key: 'dnsWrite', status: 'missing', detail: '未配置 Cloudflare API Token' }
      },
      missing: ['tokenVerify', 'zonesRead', 'dnsRead', 'dnsWrite'],
      createTokenUrl: DEFAULT_CF_TOKEN_URL
    }, 'zh-CN')
    assert.equal(unconfiguredObj.configured, false)
    assert.equal(unconfiguredObj.canReadZones, false)
    assert.equal(unconfiguredObj.canReadDns, false)
    assert.equal(unconfiguredObj.canWriteDns, false)
    assert.equal(unconfiguredObj.canManageDns, false)
    assert.ok(unconfiguredObj.chips.every(c => c.status === 'missing'))
    assert.ok(unconfiguredObj.missingLabels.includes('Token 校验'))
    assert.ok(unconfiguredObj.missingLabels.includes('Zone 只读（Zone:Read）'))
    assert.equal(formatCloudflarePermissionLabel('dnsWrite', 'zh-CN'), 'DNS 写入（DNS:Edit）')

    // P0-1: 假 Token 返回 error 结构体不得误判通过，且芯片 title 透出 detail
    const erroredDraft = evaluateCloudflareGuards({
      configured: true,
      tokenHint: 'cf_****fake',
      defaultZoneId: '',
      lastCheckedAt: '2026-12-21T00:00:00Z',
      permissions: {
        tokenVerify: { key: 'tokenVerify', status: 'error', detail: 'cloudflare: HTTP 400 (code 6003): Invalid request headers' },
        zonesRead: { key: 'zonesRead', status: 'error', detail: 'Zone 列表探测失败' },
        dnsRead: { key: 'dnsRead', status: 'unknown', detail: '需先定位 Zone' },
        dnsWrite: { key: 'dnsWrite', status: 'unknown', detail: '尚无法评估' }
      },
      missing: ['tokenVerify', 'zonesRead'],
      createTokenUrl: DEFAULT_CF_TOKEN_URL
    }, 'zh-CN')
    assert.equal(erroredDraft.tokenVerified, false)
    assert.equal(erroredDraft.canReadZones, false)
    assert.equal(erroredDraft.canWriteDns, false)
    assert.equal(erroredDraft.canManageDns, false)
    assert.equal(erroredDraft.chips[0]?.status, 'missing')
    assert.ok(erroredDraft.chips[0]?.title?.includes('code 6003'))

    // P0-1: 无副作用只读通过（dnsWrite === 'unknown'）显示中性提醒态，不误报绿也不误锁死
    const readOnlyOk = evaluateCloudflareGuards({
      configured: true,
      tokenHint: 'cf_****good',
      defaultZoneId: 'zone-1',
      lastCheckedAt: '2026-12-21T00:00:00Z',
      permissions: {
        tokenVerify: { key: 'tokenVerify', status: 'ok', detail: 'Token 有效（active）' },
        zonesRead: { key: 'zonesRead', status: 'ok', detail: '可访问 1 个 Zone' },
        dnsRead: { key: 'dnsRead', status: 'ok', detail: '已实测 DNS 读权限' },
        dnsWrite: { key: 'dnsWrite', status: 'unknown', detail: '将在首次写入时校验' }
      },
      missing: [],
      createTokenUrl: DEFAULT_CF_TOKEN_URL
    }, 'zh-CN')
    assert.equal(readOnlyOk.canReadZones, true)
    assert.equal(readOnlyOk.canReadDns, true)
    assert.equal(readOnlyOk.canWriteDns, true)
    assert.equal(readOnlyOk.canManageDns, true)
    assert.equal(readOnlyOk.dnsWriteUnverified, true)
    const writeChip = readOnlyOk.chips.find(c => c.key === 'dnsWrite')
    assert.equal(writeChip?.status, 'unknown')
    assert.ok(writeChip?.label.includes('待首次写入校验'))
    assert.ok(writeChip?.title?.includes('首次写入'))
  })

  it('validates CIDR IP rotation and resize task forms including CF DNS permission gate', () => {
    const missingCidr = validateIpRotateTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'ocid1.instance.oc1..abc',
      instanceName: 'tok-1',
      intervalSec: 120,
      ipVersion: 'ipv4',
      cidrRaw: '',
      enableDnsSync: false,
      dnsRecord: '',
      dnsProxied: false
    }, { cfCanWriteDns: false, lang: 'zh-CN' })
    assert.equal(missingCidr.valid, false)

    const blockedDdns = validateIpRotateTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'ocid1.instance.oc1..abc',
      instanceName: 'tok-1',
      intervalSec: 120,
      ipVersion: 'ipv4',
      cidrRaw: '192.0.2.0/24, 203.0.113.0/24',
      enableDnsSync: true,
      dnsRecord: 'node.example.com',
      dnsProxied: false
    }, { cfCanWriteDns: false, lang: 'zh-CN' })
    assert.equal(blockedDdns.valid, false)
    assert.ok(blockedDdns.errors.some(e => e.includes('Cloudflare')))

    const validTask = validateIpRotateTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'ocid1.instance.oc1..abc',
      instanceName: 'tok-1',
      intervalSec: 180,
      ipVersion: 'reserved',
      cidrRaw: '192.0.2.0/24, 192.0.2.0/24, 203.0.113.0/24',
      enableDnsSync: true,
      dnsRecord: 'node.example.com',
      dnsProxied: true,
      maxAttempts: 50
    }, { cfCanWriteDns: true, lang: 'zh-CN' })
    assert.equal(validTask.valid, true)
    assert.deepEqual(validTask.cidrs, ['192.0.2.0/24', '203.0.113.0/24'])

    const tooFastIpRotate = validateIpRotateTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'ocid1.instance.oc1..abc',
      instanceName: 'tok-1',
      intervalSec: 30,
      ipVersion: 'ipv4',
      cidrRaw: '192.0.2.0/24',
      enableDnsSync: false,
      dnsRecord: '',
      dnsProxied: false
    }, { cfCanWriteDns: false, lang: 'zh-CN' })
    assert.equal(tooFastIpRotate.valid, false, 'intervalSec < 60 must be rejected for Workers Cron floor')
    assert.ok(tooFastIpRotate.errors.some(e => e.includes('60')))

    const badResize = validateResizeTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'inst-1',
      targetShape: 'VM.Standard.A1.Flex',
      targetOcpus: 0,
      targetMemoryGb: 24,
      intervalSec: 30
    }, 'zh-CN')
    assert.equal(badResize.valid, false)
    assert.ok(badResize.errors.length >= 2)
    assert.ok(badResize.errors.some(e => e.includes('60')))

    const okResize = validateResizeTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'inst-1',
      targetShape: 'VM.Standard.A1.Flex',
      targetOcpus: 4,
      targetMemoryGb: 24,
      intervalSec: 120,
      targetCount: 2
    }, 'zh-CN')
    assert.equal(okResize.valid, true)
  })

  it('extracts public NLB IP addresses safely from both object and string arrays (P1-2)', () => {
    assert.equal(
      formatNlbIpAddresses([
        { ipAddress: '10.0.0.5', isPublic: false, ipVersion: 'IPV4' },
        { ipAddress: '203.0.113.10', isPublic: true, ipVersion: 'IPV4' }
      ]),
      '203.0.113.10'
    )
    assert.equal(
      formatNlbIpAddresses([
        { ipAddress: '10.0.0.5', isPublic: false }
      ]),
      '10.0.0.5'
    )
    assert.equal(formatNlbIpAddresses(['198.51.100.8', '198.51.100.8']), '198.51.100.8')
    assert.equal(formatNlbIpAddresses([]), '')
    assert.ok(!formatNlbIpAddresses([{ ipAddress: '203.0.113.10', isPublic: true }]).includes('[object Object]'))
  })

  it('aligns IamSettingsDTO notificationRecipients contract and tracks overlay lock count (P0-3 / P2-1)', async () => {
    const sampleSettings: IamSettingsDTO = {
      supported: true,
      domainName: 'Default',
      passwordNeverExpires: true,
      notificationRecipients: ['ops@example.com']
    }
    assert.deepEqual(sampleSettings.notificationRecipients, ['ops@example.com'])

    const open = ref(true)
    const Harness = defineComponent({
      setup() {
        useOverlayStack({
          active: open,
          lockBackground: true,
          onEscape: () => { open.value = false }
        })
        return () => h('div')
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.mount(host as unknown as Element)
    await nextTick()
    assert.ok(overlayLockCount.value >= 1)
    open.value = false
    await nextTick()
    assert.equal(overlayLockCount.value, 0)
    app.unmount()
  })

  it('evaluates AMD 500Mbps NLB quota prerequisites and 422 error message', () => {
    const missingPerm = evaluateNlb500mGuard({
      enabled: false,
      existingNlbCount: 0,
      freeQuotaAvailable: true,
      instancePrivateIp: '10.0.0.10',
      subnetId: 'ocid1.subnet.oc1..s1'
    }, 'missing', 'zh-CN')
    assert.equal(missingPerm.permMissing, true)
    assert.equal(missingPerm.canEnableDirectly, false)
    assert.ok(missingPerm.lockReason.includes('NLB'))

    const quotaFull = evaluateNlb500mGuard({
      enabled: false,
      existingNlbCount: 1,
      freeQuotaAvailable: false,
      instancePrivateIp: '10.0.0.10',
      subnetId: 'ocid1.subnet.oc1..s1'
    }, 'ok', 'zh-CN')
    assert.equal(quotaFull.quotaExceeded, true)
    assert.equal(quotaFull.needsPaidConfirm, true)
    assert.equal(quotaFull.canEnableDirectly, false)
    assert.equal(quotaFull.chips.find(c => c.key === 'nlb-quota')?.status, 'warning')

    const ready = evaluateNlb500mGuard({
      enabled: false,
      existingNlbCount: 0,
      freeQuotaAvailable: true,
      instancePrivateIp: '10.0.0.10',
      subnetId: 'ocid1.subnet.oc1..s1'
    }, 'ok', 'en')
    assert.equal(ready.canEnableDirectly, true)
    assert.equal(ready.needsPaidConfirm, false)
    assert.ok(resolveSecurityErrorMessage('nlb_free_quota_exceeded'))
  })

  it('enforces safe Auto-Rescue defaults, instance-name confirmation, and strips stale cross-mode fields', () => {
    const def = createDefaultAutoRescueForm('ap-tokyo-1')
    assert.equal(def.keepBackupVolume, true)
    assert.equal(def.targetBootSizeGb, 47)
    assert.equal(def.authMode, 'random_password')

    const wrongName = validateAutoRescueForm({
      ...def,
      confirmInstanceName: 'wrong-name'
    }, 'tok-amd-1', 'zh-CN')
    assert.equal(wrongName.valid, false)
    assert.equal(wrongName.nameMatched, false)

    const validRandom = validateAutoRescueForm({
      ...def,
      sshPublicKey: 'ssh-ed25519 stale-should-be-stripped',
      confirmInstanceName: 'tok-amd-1'
    }, 'tok-amd-1', 'zh-CN')
    assert.equal(validRandom.valid, true)
    assert.equal(validRandom.nameMatched, true)
    assert.equal(validRandom.sanitizedPayload.keepBackupVolume, true)
    assert.equal('sshPublicKey' in validRandom.sanitizedPayload, false, 'Must strip stale sshPublicKey in random_password mode')

    const invalidSshKey = validateAutoRescueForm({
      ...def,
      authMode: 'ssh_key',
      sshPublicKey: 'not-a-valid-key',
      confirmInstanceName: 'tok-amd-1'
    }, 'tok-amd-1', 'zh-CN')
    assert.equal(invalidSshKey.valid, false)

    const validSshKey = validateAutoRescueForm({
      ...def,
      authMode: 'ssh_key',
      sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoKeyForTest user@example.com',
      confirmInstanceName: 'tok-amd-1'
    }, 'tok-amd-1', 'en')
    assert.equal(validSshKey.valid, true)
    assert.ok(validSshKey.sanitizedPayload.sshPublicKey?.startsWith('ssh-ed25519'))
  })

  it('guards Identity Domains tab when identity_domains permission is missing and validates recipient emails', () => {
    const locked = evaluateIdentityDomainsGuard({
      checkedAt: '2026-12-21T00:00:00Z',
      policy: 'ok',
      groups: ['CFOCI'],
      summary: { ok: 5, missing: 1, unknown: 0, checkedAt: '2026-12-21T00:00:00Z' },
      items: [
        {
          key: 'identity_domains',
          category: 'account',
          label: 'Identity Domains',
          status: 'missing',
          fix: ["Allow group 'CFOCI' to manage domains in tenancy"],
          needs: []
        }
      ]
    }, 'zh-CN')
    assert.equal(locked.locked, true)
    assert.equal(locked.status, 'missing')
    assert.ok(locked.fixStatements[0]?.includes('domains'))

    assert.equal(validateEmailToken('ops@example.com'), true)
    assert.equal(validateEmailToken('invalid-email'), false)

    const cfCrumb = resolveBreadcrumbs('/network', { tab: 'cloudflareDns' }, 'zh-CN')
    assert.deepEqual(cfCrumb.map(s => s.label), ['CFOCI', '网络与存储', 'Cloudflare DNS'])
  })

  it('translates all Wave 2 audit action keys in zh-CN and en without raw underscore leakage', async () => {
    const wave2AuditKeys = [
      'cf_config_update',
      'cf_dns_create',
      'cf_dns_update',
      'cf_dns_delete',
      'cf_dns_sync',
      'nlb_500m_enable',
      'nlb_500m_disable',
      'instance_auto_rescue',
      'iam_user_action',
      'iam_settings_update',
      'automation_task_create',
      'automation_task_update',
      'automation_task_delete',
      'automation_task_run',
      'hunt_batch_create',
      'vcn_delete',
      'subnet_delete',
      'security_list_rule_add',
      'security_list_rule_delete'
    ]

    setLocale('zh-CN')
    for (const key of wave2AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN audit key ${key} must not contain raw underscore`)
    }

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of wave2AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en audit key ${key} must not contain raw underscore`)
    }

    setLocale('zh-CN')
  })

  it('maps all BackupCounts camelCase, singular conflict, and snake_case entity keys without leaking raw keys', () => {
    const camelPluralKeys = [
      'accounts',
      'proxies',
      'notifyChannels',
      'automationTasks',
      'huntTasks',
      'capacityWatches',
      'sshConnections',
      'settings',
      'auditLogs'
    ]
    const camelSingularKeys = [
      'account',
      'proxy',
      'notifyChannel',
      'automationTask',
      'huntTask',
      'capacityWatch',
      'sshConnection',
      'setting'
    ]
    const legacySnakeKeys = [
      'notification_channels',
      'automation_tasks',
      'hunt_tasks',
      'capacity_watches',
      'ssh_connections',
      'audit_logs'
    ]

    for (const key of [...camelPluralKeys, ...camelSingularKeys, ...legacySnakeKeys]) {
      const zh = formatBackupEntityLabel(key, 'zh-CN')
      assert.notEqual(zh, key, `zh-CN backup entity key ${key} must not leak raw English key`)
      assert.ok(!/[a-z][A-Z]|_/.test(zh), `zh-CN label for ${key} should be localized, got ${zh}`)

      const en = formatBackupEntityLabel(key, 'en')
      assert.notEqual(en, key, `en backup entity key ${key} must be formatted`)
      assert.ok(!en.includes('_'), `en label for ${key} must not contain underscore, got ${en}`)
    }
  })

  it('normalizes structured BackupConflictItemDTO and legacy string conflicts cleanly without raw JSON', () => {
    const cOverwrite = normalizeBackupConflict(
      { entity: 'sshConnection', key: 'Backup Seed Host', action: 'overwrite' },
      'zh-CN'
    )
    assert.equal(cOverwrite.isStructured, true)
    assert.equal(cOverwrite.entityLabel, '历史 SSH 档案')
    assert.equal(cOverwrite.key, 'Backup Seed Host')
    assert.equal(cOverwrite.actionLabel, '覆盖')
    assert.equal(cOverwrite.tone, 'warning')

    const cReplace = normalizeBackupConflict(
      { entity: 'account', key: 'prod-jp (JP1)', action: 'replace' },
      'zh-CN'
    )
    assert.equal(cReplace.entityLabel, 'OCI 账号')
    assert.equal(cReplace.actionLabel, '替换')
    assert.equal(cReplace.tone, 'danger')

    const cSkip = normalizeBackupConflict(
      { entity: 'notifyChannel', key: 'ops-tg', action: 'skip' },
      'en'
    )
    assert.equal(cSkip.entityLabel, 'Notification Channel')
    assert.equal(cSkip.actionLabel, 'Skip')
    assert.equal(cSkip.tone, 'muted')

    const legacyStr = normalizeBackupConflict('legacy conflict text', 'zh-CN')
    assert.equal(legacyStr.isStructured, false)
    assert.equal(legacyStr.key, 'legacy conflict text')
    assert.equal(formatBackupConflictAction('overwrite', 'en').label, 'Overwrite')
  })
})

describe('Wave 4: WebAuthn Passkey, API/MCP/OAuth 2.1 Console, Sanitized Snippets & Audit i18n', () => {
  it('unwraps both { publicKey } wrapper and flat WebAuthn challenge options safely', () => {
    const wrapped = {
      publicKey: {
        challenge: 'demo-challenge-b64url',
        rpId: 'oci.example.com',
        userVerification: 'preferred'
      }
    }
    const unwrapped = unwrapWebAuthnOptions(wrapped)
    assert.equal(unwrapped.challenge, 'demo-challenge-b64url')
    assert.equal(unwrapped.rpId, 'oci.example.com')

    const flat = {
      challenge: 'flat-challenge-b64url',
      timeout: 60000
    }
    assert.deepEqual(unwrapWebAuthnOptions(flat), flat)
    assert.throws(() => unwrapWebAuthnOptions(null))
    assert.throws(() => unwrapWebAuthnOptions([]))
  })

  it('evaluates browser WebAuthn support and produces lock reasons for non-secure or unsupported browsers', () => {
    const insecure = isPasskeySupported({
      isSecureContext: false,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }, 'zh-CN')
    assert.equal(insecure.supported, false)
    assert.ok(insecure.reason.includes('HTTPS'))

    const noApi = isPasskeySupported({
      isSecureContext: true,
      PublicKeyCredential: undefined,
      credentials: null
    }, 'en')
    assert.equal(noApi.supported, false)
    assert.ok(noApi.reason.includes('PublicKeyCredential'))

    const ok = isPasskeySupported({
      isSecureContext: true,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }, 'zh-CN')
    assert.equal(ok.supported, true)
    assert.equal(ok.reason, '')

    const cancelled = mapPasskeyError({ name: 'NotAllowedError' }, 'ceremony', 'zh-CN')
    assert.equal(cancelled.cancelled, true)
    assert.ok(cancelled.message.includes('取消'))

    const dup = mapPasskeyError({ name: 'InvalidStateError' }, 'ceremony', 'en')
    assert.equal(dup.cancelled, false)
    assert.ok(dup.message.includes('already registered'))

    const originErr = mapPasskeyError({ name: 'SecurityError' }, 'ceremony', 'zh-CN')
    assert.equal(originErr.cancelled, false)
    assert.ok(originErr.message.includes('RP ID'))

    assert.equal(formatPasskeyTransport('internal', 'zh-CN'), '本机生物识别')
    assert.equal(formatPasskeyTransport('hybrid', 'en'), 'Hybrid')
    assert.equal(formatPasskeyTransport('usb', 'zh-CN'), 'USB 安全密钥')
  })

  it('validates API token issuance forms and partitions static vs oauth tokens accurately', () => {
    assert.equal(validateIssueTokenForm({ name: '   ', scope: 'read', accountIds: [], expiresInDays: 90 }, 'zh-CN').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'a'.repeat(65), scope: 'read', accountIds: [], expiresInDays: 90 }, 'en').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'IDE', scope: 'read', accountIds: [], expiresInDays: -1 }, 'zh-CN').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'IDE', scope: 'read', accountIds: [], expiresInDays: 3.5 }, 'en').valid, false)

    const valid = validateIssueTokenForm({
      name: '  Cursor IDE  ',
      scope: 'full',
      accountIds: ['acc-1', 'acc-1', 'acc-2'],
      expiresInDays: 90
    }, 'zh-CN')
    assert.equal(valid.valid, true)
    assert.deepEqual(valid.payload, {
      name: 'Cursor IDE',
      scope: 'full',
      accountIds: ['acc-1', 'acc-2'],
      expiresInDays: 90
    })

    const nowMs = Date.parse('2026-12-21T00:00:00Z')
    const sampleTokens = [
      {
        id: 't1', name: 'IDE', tokenPrefix: 'cfoci_abcd', kind: 'static' as const, scope: 'read' as const,
        accountIds: [], clientId: '', expiresAt: '2027-01-01T00:00:00Z', revokedAt: null,
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-12-01T00:00:00Z', active: true
      },
      {
        id: 't2', name: 'Expired Static', tokenPrefix: 'cfoci_efgh', kind: 'static' as const, scope: 'full' as const,
        accountIds: ['acc-1'], clientId: '', expiresAt: '2026-12-01T00:00:00Z', revokedAt: null,
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-11-01T00:00:00Z', active: false
      },
      {
        id: 't3', name: 'Claude Web', tokenPrefix: 'cfoci_oat1', kind: 'oauth' as const, scope: 'read' as const,
        accountIds: [], clientId: 'claude-web', expiresAt: null, revokedAt: null,
        lastUsedAt: '2026-12-20T12:00:00Z', lastUsedIp: '198.51.100.10', createdBy: 'admin', createdAt: '2026-12-10T00:00:00Z', active: true
      },
      {
        id: 't4', name: 'Revoked OAuth', tokenPrefix: 'cfoci_oat2', kind: 'oauth' as const, scope: 'full' as const,
        accountIds: [], clientId: 'gemini-web', expiresAt: null, revokedAt: '2026-12-19T00:00:00Z',
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-12-05T00:00:00Z', active: false
      }
    ]

    const part = partitionTokens(sampleTokens, nowMs)
    assert.equal(part.staticTokens.length, 2)
    assert.equal(part.oauthTokens.length, 2)
    assert.equal(part.activeStaticCount, 1)
    assert.equal(part.activeOauthCount, 1)
    assert.equal(part.activeTotalCount, 2)

    assert.equal(formatTokenStatus(sampleTokens[0]!, 'zh-CN', nowMs).key, 'active')
    assert.equal(formatTokenStatus(sampleTokens[1]!, 'zh-CN', nowMs).key, 'expired')
    assert.equal(formatTokenStatus(sampleTokens[3]!, 'en', nowMs).key, 'revoked')
  })

  it('generates strictly sanitized MCP / IDE / stdio / uTools / OpenAPI snippets and groups tools', () => {
    assert.equal(normalizeOriginForSnippet('https://oci.example.com/'), DEFAULT_EXAMPLE_ORIGIN)
    assert.equal(normalizeOriginForSnippet('invalid-url'), DEFAULT_EXAMPLE_ORIGIN)

    const httpJson = buildMcpHttpSnippet()
    assert.ok(httpJson.includes('https://oci.example.com/mcp'))
    assert.ok(httpJson.includes(DEMO_TOKEN_PLACEHOLDER))

    const stdioSingle = buildMcpStdioSingleSnippet()
    assert.ok(stdioSingle.includes('scripts/mcp-stdio-bridge.mjs'))
    assert.ok(stdioSingle.includes('CFOCI_URL'))
    assert.ok(stdioSingle.includes(DEMO_TOKEN_PLACEHOLDER))

    const stdioMulti = buildMcpStdioMultiSnippet()
    assert.ok(stdioMulti.includes('CFOCI_SITES'))
    assert.ok(stdioMulti.includes('oci-lab.example.com'))

    const utoolsJson = buildUtoolsConfigSnippet()
    assert.ok(utoolsJson.includes('/api/v1/me'))
    assert.ok(utoolsJson.includes('X-CFOCI-Token-Scope'))

    const curlText = buildOpenApiCurlSnippet()
    assert.ok(curlText.includes('/api/v1/openapi.json'))
    assert.ok(curlText.includes('X-API-Key'))

    const grouped = groupMcpTools([
      { name: 'cfoci_get_overview', scope: 'mcp:read', description: 'Overview' },
      { name: 'cfoci_instance_power_action', scope: 'mcp:full', description: 'Power' }
    ])
    assert.equal(grouped.readTools.length, 1)
    assert.equal(grouped.fullTools.length, 1)
  })

  it('translates all Wave 4 audit action keys, actor_kind labels, and 403 credential isolation message', async () => {
    const wave4AuditKeys = [
      'passkey_login',
      'passkey_register',
      'passkey_delete',
      'api_token_create',
      'api_token_revoke',
      'oauth_authorize',
      'oauth_token_issue',
      'oauth_token_revoke',
      'mcp_tool_call',
      'api_v1_write'
    ]

    setLocale('zh-CN')
    for (const key of wave4AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN Wave 4 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN Wave 4 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('api_token'), 'API 令牌')
    assert.equal(actorKindLabel('oauth'), 'OAuth 2.1')
    assert.equal(actorKindLabel('passkey'), 'Passkey')
    assert.ok(resolveSecurityErrorMessage('credential_modification_forbidden')?.includes('403'))

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of wave4AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en Wave 4 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en Wave 4 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('api_token'), 'API Token')
    assert.equal(actorKindLabel('oauth'), 'OAuth 2.1')
    assert.equal(actorKindLabel('passkey'), 'Passkey')
    assert.ok(resolveSecurityErrorMessage('credential_modification_forbidden')?.includes('403'))

    setLocale('zh-CN')
  })

  it('Wave 4 QA P1-1: translates all 20 backend Wave 4 audit actions + ip_task_run & structured details in zh-CN and en', async () => {
    const allWave4BackendAuditKeys = [
      // MCP 写工具（12 个）
      'mcp_sync_instances',
      'mcp_instance_power',
      'mcp_change_ip',
      'mcp_toggle_amd_500m',
      'mcp_create_hunt',
      'mcp_toggle_hunt',
      'mcp_create_ip_rotate',
      'mcp_toggle_ip_rotate',
      'mcp_cf_dns_sync',
      'mcp_cf_token_check',
      'mcp_terminate_instance',
      'mcp_notification_test',
      // OAuth 2.1（1 个新增）
      'oauth_token_refresh',
      // REST API v1（7 个 + ip_task_run / ip_task_start / hunt_start）
      'account_check',
      'instances_sync',
      'instance_action',
      'ip_task_create',
      'ip_task_pause',
      'ip_task_resume',
      'ip_task_start',
      'ip_task_run',
      'hunt_start',
      'notification_test'
    ]

    setLocale('zh-CN')
    for (const key of allWave4BackendAuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN audit key ${key} must not contain raw underscores, got ${label}`)
    }
    assert.equal(auditDetail('kind=static'), '类型：静态令牌')
    assert.equal(auditDetail('kind=oauth'), '类型：OAuth 2.1')
    assert.equal(auditDetail('rotated_from=tok12345 scope=full'), '轮换自：tok12345 · 作用域：完整权限 (full)')
    assert.equal(auditDetail('scope=read accounts=2'), '作用域：只读 (read) · 限定账号数：2')
    assert.equal(auditDetail('passkey_id=pk9988'), '密钥 ID：pk9988')
    assert.equal(auditDetail('action=run state=running attempts=1'), '动作：立即触发 · 状态：运行中 · 尝试次数：1')
    assert.ok(!auditDetail('rotated_from=tok12345 scope=full').includes('rotated_from'))

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of allWave4BackendAuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en audit key ${key} must not contain raw underscores, got ${label}`)
    }
    assert.equal(auditDetail('kind=static'), 'Kind: Static token')
    assert.equal(auditDetail('kind=oauth'), 'Kind: OAuth 2.1')
    assert.equal(auditDetail('rotated_from=tok12345 scope=full'), 'Rotated from: tok12345 · Scope: Full')
    assert.equal(auditDetail('scope=read accounts=2'), 'Scope: Read · Scoped accounts: 2')
    assert.ok(!auditDetail('rotated_from=tok12345 scope=full').includes('rotated_from'))

    setLocale('zh-CN')
  })

  it('Wave 4 QA P1-2: truncates overlong OAuth 2.1 client_id into head18…tail8 while keeping short IDs intact', () => {
    assert.equal(formatOAuthClientId(''), '')
    assert.equal(formatOAuthClientId(null), '')
    assert.equal(formatOAuthClientId('claude-web-client'), 'claude-web-client')
    const exact34 = 'c'.repeat(34)
    assert.equal(formatOAuthClientId(exact34), exact34)

    const longCid = 'cfoci_cid.eyJuYW1lIjoiUUEgTUNQIENsaWVudCIsInJlZGlyZWN0X3VyaXMiOlsiaHR0cDovLzEyNy4wLjAuMTo0MzEyMy9jYiJdfQ.AbCdEfGh1234zSKF2X'
    const formatted = formatOAuthClientId(longCid)
    assert.equal(formatted, `${longCid.slice(0, 18)}…${longCid.slice(-8)}`)
    assert.equal(formatted.length, 27)
    assert.ok(formatted.startsWith('cfoci_cid.eyJuYW1l'))
    assert.ok(formatted.endsWith('34zSKF2X'))
  })

  it('Wave 4 QA P2-2: blocks bare IP hostnames (127.0.0.1 / ::1) for WebAuthn Passkey while allowing localhost & HTTPS domains', () => {
    assert.equal(isBareIpHostname('127.0.0.1'), true)
    assert.equal(isBareIpHostname('198.51.100.10'), true)
    assert.equal(isBareIpHostname('::1'), true)
    assert.equal(isBareIpHostname('[::1]'), true)
    assert.equal(isBareIpHostname('localhost'), false)
    assert.equal(isBareIpHostname('oci.example.com'), false)

    const baseEnv = {
      isSecureContext: true,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }

    const localhostOk = isPasskeySupported({ ...baseEnv, hostname: 'localhost', port: '18094' }, 'zh-CN')
    assert.equal(localhostOk.supported, true)
    assert.equal(localhostOk.code, 'ok')

    const httpsDomainOk = isPasskeySupported({ ...baseEnv, hostname: 'oci.example.com', port: '' }, 'en')
    assert.equal(httpsDomainOk.supported, true)
    assert.equal(httpsDomainOk.code, 'ok')

    const loopbackIPv4 = isPasskeySupported({ ...baseEnv, hostname: '127.0.0.1', port: '18094' }, 'zh-CN')
    assert.equal(loopbackIPv4.supported, false)
    assert.equal(loopbackIPv4.code, 'bare_ip')
    assert.ok(loopbackIPv4.reason.includes('http://localhost:18094'))
    assert.ok(loopbackIPv4.reason.includes('WebAuthn'))

    const loopbackIPv6 = isPasskeySupported({ ...baseEnv, hostname: '[::1]', port: '8080' }, 'en')
    assert.equal(loopbackIPv6.supported, false)
    assert.equal(loopbackIPv6.code, 'bare_ip')
    assert.ok(loopbackIPv6.reason.includes('http://localhost:8080'))
  })
})

describe('Wave 3: Cloud Shell/Console Rescue, Traffic, TG Bot Webhook, Encrypted Backup & Audit i18n', () => {
  it('builds regional Cloud Shell targets and resolves serial SSH & VNC tunnel commands', () => {
    assert.equal(
      buildCloudShellUrl('ap-tokyo-1'),
      'https://cloud.oracle.com/?region=ap-tokyo-1&cloudshell=true'
    )
    assert.equal(
      buildCloudShellUrl(''),
      'https://cloud.oracle.com/?cloudshell=true'
    )

    const targets = buildAccountCloudShellTargets([
      { id: 'a1', code: 'TOK', alias: 'Tokyo Main', colorIndex: 1, status: 'ok', regions: ['ap-tokyo-1', 'ap-osaka-1', 'ap-tokyo-1'] },
      { id: 'a2', code: 'OFF', alias: 'Disabled', colorIndex: 2, status: 'disabled', regions: ['us-phoenix-1'] }
    ])
    assert.equal(targets.length, 2)
    assert.equal(targets[0]?.region, 'ap-tokyo-1')
    assert.equal(targets[0]?.url, 'https://cloud.oracle.com/?region=ap-tokyo-1&cloudshell=true')
    assert.equal(targets[1]?.region, 'ap-osaka-1')

    const cmds = resolveConsoleCommands({
      serialConsoleCommand: 'ssh -o ProxyCommand=... ocid1.instance.demo',
      vncConsoleCommand: 'ssh -o ProxyCommand=... -N -L localhost:5900:ocid1.instance.demo:5900 ocid1.instance.demo'
    })
    assert.ok(cmds.serialCommand.startsWith('ssh -o ProxyCommand='))
    assert.ok(cmds.vncCommand.includes('localhost:5900'))

    const fallbackCmds = resolveConsoleCommands({
      connectionString: 'ssh serial-fallback',
      vncConnectionString: 'ssh vnc-fallback'
    })
    assert.equal(fallbackCmds.serialCommand, 'ssh serial-fallback')
    assert.equal(fallbackCmds.vncCommand, 'ssh vnc-fallback')
    assert.deepEqual(resolveConsoleCommands(null), { serialCommand: '', vncCommand: '' })
  })

  it('handles traffic granularity recommendations, bytes/bps formatting, and 10TB free quota calculation', () => {
    assert.equal(recommendedGranularityForWindow('1h'), '1m')
    assert.equal(recommendedGranularityForWindow('6h'), '5m')
    assert.equal(recommendedGranularityForWindow('24h'), '1h')
    assert.equal(recommendedGranularityForWindow('7d'), '1h')
    assert.equal(recommendedGranularityForWindow('30d'), '1d')

    assert.equal(formatTrafficBytes(0), '0 B')
    assert.equal(formatTrafficBytes(1024 ** 3), '1 GB')
    assert.equal(formatTrafficBytes(OCI_FREE_EGRESS_BYTES), '10 TB')
    assert.equal(formatTrafficBps(0), '0 bps')
    assert.equal(formatTrafficBps(12_500_000), '12.5 Mbps')

    assert.equal(computeFreeQuotaPercent(0), 0)
    assert.equal(computeFreeQuotaPercent(OCI_FREE_EGRESS_BYTES / 2), 50)
    assert.equal(computeFreeQuotaPercent(OCI_FREE_EGRESS_BYTES * 2), 100)

    assert.match(formatTrafficTimestamp('2026-12-21T08:30:00Z', '1d'), /^\d{2}-\d{2}$/)
    assert.match(formatTrafficTimestamp('2026-12-21T08:30:00Z', '1m'), /^\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('validates Workers-native Telegram Bot Webhook config, random secret generator, and chatIds chips', () => {
    assert.deepEqual(parseTgChatIds('123456789, -1001987654321\n123456789'), ['123456789', '-1001987654321'])
    assert.equal(validateChatIdToken('-1001987654321'), true)
    assert.equal(validateChatIdToken('not_a_chat_id'), false)

    const secret = generateWebhookSecret(32)
    assert.equal(secret.length, 32)
    assert.match(secret, /^[A-Za-z0-9_-]{32}$/)

    assert.equal(buildTgWebhookUrl('https://oci.example.com/'), 'https://oci.example.com/api/tgbot/webhook')

    // Missing token when enabling without stored token
    assert.ok(validateTgBotForm({
      enabled: true, botToken: '', webhookSecret: '',
      chatIdsText: '123456789', dailyReportEnabled: false,
      dailyReportHour: 9, dailyReportTimezone: 'Asia/Shanghai'
    }, { hasExistingToken: false, lang: 'zh-CN' }).length > 0)

    // Missing chatIds when enabling
    assert.ok(validateTgBotForm({
      enabled: true, botToken: 'demo_token_placeholder', webhookSecret: '',
      chatIdsText: '', dailyReportEnabled: false,
      dailyReportHour: 9, dailyReportTimezone: 'Asia/Shanghai'
    }, { hasExistingToken: false, lang: 'zh-CN' }).length > 0)

    // Invalid webhook secret characters rejected
    assert.ok(validateTgBotForm({
      enabled: true, botToken: '', webhookSecret: 'bad secret with spaces!',
      chatIdsText: '123456789', dailyReportEnabled: false,
      dailyReportHour: 9, dailyReportTimezone: 'Asia/Shanghai'
    }, { hasExistingToken: true, lang: 'en' }).includes('Webhook Secret'))

    // Valid Webhook config with daily report
    assert.equal(validateTgBotForm({
      enabled: true, botToken: '', webhookSecret: secret,
      chatIdsText: '123456789,-1001987654321', dailyReportEnabled: true,
      dailyReportHour: 20, dailyReportTimezone: 'Asia/Shanghai'
    }, { hasExistingToken: true, lang: 'zh-CN' }), '')

    // Invalid daily report hour rejected
    assert.ok(validateTgBotForm({
      enabled: false, botToken: '', webhookSecret: '',
      chatIdsText: '', dailyReportEnabled: true,
      dailyReportHour: 25, dailyReportTimezone: 'Asia/Shanghai'
    }, { hasExistingToken: false, lang: 'zh-CN' }).length > 0)
  })

  it('enforces >=12 char backup passphrase and strict two-phase dry-run -> RESTORE gate', () => {
    assert.equal(BACKUP_MIN_PASSPHRASE_LEN, 12)
    assert.equal(evaluatePassphraseStrength('short123').valid, false)
    assert.equal(evaluatePassphraseStrength('short123').level, 'too-short')

    const strong = evaluatePassphraseStrength('DemoBackup#2026!Safe')
    assert.equal(strong.valid, true)
    assert.equal(strong.level, 'strong')
    assert.equal(strong.score, 4)

    assert.equal(formatBackupFilename(new Date(2026, 11, 21)), 'cfoci-backup-2026-12-21.enc.json')
    assert.equal(parseBackupJsonText('{"version":"1"}').ok, true)
    assert.equal(parseBackupJsonText('[1,2,3]').ok, false)
    assert.equal(parseBackupJsonText('{bad').ok, false)

    // Blocked before dry-run
    assert.equal(evaluateBackupRestoreGate({
      dryRun: null, mode: 'merge', acknowledged: true, confirmPhrase: BACKUP_RESTORE_PHRASE, lang: 'zh-CN'
    }).allowed, false)

    const okDryRun = {
      ok: true,
      version: '1',
      exportedAt: '2026-12-21T00:00:00Z',
      mode: 'merge' as const,
      counts: { accounts: 2, ssh_connections: 3 },
      conflicts: [],
      warnings: []
    }

    // Blocked when mode mismatches dry-run
    assert.equal(evaluateBackupRestoreGate({
      dryRun: okDryRun, mode: 'replace', acknowledged: true, confirmPhrase: BACKUP_RESTORE_PHRASE, lang: 'zh-CN'
    }).allowed, false)

    // Blocked when RESTORE phrase mismatches
    assert.equal(evaluateBackupRestoreGate({
      dryRun: okDryRun, mode: 'merge', acknowledged: true, confirmPhrase: 'restore', lang: 'zh-CN'
    }).allowed, false)

    // Blocked when checkbox unacknowledged
    assert.equal(evaluateBackupRestoreGate({
      dryRun: okDryRun, mode: 'merge', acknowledged: false, confirmPhrase: BACKUP_RESTORE_PHRASE, lang: 'zh-CN'
    }).allowed, false)

    // Allowed when all two-phase gates satisfied
    assert.equal(evaluateBackupRestoreGate({
      dryRun: okDryRun, mode: 'merge', acknowledged: true, confirmPhrase: BACKUP_RESTORE_PHRASE, lang: 'en'
    }).allowed, true)
  })

  it('translates all Wave 3 audit action keys and actor_kind=tgbot in zh-CN and en', async () => {
    const wave3AuditKeys = [
      'terminal_config_update',
      'ssh_conn_create',
      'ssh_conn_update',
      'ssh_conn_delete',
      'ssh_session_open',
      'sftp_write',
      'sftp_mkdir',
      'sftp_rename',
      'sftp_delete',
      'sftp_upload',
      'vnc_console_create',
      'vnc_console_delete',
      'vnc_session_open',
      'tgbot_config_update',
      'tgbot_daily_report',
      'backup_export',
      'backup_import'
    ]

    setLocale('zh-CN')
    for (const key of wave3AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN Wave 3 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN Wave 3 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('tgbot'), 'Telegram Bot')

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of wave3AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en Wave 3 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en Wave 3 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('tgbot'), 'Telegram Bot')

    setLocale('zh-CN')
  })

  it('maps all BackupCounts camelCase, singular conflict, and snake_case entity keys without leaking raw keys', () => {
    const camelPluralKeys = [
      'accounts',
      'proxies',
      'notifyChannels',
      'automationTasks',
      'huntTasks',
      'capacityWatches',
      'sshConnections',
      'settings',
      'auditLogs'
    ]
    const camelSingularKeys = [
      'account',
      'proxy',
      'notifyChannel',
      'automationTask',
      'huntTask',
      'capacityWatch',
      'sshConnection',
      'setting'
    ]
    const legacySnakeKeys = [
      'notification_channels',
      'automation_tasks',
      'hunt_tasks',
      'capacity_watches',
      'ssh_connections',
      'audit_logs'
    ]

    for (const key of [...camelPluralKeys, ...camelSingularKeys, ...legacySnakeKeys]) {
      const zh = formatBackupEntityLabel(key, 'zh-CN')
      assert.notEqual(zh, key, `zh-CN backup entity key ${key} must not leak raw English key`)
      assert.ok(!/[a-z][A-Z]|_/.test(zh), `zh-CN label for ${key} should be localized, got ${zh}`)

      const en = formatBackupEntityLabel(key, 'en')
      assert.notEqual(en, key, `en backup entity key ${key} must be formatted`)
      assert.ok(!en.includes('_'), `en label for ${key} must not contain underscore, got ${en}`)
    }
  })

  it('normalizes structured BackupConflictItemDTO and legacy string conflicts cleanly without raw JSON', () => {
    const cOverwrite = normalizeBackupConflict(
      { entity: 'sshConnection', key: 'Backup Seed Host', action: 'overwrite' },
      'zh-CN'
    )
    assert.equal(cOverwrite.isStructured, true)
    assert.equal(cOverwrite.entityLabel, '历史 SSH 档案')
    assert.equal(cOverwrite.key, 'Backup Seed Host')
    assert.equal(cOverwrite.actionLabel, '覆盖')
    assert.equal(cOverwrite.tone, 'warning')

    const cReplace = normalizeBackupConflict(
      { entity: 'account', key: 'prod-jp (JP1)', action: 'replace' },
      'zh-CN'
    )
    assert.equal(cReplace.entityLabel, 'OCI 账号')
    assert.equal(cReplace.actionLabel, '替换')
    assert.equal(cReplace.tone, 'danger')

    const cSkip = normalizeBackupConflict(
      { entity: 'notifyChannel', key: 'ops-tg', action: 'skip' },
      'en'
    )
    assert.equal(cSkip.entityLabel, 'Notification Channel')
    assert.equal(cSkip.actionLabel, 'Skip')
    assert.equal(cSkip.tone, 'muted')

    const legacyStr = normalizeBackupConflict('legacy conflict text', 'zh-CN')
    assert.equal(legacyStr.isStructured, false)
    assert.equal(legacyStr.key, 'legacy conflict text')
    assert.equal(formatBackupConflictAction('overwrite', 'en').label, 'Overwrite')
  })
})

describe('Wave 4: WebAuthn Passkey, API/MCP/OAuth 2.1 Console, Sanitized Snippets & Audit i18n', () => {
  it('unwraps both { publicKey } wrapper and flat WebAuthn challenge options safely', () => {
    const wrapped = {
      publicKey: {
        challenge: 'demo-challenge-b64url',
        rpId: 'oci.example.com',
        userVerification: 'preferred'
      }
    }
    const unwrapped = unwrapWebAuthnOptions(wrapped)
    assert.equal(unwrapped.challenge, 'demo-challenge-b64url')
    assert.equal(unwrapped.rpId, 'oci.example.com')

    const flat = {
      challenge: 'flat-challenge-b64url',
      timeout: 60000
    }
    assert.deepEqual(unwrapWebAuthnOptions(flat), flat)
    assert.throws(() => unwrapWebAuthnOptions(null))
    assert.throws(() => unwrapWebAuthnOptions([]))
  })

  it('evaluates browser WebAuthn support and produces lock reasons for non-secure or unsupported browsers', () => {
    const insecure = isPasskeySupported({
      isSecureContext: false,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }, 'zh-CN')
    assert.equal(insecure.supported, false)
    assert.ok(insecure.reason.includes('HTTPS'))

    const noApi = isPasskeySupported({
      isSecureContext: true,
      PublicKeyCredential: undefined,
      credentials: null
    }, 'en')
    assert.equal(noApi.supported, false)
    assert.ok(noApi.reason.includes('PublicKeyCredential'))

    const ok = isPasskeySupported({
      isSecureContext: true,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }, 'zh-CN')
    assert.equal(ok.supported, true)
    assert.equal(ok.reason, '')

    const cancelled = mapPasskeyError({ name: 'NotAllowedError' }, 'ceremony', 'zh-CN')
    assert.equal(cancelled.cancelled, true)
    assert.ok(cancelled.message.includes('取消'))

    const dup = mapPasskeyError({ name: 'InvalidStateError' }, 'ceremony', 'en')
    assert.equal(dup.cancelled, false)
    assert.ok(dup.message.includes('already registered'))

    const originErr = mapPasskeyError({ name: 'SecurityError' }, 'ceremony', 'zh-CN')
    assert.equal(originErr.cancelled, false)
    assert.ok(originErr.message.includes('RP ID'))

    assert.equal(formatPasskeyTransport('internal', 'zh-CN'), '本机生物识别')
    assert.equal(formatPasskeyTransport('hybrid', 'en'), 'Hybrid')
    assert.equal(formatPasskeyTransport('usb', 'zh-CN'), 'USB 安全密钥')
  })

  it('validates API token issuance forms and partitions static vs oauth tokens accurately', () => {
    assert.equal(validateIssueTokenForm({ name: '   ', scope: 'read', accountIds: [], expiresInDays: 90 }, 'zh-CN').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'a'.repeat(65), scope: 'read', accountIds: [], expiresInDays: 90 }, 'en').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'IDE', scope: 'read', accountIds: [], expiresInDays: -1 }, 'zh-CN').valid, false)
    assert.equal(validateIssueTokenForm({ name: 'IDE', scope: 'read', accountIds: [], expiresInDays: 3.5 }, 'en').valid, false)

    const valid = validateIssueTokenForm({
      name: '  Cursor IDE  ',
      scope: 'full',
      accountIds: ['acc-1', 'acc-1', 'acc-2'],
      expiresInDays: 90
    }, 'zh-CN')
    assert.equal(valid.valid, true)
    assert.deepEqual(valid.payload, {
      name: 'Cursor IDE',
      scope: 'full',
      accountIds: ['acc-1', 'acc-2'],
      expiresInDays: 90
    })

    const nowMs = Date.parse('2026-12-21T00:00:00Z')
    const sampleTokens = [
      {
        id: 't1', name: 'IDE', tokenPrefix: 'cfoci_abcd', kind: 'static' as const, scope: 'read' as const,
        accountIds: [], clientId: '', expiresAt: '2027-01-01T00:00:00Z', revokedAt: null,
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-12-01T00:00:00Z', active: true
      },
      {
        id: 't2', name: 'Expired Static', tokenPrefix: 'cfoci_efgh', kind: 'static' as const, scope: 'full' as const,
        accountIds: ['acc-1'], clientId: '', expiresAt: '2026-12-01T00:00:00Z', revokedAt: null,
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-11-01T00:00:00Z', active: false
      },
      {
        id: 't3', name: 'Claude Web', tokenPrefix: 'cfoci_oat1', kind: 'oauth' as const, scope: 'read' as const,
        accountIds: [], clientId: 'claude-web', expiresAt: null, revokedAt: null,
        lastUsedAt: '2026-12-20T12:00:00Z', lastUsedIp: '198.51.100.10', createdBy: 'admin', createdAt: '2026-12-10T00:00:00Z', active: true
      },
      {
        id: 't4', name: 'Revoked OAuth', tokenPrefix: 'cfoci_oat2', kind: 'oauth' as const, scope: 'full' as const,
        accountIds: [], clientId: 'gemini-web', expiresAt: null, revokedAt: '2026-12-19T00:00:00Z',
        lastUsedAt: null, lastUsedIp: '', createdBy: 'admin', createdAt: '2026-12-05T00:00:00Z', active: false
      }
    ]

    const part = partitionTokens(sampleTokens, nowMs)
    assert.equal(part.staticTokens.length, 2)
    assert.equal(part.oauthTokens.length, 2)
    assert.equal(part.activeStaticCount, 1)
    assert.equal(part.activeOauthCount, 1)
    assert.equal(part.activeTotalCount, 2)

    assert.equal(formatTokenStatus(sampleTokens[0]!, 'zh-CN', nowMs).key, 'active')
    assert.equal(formatTokenStatus(sampleTokens[1]!, 'zh-CN', nowMs).key, 'expired')
    assert.equal(formatTokenStatus(sampleTokens[3]!, 'en', nowMs).key, 'revoked')
  })

  it('generates strictly sanitized MCP / IDE / stdio / uTools / OpenAPI snippets and groups tools', () => {
    assert.equal(normalizeOriginForSnippet('https://oci.example.com/'), DEFAULT_EXAMPLE_ORIGIN)
    assert.equal(normalizeOriginForSnippet('invalid-url'), DEFAULT_EXAMPLE_ORIGIN)

    const httpJson = buildMcpHttpSnippet()
    assert.ok(httpJson.includes('https://oci.example.com/mcp'))
    assert.ok(httpJson.includes(DEMO_TOKEN_PLACEHOLDER))

    const stdioSingle = buildMcpStdioSingleSnippet()
    assert.ok(stdioSingle.includes('scripts/mcp-stdio-bridge.mjs'))
    assert.ok(stdioSingle.includes('CFOCI_URL'))
    assert.ok(stdioSingle.includes(DEMO_TOKEN_PLACEHOLDER))

    const stdioMulti = buildMcpStdioMultiSnippet()
    assert.ok(stdioMulti.includes('CFOCI_SITES'))
    assert.ok(stdioMulti.includes('oci-lab.example.com'))

    const utoolsJson = buildUtoolsConfigSnippet()
    assert.ok(utoolsJson.includes('/api/v1/me'))
    assert.ok(utoolsJson.includes('X-CFOCI-Token-Scope'))

    const curlText = buildOpenApiCurlSnippet()
    assert.ok(curlText.includes('/api/v1/openapi.json'))
    assert.ok(curlText.includes('X-API-Key'))

    const grouped = groupMcpTools([
      { name: 'cfoci_get_overview', scope: 'mcp:read', description: 'Overview' },
      { name: 'cfoci_instance_power_action', scope: 'mcp:full', description: 'Power' }
    ])
    assert.equal(grouped.readTools.length, 1)
    assert.equal(grouped.fullTools.length, 1)
  })

  it('translates all Wave 4 audit action keys, actor_kind labels, and 403 credential isolation message', async () => {
    const wave4AuditKeys = [
      'passkey_login',
      'passkey_register',
      'passkey_delete',
      'api_token_create',
      'api_token_revoke',
      'oauth_authorize',
      'oauth_token_issue',
      'oauth_token_revoke',
      'mcp_tool_call',
      'api_v1_write'
    ]

    setLocale('zh-CN')
    for (const key of wave4AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN Wave 4 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN Wave 4 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('api_token'), 'API 令牌')
    assert.equal(actorKindLabel('oauth'), 'OAuth 2.1')
    assert.equal(actorKindLabel('passkey'), 'Passkey')
    assert.ok(resolveSecurityErrorMessage('credential_modification_forbidden')?.includes('403'))

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of wave4AuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en Wave 4 audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en Wave 4 audit key ${key} must not leak raw underscore`)
    }
    assert.equal(actorKindLabel('api_token'), 'API Token')
    assert.equal(actorKindLabel('oauth'), 'OAuth 2.1')
    assert.equal(actorKindLabel('passkey'), 'Passkey')
    assert.ok(resolveSecurityErrorMessage('credential_modification_forbidden')?.includes('403'))

    setLocale('zh-CN')
  })

  it('Wave 4 QA P1-1: translates all 20 backend Wave 4 audit actions + ip_task_run & structured details in zh-CN and en', async () => {
    const allWave4BackendAuditKeys = [
      // MCP 写工具（12 个）
      'mcp_sync_instances',
      'mcp_instance_power',
      'mcp_change_ip',
      'mcp_toggle_amd_500m',
      'mcp_create_hunt',
      'mcp_toggle_hunt',
      'mcp_create_ip_rotate',
      'mcp_toggle_ip_rotate',
      'mcp_cf_dns_sync',
      'mcp_cf_token_check',
      'mcp_terminate_instance',
      'mcp_notification_test',
      // OAuth 2.1（1 个新增）
      'oauth_token_refresh',
      // REST API v1（7 个 + ip_task_run / ip_task_start / hunt_start）
      'account_check',
      'instances_sync',
      'instance_action',
      'ip_task_create',
      'ip_task_pause',
      'ip_task_resume',
      'ip_task_start',
      'ip_task_run',
      'hunt_start',
      'notification_test'
    ]

    setLocale('zh-CN')
    for (const key of allWave4BackendAuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `zh-CN audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `zh-CN audit key ${key} must not contain raw underscores, got ${label}`)
    }
    assert.equal(auditDetail('kind=static'), '类型：静态令牌')
    assert.equal(auditDetail('kind=oauth'), '类型：OAuth 2.1')
    assert.equal(auditDetail('rotated_from=tok12345 scope=full'), '轮换自：tok12345 · 作用域：完整权限 (full)')
    assert.equal(auditDetail('scope=read accounts=2'), '作用域：只读 (read) · 限定账号数：2')
    assert.equal(auditDetail('passkey_id=pk9988'), '密钥 ID：pk9988')
    assert.equal(auditDetail('action=run state=running attempts=1'), '动作：立即触发 · 状态：运行中 · 尝试次数：1')
    assert.ok(!auditDetail('rotated_from=tok12345 scope=full').includes('rotated_from'))

    setLocale('en')
    await new Promise(resolve => setTimeout(resolve, 20))
    for (const key of allWave4BackendAuditKeys) {
      const label = actionLabel(key)
      assert.notEqual(label, key, `en audit key ${key} must be translated`)
      assert.ok(!label.includes('_'), `en audit key ${key} must not contain raw underscores, got ${label}`)
    }
    assert.equal(auditDetail('kind=static'), 'Kind: Static token')
    assert.equal(auditDetail('kind=oauth'), 'Kind: OAuth 2.1')
    assert.equal(auditDetail('rotated_from=tok12345 scope=full'), 'Rotated from: tok12345 · Scope: Full')
    assert.equal(auditDetail('scope=read accounts=2'), 'Scope: Read · Scoped accounts: 2')
    assert.ok(!auditDetail('rotated_from=tok12345 scope=full').includes('rotated_from'))

    setLocale('zh-CN')
  })

  it('Wave 4 QA P1-2: truncates overlong OAuth 2.1 client_id into head18…tail8 while keeping short IDs intact', () => {
    assert.equal(formatOAuthClientId(''), '')
    assert.equal(formatOAuthClientId(null), '')
    assert.equal(formatOAuthClientId('claude-web-client'), 'claude-web-client')
    const exact34 = 'c'.repeat(34)
    assert.equal(formatOAuthClientId(exact34), exact34)

    const longCid = 'cfoci_cid.eyJuYW1lIjoiUUEgTUNQIENsaWVudCIsInJlZGlyZWN0X3VyaXMiOlsiaHR0cDovLzEyNy4wLjAuMTo0MzEyMy9jYiJdfQ.AbCdEfGh1234zSKF2X'
    const formatted = formatOAuthClientId(longCid)
    assert.equal(formatted, `${longCid.slice(0, 18)}…${longCid.slice(-8)}`)
    assert.equal(formatted.length, 27)
    assert.ok(formatted.startsWith('cfoci_cid.eyJuYW1l'))
    assert.ok(formatted.endsWith('34zSKF2X'))
  })

  it('Wave 4 QA P2-2: blocks bare IP hostnames (127.0.0.1 / ::1) for WebAuthn Passkey while allowing localhost & HTTPS domains', () => {
    assert.equal(isBareIpHostname('127.0.0.1'), true)
    assert.equal(isBareIpHostname('198.51.100.10'), true)
    assert.equal(isBareIpHostname('::1'), true)
    assert.equal(isBareIpHostname('[::1]'), true)
    assert.equal(isBareIpHostname('localhost'), false)
    assert.equal(isBareIpHostname('oci.example.com'), false)

    const baseEnv = {
      isSecureContext: true,
      PublicKeyCredential: function PublicKeyCredential() {},
      credentials: { create: () => {}, get: () => {} }
    }

    const localhostOk = isPasskeySupported({ ...baseEnv, hostname: 'localhost', port: '18094' }, 'zh-CN')
    assert.equal(localhostOk.supported, true)
    assert.equal(localhostOk.code, 'ok')

    const httpsDomainOk = isPasskeySupported({ ...baseEnv, hostname: 'oci.example.com', port: '' }, 'en')
    assert.equal(httpsDomainOk.supported, true)
    assert.equal(httpsDomainOk.code, 'ok')

    const loopbackIPv4 = isPasskeySupported({ ...baseEnv, hostname: '127.0.0.1', port: '18094' }, 'zh-CN')
    assert.equal(loopbackIPv4.supported, false)
    assert.equal(loopbackIPv4.code, 'bare_ip')
    assert.ok(loopbackIPv4.reason.includes('http://localhost:18094'))
    assert.ok(loopbackIPv4.reason.includes('WebAuthn'))

    const loopbackIPv6 = isPasskeySupported({ ...baseEnv, hostname: '[::1]', port: '8080' }, 'en')
    assert.equal(loopbackIPv6.supported, false)
    assert.equal(loopbackIPv6.code, 'bare_ip')
    assert.ok(loopbackIPv6.reason.includes('http://localhost:8080'))
  })
})

describe('Wave 5: Full-site dependency locking, collapsible gates & impeccable polish', () => {
  it('evaluates Telegram Bot strong dependency gates (including Register Webhook) consistently with Workers backend', () => {
    // 1. 无 Token 且无白名单 → 全部锁定（含注册 Webhook）
    const emptyGuard = evaluateTgBotGuards(
      { botToken: '', chatIdsText: '', dailyReportEnabled: false },
      { hasBotToken: false, chatIds: [] },
      'zh-CN'
    )
    assert.equal(emptyGuard.canEnableBot, false)
    assert.equal(emptyGuard.canRegisterWebhook, false)
    assert.equal(emptyGuard.canConfigureDailyReport, false)
    assert.equal(emptyGuard.canTestSend, false)
    assert.equal(emptyGuard.canRunDailyReportNow, false)
    assert.ok(emptyGuard.enableLockReason.includes('Bot Token'))
    assert.ok(emptyGuard.registerWebhookLockReason.includes('Webhook'))
    assert.ok(emptyGuard.dailyReportLockReason.includes('Chat ID'))

    // 2. 有草稿 Token 但无白名单 → 仍锁定双向控制、注册 Webhook 与日报
    const tokenOnly = evaluateTgBotGuards(
      { botToken: 'demo_token_placeholder', chatIdsText: '', dailyReportEnabled: false },
      { hasBotToken: false, chatIds: [] },
      'zh-CN'
    )
    assert.equal(tokenOnly.canEnableBot, false)
    assert.equal(tokenOnly.canRegisterWebhook, false)
    assert.equal(tokenOnly.canConfigureDailyReport, false)
    assert.ok(tokenOnly.enableLockReason.includes('Chat ID'))

    // 3. 草稿 Token + 合法白名单（未落库）→ 允许在表单勾选启用与配置日报，但注册 Webhook / 测试 / 立即日报需保存后解锁
    const draftReady = evaluateTgBotGuards(
      { botToken: 'demo_token_placeholder', chatIdsText: '12345678', dailyReportEnabled: true },
      { hasBotToken: false, chatIds: [] },
      'en'
    )
    assert.equal(draftReady.canEnableBot, true)
    assert.equal(draftReady.canRegisterWebhook, false)
    assert.equal(draftReady.canConfigureDailyReport, true)
    assert.equal(draftReady.canTestSend, false)
    assert.equal(draftReady.canRunDailyReportNow, false)

    // 4. 非法 Chat ID 阻断解锁
    const badChat = evaluateTgBotGuards(
      { botToken: 'demo_token_placeholder', chatIdsText: 'abc', dailyReportEnabled: false },
      { hasBotToken: true, chatIds: [] },
      'zh-CN'
    )
    assert.equal(badChat.canEnableBot, false)
    assert.equal(badChat.canRegisterWebhook, false)
    assert.equal(badChat.canConfigureDailyReport, false)

    // 5. 已保存 Token + 已保存白名单 → 全链路解锁（含注册 Webhook）
    const savedReady = evaluateTgBotGuards(
      { botToken: '', chatIdsText: '12345678', dailyReportEnabled: true },
      { hasBotToken: true, chatIds: ['12345678'] },
      'zh-CN'
    )
    assert.equal(savedReady.canEnableBot, true)
    assert.equal(savedReady.canRegisterWebhook, true)
    assert.equal(savedReady.canConfigureDailyReport, true)
    assert.equal(savedReady.canTestSend, true)
    assert.equal(savedReady.canRunDailyReportNow, true)
  })

  it('enforces Passkey CollapsibleSection gate on bare IP when unbound, while allowing expand for historical keys', async () => {
    const bareIpSupport = isPasskeySupported(
      {
        isSecureContext: true,
        hostname: '127.0.0.1',
        port: '18095',
        PublicKeyCredential: function PublicKeyCredential() {},
        credentials: { create: () => {}, get: () => {} }
      },
      'zh-CN'
    )
    const unboundGate = evaluatePasskeySectionGate(bareIpSupport, 0)
    assert.equal(unboundGate.sectionLocked, true)
    assert.equal(unboundGate.enrollLocked, true)
    assert.ok(unboundGate.sectionLockReason.includes('http://localhost:18095'))

    // 已有历史绑定时：允许展开只读查看与吊销防自锁，仅锁定新增绑定
    const boundGate = evaluatePasskeySectionGate(bareIpSupport, 2)
    assert.equal(boundGate.sectionLocked, false)
    assert.equal(boundGate.enrollLocked, true)

    // 验证 CollapsibleSection 在 locked=true 时阻止展开
    const host = new FakeElement('div')
    const app = createApp(defineComponent({
      render: () => h(CollapsibleSection, {
        id: 'test-passkey-gate',
        title: 'WebAuthn Passkey',
        locked: unboundGate.sectionLocked,
        lockReason: unboundGate.sectionLockReason,
        defaultOpen: true
      }, { default: () => h('input', { id: 'hidden-passkey-input' }) })
    }))
    app.mount(host as unknown as Element)
    await nextTick()
    const sectionEl = host.querySelector('section')
    assert.equal(sectionEl?.getAttribute('data-locked'), 'true')
    const headerBtn = host.querySelector('button')
    assert.equal(headerBtn?.getAttribute('aria-expanded'), 'false')
    assert.equal(headerBtn?.getAttribute('aria-disabled'), 'true')
    // 点击折叠头仍保持收起
    headerBtn?.dispatchEvent(new FakeKeyboardEvent('click', { key: '' }))
    await nextTick()
    assert.equal(headerBtn?.getAttribute('aria-expanded'), 'false')
    app.unmount()

    // localhost 环境完全解锁
    const okSupport = isPasskeySupported(
      {
        isSecureContext: true,
        hostname: 'localhost',
        port: '18095',
        PublicKeyCredential: function PublicKeyCredential() {},
        credentials: { create: () => {}, get: () => {} }
      },
      'zh-CN'
    )
    const okGate = evaluatePasskeySectionGate(okSupport, 0)
    assert.equal(okGate.sectionLocked, false)
    assert.equal(okGate.enrollLocked, false)
  })

  it('renders SegmentedControl compact w-fit without self-start single-line by default and supports explicit block mode', async () => {
    const host = new FakeElement('div')
    const app = createApp(defineComponent({
      render: () => h(SegmentedControl, {
        modelValue: '7d',
        options: [
          { value: '24h', label: '24h' },
          { value: '7d', label: '7d' },
          { value: '30d', label: '30d' }
        ],
        size: 'sm',
        ariaLabel: 'Summary window'
      })
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const group = host.querySelector('[role="radiogroup"]')
    assert.ok(group, 'radiogroup should mount')
    const groupCls = group.getAttribute('class') || ''
    assert.ok(groupCls.includes('inline-flex'), `expected inline-flex, got: ${groupCls}`)
    assert.ok(groupCls.includes('w-fit'), `expected w-fit, got: ${groupCls}`)
    assert.equal(groupCls.includes('self-start'), false, `SegmentedControl must not hardcode self-start: ${groupCls}`)
    assert.ok(groupCls.includes('shrink-0'), `expected shrink-0, got: ${groupCls}`)
    assert.ok(groupCls.includes('flex-nowrap'), `expected flex-nowrap, got: ${groupCls}`)
    assert.ok(groupCls.includes('whitespace-nowrap'), `expected whitespace-nowrap, got: ${groupCls}`)
    assert.ok(groupCls.includes('[scrollbar-width:none]'), `expected scrollbar hidden utility, got: ${groupCls}`)

    const radios = host.querySelectorAll('[role="radio"]')
    assert.equal(radios.length, 3)
    for (const r of radios) {
      const cls = r.getAttribute('class') || ''
      assert.ok(cls.includes('whitespace-nowrap'), 'radio button must prevent wrapping')
      assert.ok(cls.includes('shrink-0'), 'radio button must not shrink')
    }
    app.unmount()

    // block=true 显式拉伸模式
    const hostBlock = new FakeElement('div')
    const appBlock = createApp(defineComponent({
      render: () => h(SegmentedControl, {
        modelValue: 'merge',
        options: [
          { value: 'merge', label: 'Merge' },
          { value: 'replace', label: 'Replace' }
        ],
        block: true
      })
    }))
    appBlock.mount(hostBlock as unknown as Element)
    await nextTick()
    const blockCls = hostBlock.querySelector('[role="radiogroup"]')?.getAttribute('class') || ''
    assert.ok(blockCls.includes('w-full'), `expected w-full in block mode, got: ${blockCls}`)
    appBlock.unmount()
  })

  it('positions Toast stack safely below AppTopBar and hides raw dev version badges', () => {
    assert.ok(TOAST_STACK_TOP_OFFSET.includes('var(--topbar-h, 56px)'), 'Toast offset must anchor below --topbar-h')
    assert.ok(TOAST_STACK_TOP_OFFSET.includes('+ 10px'), 'Toast offset must leave 10px breathing room below topbar')

    assert.equal(formatDisplayVersion('dev'), '')
    assert.equal(formatDisplayVersion('DEV'), '')
    assert.equal(formatDisplayVersion('unknown'), '')
    assert.equal(formatDisplayVersion(''), '')
    assert.equal(formatDisplayVersion(null), '')
    assert.equal(formatDisplayVersion('v2.1.0'), 'v2.1.0')
    assert.equal(formatDisplayVersion(' 1.4.2 '), '1.4.2')
  })
})

describe('Wave 6: Safe form template reuse (all 5 UX boundaries)', () => {
  function createMemoryStorage(): StorageLike & { dump: () => Record<string, string> } {
    const map = new Map<string, string>()
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v) },
      removeItem: (k) => { map.delete(k) },
      dump: () => Object.fromEntries(map.entries())
    }
  }

  it('Boundary ①: prevents name collisions via clear or auto-increment suffix deduplication', () => {
    assert.equal(dedupeTemplateName('tokyo-arm-1', ['tokyo-arm-1']), '')
    assert.equal(
      dedupeTemplateName('arm-hunt', ['arm-hunt-jp'], { mode: 'suffix' }),
      'arm-hunt-2'
    )
    assert.equal(
      dedupeTemplateName('arm-hunt', ['arm-hunt', 'arm-hunt-2', 'ARM-HUNT-3'], { mode: 'suffix' }),
      'arm-hunt-4'
    )
    assert.equal(
      dedupeTemplateName('arm-hunt-2', [], { mode: 'suffix' }),
      'arm-hunt-3'
    )
  })

  it('Boundary ②: scrubs all sensitive credentials on write/read and forces them empty on apply', () => {
    const mem = createMemoryStorage()
    const ok = saveFormTemplate(
      'create_instance',
      {
        name: 'prod-jp-1',
        host: '198.51.100.10',
        shape: 'VM.Standard.A1.Flex',
        ocpu: 4,
        memGb: 24,
        secret: '-----BEGIN OPENSSH PRIVATE KEY-----',
        passphrase: 'demo_passphrase_placeholder',
        password: 'demo_password_placeholder',
        token: 'demo_token_placeholder',
        otp: '123456',
        webhookSecret: 'demo_webhook_placeholder',
        cloudInit: '#cloud-config\npassword: secret'
      },
      { storage: mem, excludeKeys: ['name', 'host'] }
    )
    assert.equal(ok, true)

    const raw = mem.getItem(templateStorageKey('create_instance')) ?? ''
    assert.ok(raw.length > 0)
    assert.ok(templateStorageKey('create_instance').startsWith(FORM_TEMPLATE_PREFIX))
    for (const forbidden of [
      'OPENSSH', 'passphrase', 'demo_passphrase_placeholder',
      'demo_password_placeholder', 'demo_token_placeholder',
      '123456', 'webhookSecret', 'cloudInit', 'prod-jp-1', '198.51.100.10'
    ]) {
      assert.equal(raw.includes(forbidden), false, `localStorage must never persist ${forbidden}`)
    }

    // 即使缓存被外部篡改写入敏感字段，loadFormTemplate + applySafeFormTemplate 仍会彻底清零
    mem.setItem(templateStorageKey('create_instance'), JSON.stringify({
      v: 1,
      savedAt: 1700000000000,
      data: { shape: 'VM.Standard.A1.Flex', ocpu: 4, memGb: 24, secret: 'tampered', passphrase: 'leaked', name: 'old' }
    }))
    const loaded = loadFormTemplate<Record<string, unknown>>('create_instance', { storage: mem })
    assert.ok(loaded)
    assert.equal('secret' in loaded.data, false)
    assert.equal('passphrase' in loaded.data, false)

    const { values, applied } = applySafeFormTemplate({
      defaults: { name: '', host: '', shape: 'VM.Standard.E2.1.Micro', ocpu: 1, memGb: 1, secret: 'dirty', passphrase: 'dirty' },
      saved: loaded.data,
      clearNameKeys: ['name', 'host'],
      forceEmptyKeys: ['secret', 'passphrase']
    })
    assert.equal(applied, true)
    assert.equal(values.name, '')
    assert.equal(values.host, '')
    assert.equal(values.secret, '')
    assert.equal(values.passphrase, '')
    assert.equal(values.shape, 'VM.Standard.A1.Flex')
    assert.equal(values.ocpu, 4)
    assert.equal(values.memGb, 24)

    assert.equal(isSensitiveFieldKey('sshPrivateKey'), true)
    assert.equal(isSensitiveFieldKey('webhook_secret'), true)
    assert.equal(isSensitiveFieldKey('port'), false)
    assert.deepEqual(stripSensitiveFields({ a: 1, apiKey: 'x', nested: { token: 'y', keep: true } }), {
      a: 1,
      nested: { keep: true }
    })
  })

  it('Boundary ③: adapts stale account/region/multi-select options safely to current valid context', () => {
    assert.equal(adaptContextOption('acc-deleted', ['acc-1', 'acc-2'], 'acc-1'), 'acc-1')
    assert.equal(adaptContextOption('acc-2', ['acc-1', 'acc-2'], 'acc-1'), 'acc-2')
    assert.equal(adaptContextOption('', ['ap-tokyo-1'], 'ap-tokyo-1'), 'ap-tokyo-1')

    assert.deepEqual(
      adaptContextSelection(['acc-deleted', 'acc-2'], ['acc-1', 'acc-2'], ['acc-1', 'acc-2']),
      ['acc-2']
    )
    assert.deepEqual(
      adaptContextSelection(['acc-deleted'], ['acc-1', 'acc-2'], ['acc-1']),
      ['acc-1']
    )
  })

  it('Boundary ④: renders FormTemplateBanner and emits reset + clears storage cleanly', async () => {
    const mem = createMemoryStorage()
    saveFormTemplate('ip_rotate', { intervalSec: 180, ipVersion: 'ipv6' }, { storage: mem })
    assert.ok(loadFormTemplate('ip_rotate', { storage: mem }))

    let resetCalls = 0
    const host = new FakeElement('div')
    const app = createApp(defineComponent({
      render: () => h(FormTemplateBanner, {
        visible: true,
        onReset: () => {
          resetCalls += 1
          clearFormTemplate('ip_rotate', { storage: mem })
        }
      })
    }))
    app.mount(host as unknown as Element)
    await nextTick()

    const banner = host.querySelector('[data-template-banner]')
    const btn = host.querySelector('[data-template-reset]')
    assert.ok(banner, 'template banner should mount when visible')
    assert.ok(btn, 'reset-to-blank button should render')
    btn.dispatchEvent({ type: 'click', stopPropagation() {}, preventDefault() {} } as unknown as Event)
    await nextTick()

    assert.equal(resetCalls, 1)
    assert.equal(loadFormTemplate('ip_rotate', { storage: mem }), null)
    app.unmount()
  })

  it('Boundary ⑤: resets risky/topology-sensitive switches and tolerates corrupt/unavailable storage', () => {
    const { values, applied } = applySafeFormTemplate({
      defaults: {
        intervalSec: 120,
        ipVersion: 'ipv4',
        cidrRaw: '',
        enableDnsSync: false,
        dnsProxied: false,
        precheckCapacity: true,
        enableIpv6: false
      },
      saved: {
        intervalSec: 180,
        cidrRaw: '198.51.100.0/24',
        enableDnsSync: true,
        dnsProxied: true,
        precheckCapacity: false,
        enableIpv6: true
      },
      safeSwitchDefaults: {
        enableDnsSync: false,
        dnsProxied: false,
        precheckCapacity: true,
        enableIpv6: false
      }
    })
    assert.equal(applied, true)
    assert.equal(values.intervalSec, 180)
    assert.equal(values.cidrRaw, '198.51.100.0/24')
    assert.equal(values.enableDnsSync, false)
    assert.equal(values.dnsProxied, false)
    assert.equal(values.precheckCapacity, true)
    assert.equal(values.enableIpv6, false)

    // 坏 JSON 与抛出异常的 Storage 均不崩溃
    const broken: StorageLike = {
      getItem: () => '{invalid-json',
      setItem: () => { throw new Error('QuotaExceededError') },
      removeItem: () => { throw new Error('SecurityError') }
    }
    assert.equal(loadFormTemplate('create_instance', { storage: broken }), null)
    assert.equal(saveFormTemplate('create_instance', { shape: 'VM.Standard.A1.Flex' }, { storage: broken }), false)
    assert.doesNotThrow(() => clearFormTemplate('create_instance', { storage: broken }))
  })
})

import { formatCheckError, isOciConfig, pemIssue } from '@/lib/accountInput'
import { accountStatusText } from '@/lib/adapt'
import type { Account } from '@/types'

describe('实操反馈', () => {
  it('识别两种 PEM 外层格式、加密私钥和 OCI 配置', () => {
    for (const label of ['PRIVATE KEY', 'RSA PRIVATE KEY']) {
      assert.equal(pemIssue(['-----BEGIN ' + label + '-----', 'MAA=', '-----END ' + label + '-----'].join('\n')), '')
    }
    assert.equal(pemIssue('Proc-Type: 4,ENCRYPTED'), 'pemEncrypted')
    assert.equal(pemIssue('invalid'), 'pemNoBlock')
    assert.equal(isOciConfig('[DEFAULT]\nuser=demo'), true)
  })
  it('只对离线一致且 IAM 拒绝的账号提示失效', () => {
    const account = { status: 'error', accountMayBeInvalid: true } as Account
    assert.match(accountStatusText(account), /账号可能已失效|Account may be invalid/)
  })
  it('预填 Zone Read 与 DNS Edit，缺读权限时禁止换 IP 同步', () => {
    const url = new URL(DEFAULT_CF_TOKEN_URL)
    assert.deepEqual(JSON.parse(url.searchParams.get('permissionGroupKeys')!), [
      { key: 'zone', type: 'read' }, { key: 'dns', type: 'edit' }
    ])
    assert.equal(evaluateCloudflareGuards({
      configured: true, permissions: { tokenVerify: true, zonesRead: true, dnsRead: false, dnsWrite: true }
    } as any, 'zh-CN').canWriteDns, false)
  })
  it('嵌套弹窗逐层释放背景锁', async () => {
    const modalOpen = ref(false)
    const drawerOpen = ref(false)
    const Harness = defineComponent({
      setup() {
        useOverlayStack({ active: modalOpen, onEscape: () => { modalOpen.value = false }, lockBackground: true })
        useOverlayStack({
          active: drawerOpen,
          onEscape: () => { drawerOpen.value = false },
          lockBackground: true,
        })
        return () => h('div')
      }
    })
    const host = new FakeElement('DIV')
    const app = createApp(Harness)
    app.mount(host as unknown as Element)
    await nextTick()

    assert.equal(overlayLockCount.value, 0)

    modalOpen.value = true
    await nextTick()
    assert.equal(overlayLockCount.value, 1)

    drawerOpen.value = true
    await nextTick()
    assert.equal(overlayLockCount.value, 2)

    drawerOpen.value = false
    await nextTick()
    assert.equal(overlayLockCount.value, 1)

    modalOpen.value = false
    await nextTick()
    assert.equal(overlayLockCount.value, 0)
    app.unmount()
  })
  it('P3-1: formatCheckError 去重错误码前缀，杜绝重复拼接', () => {
    assert.equal(
      formatCheckError('NotAuthenticated', 'NotAuthenticated · 401 AuthFailed'),
      'NotAuthenticated · 401 AuthFailed'
    )
    assert.equal(formatCheckError('NotAuthenticated', '401 AuthFailed'), 'NotAuthenticated · 401 AuthFailed')
    assert.equal(formatCheckError('', 'Network timeout'), 'Network timeout')
    assert.equal(formatCheckError('Timeout', ''), 'Timeout')
  })
  it('P2-3/P3-3: LockedControlGuard block=false 时按钮外框紧贴 w-fit，锁标不漂移', async () => {
    const host = new FakeElement('DIV')
    const app = createApp(defineComponent({
      render: () => h(
        LockedControlGuard,
        { block: false, locked: true, reason: '请先填写 Bot Token、Chat ID' },
        { default: () => h('button', { type: 'button' }, '发送测试') }
      )
    }))
    app.mount(host as unknown as Element)
    await nextTick()
    const wrapper = host.querySelector('[data-locked="true"]')
    assert.ok(wrapper?.getAttribute('class')?.includes('w-fit'))
    const inner = wrapper?.children.find(c => c.tagName === 'DIV')
    assert.ok(inner?.getAttribute('class')?.includes('w-fit'))
    assert.ok(inner?.getAttribute('class')?.includes('inline-block'))
    app.unmount()
  })
})

describe('首次设置与登录 Passkey', () => {
  it('区分默认标签、未绑定、环境受限、状态未知与可登录', () => {
    assert.equal(defaultEnrollMethod(true), 'passkey')
    assert.equal(defaultEnrollMethod(false), 'totp')
    const bound = { count: 1, available: true }
    assert.equal(passkeyLoginState(null, true), 'unknown')
    assert.equal(passkeyLoginState({ count: 0, available: false, rpSupported: false }, false), 'unbound')
    assert.equal(passkeyLoginState(bound, false), 'restricted')
    assert.equal(passkeyLoginState({ ...bound, rpSupported: false }, true), 'restricted')
    assert.equal(passkeyLoginState({ ...bound, available: false }, true), 'unknown')
    assert.equal(passkeyLoginState(bound, true), 'ready')
  })

  it('换域名或重建库后给出恢复路径，注册取消保持中性', () => {
    const unknown = new ApiError(401, { code: 'passkey_unknown_credential' })
    assert.match(mapPasskeyError(unknown, 'verify').message, /域名.*数据库.*口令.*重新绑定/)
    assert.match(mapPasskeyError({ name: 'NotFoundError' }, 'ceremony', 'en').message, /domain.*database.*password/)
    const cancel = { cause: { name: 'NotAllowedError' } }
    assert.equal(mapPasskeyError(cancel, 'ceremony').cancelled, true)
    assert.doesNotMatch(mapPasskeyError(cancel, 'ceremony').message, /数据库/)
    assert.match(mapPasskeyError(cancel, 'ceremony', 'zh-CN', 'login').message, /数据库/)
  })
})

it('首次设置复用局部口令发起绑定，取消可重试，卸载即清空', async (ctx) => {
  const { default: LoginView } = await import('@/views/LoginView.vue')
  const { state } = await import('@/store/state')
  const { auth, passkeys } = await import('@/api')
  const { routerKey } = await import('vue-router')
  const previous = { authed: state.authed, setupRequired: state.setupRequired }
  const pkc = Object.getOwnPropertyDescriptor(window, 'PublicKeyCredential')
  const creds = Object.getOwnPropertyDescriptor(navigator, 'credentials')
  const app = createApp({ ...LoginView, render: () => h('div') })
  app.provide(routerKey, {} as never)
  ctx.after(() => {
    Object.assign(state, previous)
    if (pkc) Object.defineProperty(window, 'PublicKeyCredential', pkc)
    else Reflect.deleteProperty(window, 'PublicKeyCredential')
    if (creds) Object.defineProperty(navigator, 'credentials', creds)
    else Reflect.deleteProperty(navigator, 'credentials')
  })
  Object.defineProperty(window, 'PublicKeyCredential', { configurable: true, value: class {} })
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { create() {}, get() {} } })
  Object.assign(state, { authed: false, setupRequired: true })
  ctx.mock.method(auth, 'setup', async () => ({}))
  ctx.mock.method(auth, 'login', async () => ({}))
  ctx.mock.method(auth, 'totpSetup', async () => ({ secret: '', uri: '' }))
  const options = ctx.mock.method(passkeys, 'registerOptions', async () => {
    throw new DOMException('', 'NotAllowedError')
  })
  const vm = app.mount(new FakeElement('DIV') as unknown as Element)
  const form = vm.$.setupState as any
  const password = 'demo_token_placeholder'
  form.password = form.passwordConfirm = password
  await form.doSetup()
  assert.equal(form.mode, 'enroll')
  assert.equal(form.password, '')
  assert.equal(form.passwordConfirm, '')
  await form.registerPasskey()
  assert.deepEqual(options.mock.calls[0]?.arguments, [password])
  assert.equal(form.error, '')
  assert.ok(form.passkeyHint)
  assert.equal(form.setupPassword, password)
  app.unmount()
  assert.equal(form.setupPassword, '')
})

describe('身份与浮层约束', () => {
  it('区域优先，递推去重，按语言回填别名', () => {
    const codes: string[] = []
    for (let n = 1; n <= 10; n++) codes.push(suggestAccountCode('Demo', 'ap-osaka-1', codes))
    assert.deepEqual(codes, ['OSA','OSA2','OSA3','OSA4','OSA5','OSA6','OSA7','OSA8','OSA9','OS10'])
    assert.equal(suggestAccountCode('DEFAULT', 'us-ashburn-1'), 'IAD')
    assert.equal(suggestAccountCode('DEFAULT', 'xx-foobar-1'), 'FOO')
    assert.equal(suggestAccountCode('DEFAULT'), 'OCI')
    assert.equal(suggestAlias('DEFAULT', 'ap-osaka-1', 'zh-CN'), '大阪')
    assert.equal(suggestAlias('Demo', 'ap-osaka-1', 'en'), 'Demo')
  })
  it('清除旧抽屉引用并保留低频入口', () => {
    const files = readdirSync('src', { recursive: true }).map(String).filter(f => /[.](vue|ts)$/.test(f))
    const src = files.map(f => readFileSync('src/' + f, 'utf8')).join('\n')
    for (const prefix of ['Overlay', 'App']) assert.ok(!src.includes(prefix + 'Drawer'))
    for (const id of ['oracle-usage', 'account-iam', 'network-structure', 'instance-nlb', 'instance-auto-rescue-wizard', 'cloud-audit']) {
      assert.match(src, new RegExp('<CollapsibleSection[^>]*id="' + id + '"'))
    }
  })
})
