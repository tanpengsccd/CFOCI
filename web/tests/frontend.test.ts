import { FakeElement, FakeKeyboardEvent } from './setup-env'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { defineComponent, h, nextTick, ref, createApp } from 'vue'
import { isSessionAuthCode, resolveSecurityErrorMessage } from '@/api/http'
import { getLifecycleMeta, isTransitional, LIFECYCLE } from '@/lib/lifecycle'
import {
  mask,
  maskEmail,
  maskFingerprint,
  maskHostPort,
  maskIP,
  maskOCID
} from '@/lib/mask'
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
import { actionLabel, auditDetail } from '@/lib/audit'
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
  useBottomStack
} from '@/store/bottomStack'
import { normalizeAdminActionDelay, updateAdminActionDelay } from '@/store/data'
import { state } from '@/store/state'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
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
    assert.equal(maskIP('168.138.53.100'), '168.138.•.•')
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
    assert.equal(maskHostPort('http://5.6.7.8:3128'), 'http://5.6.•.•:3128')
    assert.equal(maskHostPort('socks5://user:p@ss@proxy-a.example.net:1080'), 'socks5://user:p@ss@pr••••••••et:1080')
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
  it('dispatches Escape strictly in LIFO order (ConfirmDialog over AppDrawer) and traps Tab focus', async () => {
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

    // First Escape must close ONLY the topmost ConfirmDialog, keeping AppDrawer open
    window.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape' }) as unknown as Event)
    await nextTick()
    assert.deepEqual(events, ['confirm'])
    assert.equal(confirmOpen.value, false)
    assert.equal(drawerOpen.value, true)

    // Second Escape closes AppDrawer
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
  it('contains all 6 settings 3rd-level sub-domains and 6 top-level groups/links', () => {
    assert.equal(NAV_TREE.length, 6)
    assert.equal(SETTINGS_SECTIONS.length, 6)
    assert.equal(normalizeSettingsSection('cloudflare'), 'cloudflare')
    assert.equal(normalizeSettingsSection('security'), 'auth')
    assert.equal(normalizeSettingsSection('policy'), 'general')
    assert.equal(normalizeSettingsSection('unknown-x'), 'general')
  })

  it('resolves clickable breadcrumbs for overview, network?tab=, settings?section=, and /notifications alias', () => {
    const ov = resolveBreadcrumbs('/overview', {}, 'zh-CN')
    assert.equal(ov.length, 1)
    assert.equal(ov[0]?.label, '总览仪表盘')
    assert.equal(ov[0]?.current, true)

    const netRules = resolveBreadcrumbs('/network', { tab: 'rules' }, 'zh-CN')
    assert.deepEqual(netRules.map(s => s.label), ['CF-OCI', '云资源管理', '网络与 IP', '安全组规则'])
    assert.equal(netRules[1]?.to?.path, '/instances')
    assert.equal(netRules[2]?.to?.path, '/network')
    assert.equal(netRules[3]?.current, true)

    const cfSettings = resolveBreadcrumbs('/settings', { section: 'cloudflare' }, 'zh-CN')
    assert.deepEqual(cfSettings.map(s => s.label), ['CF-OCI', '系统设置', 'Cloudflare 凭据'])
    assert.equal(cfSettings[1]?.to?.path, '/settings')
    assert.equal(cfSettings[2]?.current, true)

    const notifyCtx = findActiveNavContext('/notifications', {})
    assert.equal(notifyCtx.group?.id, 'settings')
    assert.equal(notifyCtx.leaf?.id, 'settings-notify')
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
      parseTagTokens('129.146.0.0/16, 132.145.0.0/16;\n129.146.0.0/16 10.0.0.0/8'),
      ['129.146.0.0/16', '132.145.0.0/16', '10.0.0.0/8']
    )

    const merged = mergeTagTokens(
      ['129.146.0.0/16'],
      '129.146.0.0/16, 198.51.100.0/24, bad-cidr',
      validateCidrToken
    )
    assert.deepEqual(merged.tokens, ['129.146.0.0/16', '198.51.100.0/24'])
    assert.equal(merged.serialized, '129.146.0.0/16,198.51.100.0/24')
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
      '登录 · CF-OCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: true, lang: 'zh-CN' }),
      '首次设置 · CF-OCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: false, lang: 'en' }),
      'Sign in · CF-OCI'
    )
    assert.equal(
      resolveDocumentTitle({ name: 'login', path: '/login', bare: true, setupRequired: true, lang: 'en' }),
      'Initial setup · CF-OCI'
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
      cidrRaw: '129.146.0.0/16, 132.145.0.0/16',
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
      cidrRaw: '129.146.0.0/16, 129.146.0.0/16, 132.145.0.0/16',
      enableDnsSync: true,
      dnsRecord: 'node.example.com',
      dnsProxied: true,
      maxAttempts: 50
    }, { cfCanWriteDns: true, lang: 'zh-CN' })
    assert.equal(validTask.valid, true)
    assert.deepEqual(validTask.cidrs, ['129.146.0.0/16', '132.145.0.0/16'])

    const badResize = validateResizeTaskForm({
      accountId: 'acc-1',
      region: 'ap-tokyo-1',
      instanceId: 'inst-1',
      targetShape: 'VM.Standard.A1.Flex',
      targetOcpus: 0,
      targetMemoryGb: 24,
      intervalSec: 10
    }, 'zh-CN')
    assert.equal(badResize.valid, false)
    assert.ok(badResize.errors.length >= 2)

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
      groups: ['OCI Core'],
      summary: { ok: 5, missing: 1, unknown: 0, checkedAt: '2026-12-21T00:00:00Z' },
      items: [
        {
          key: 'identity_domains',
          category: 'account',
          label: 'Identity Domains',
          status: 'missing',
          fix: ["Allow group 'OCI Core' to manage domains in tenancy"],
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
    assert.deepEqual(cfCrumb.map(s => s.label), ['CF-OCI', '云资源管理', '网络与 IP', 'Cloudflare DNS'])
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
})
