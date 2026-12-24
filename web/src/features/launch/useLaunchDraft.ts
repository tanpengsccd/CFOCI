import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { t } from '@/i18n'
import { getDefaultScopedRegion, resolveDefaultAccountScope, scopeKey } from '@/lib/accountScope'
import { snapshot, targetLabel } from '@/lib/confirmation'
import { useStore } from '@/store'
import { baselineOptions } from '@/lib/adapt'
import { ALWAYS_FREE } from '@/lib/freetier'
import {
  applySafeFormTemplate,
  clearFormTemplate,
  loadFormTemplate,
  saveFormTemplate
} from '@/lib/formTemplate'
import {
  errorText,
  hunt as huntApi,
  insights,
  launch as launchApi,
  network,
  type AvailabilityDomainDTO,
  type ImageDTO,
  type LaunchPresetDTO,
  type ShapeDTO,
  type SubnetDTO
} from '@/api'

export const WARN_INTERVAL = 60
const SLIDER_MAX_BOOT_GB = 1024
const FREE_SHAPES = new Set(['VM.Standard.A1.Flex', 'VM.Standard.E2.1.Micro'])

export function useLaunchDraft() {
  const { state, accountById, closeDrawer, closeDrawerIf, launchInstance, ask, toast, toastError } = useStore()
  const router = useRouter()

  const STEPS = computed(() => t.createInst.steps)
  const defaultLaunchMode = (): 'now' | 'hunt' =>
    state.drawer?.kind === 'create-instance' && (state.drawer.defaultMode === 'hunt' || !!state.drawer.hunt)
      ? 'hunt'
      : 'now'
  const mode = ref<'now' | 'hunt'>(defaultLaunchMode())
  const step = ref(0)
  const submitting = ref(false)

  const huntForm = reactive({
    intervalSeconds: 60,
    expiresInHours: 168,
    maxAttempts: 0,
    precheckCapacity: true
  })

  const minInterval = ref(60)
  const intervalTooFast = computed(() => huntForm.intervalSeconds < WARN_INTERVAL)

  const DURATION_PRESETS = computed(() => [
    { hours: 24, label: t.createInst.dur1d },
    { hours: 72, label: t.createInst.dur3d },
    { hours: 168, label: t.createInst.dur1w },
    { hours: 336, label: t.createInst.dur2w },
    { hours: 720, label: t.createInst.dur1m },
    { hours: 2160, label: t.createInst.dur3m }
  ])

  const customDuration = ref(false)

  function durationText(hours: number): string {
    if (hours <= 0) return '—'
    const preset = DURATION_PRESETS.value.find(p => p.hours === hours)
    if (preset) return preset.label
    if (hours < 48) return t.createInst.hours(hours)
    const days = Math.round(hours / 24)
    if (days < 60) return t.createInst.days(days)
    return t.createInst.aboutMonths(Math.round(days / 30))
  }

  function pickDuration(hours: number) {
    huntForm.expiresInHours = hours
    customDuration.value = false
  }

  const intervalHint = computed(() => {
    const n = huntForm.intervalSeconds
    if (n < minInterval.value) return t.createInst.belowFloor(minInterval.value)
    if (n < WARN_INTERVAL) return t.createInst.aggressive
    if (n <= 180) return t.createInst.recommended
    return t.createInst.conservative
  })

  const usableAccounts = computed(() =>
    state.accounts.filter(a => a.status === 'ok')
  )

  function buildDefaultForm() {
    return {
      ...resolveDefaultAccountScope(usableAccounts.value, state),
      ad: '',
      shape: 'VM.Standard.A1.Flex',
      ocpu: ALWAYS_FREE.armOcpus as number,
      memGb: ALWAYS_FREE.armMemoryGB as number,
      baseline: '',
      imageId: '',
      bootGb: 50,
      autoVcn: true,
      subnetId: '',
      publicIp: true,
      ipv6: false,
      name: '',
      sshKey: '',
      cloudInit: ''
    }
  }

  const form = reactive(buildDefaultForm())
  const templateApplied = ref(false)

  function applySavedLaunchTemplate() {
    const defaults = buildDefaultForm()
    const stored = loadFormTemplate<Record<string, unknown>>('create_instance')
    const { values, applied } = applySafeFormTemplate({
      defaults,
      saved: stored?.data as Partial<typeof defaults> | undefined,
      clearNameKeys: ['name'],
      forceEmptyKeys: ['sshKey', 'cloudInit'],
      safeSwitchDefaults: {
        autoVcn: true,
        subnetId: '',
        ipv6: false,
        publicIp: true
      },
      adaptContext: (merged) => {
        return {
          ...resolveDefaultAccountScope(usableAccounts.value, state, merged),
          ad: '',
          imageId: '',
          subnetId: ''
        }
      }
    })
    Object.assign(form, values)
    const savedInterval = Number(stored?.data?.huntIntervalSeconds)
    const savedExpires = Number(stored?.data?.huntExpiresInHours)
    const savedMaxAttempts = Number(stored?.data?.huntMaxAttempts)
    huntForm.intervalSeconds = Number.isFinite(savedInterval) ? Math.max(WARN_INTERVAL, Math.round(savedInterval)) : 60
    huntForm.expiresInHours = Number.isFinite(savedExpires) && savedExpires > 0 ? Math.round(savedExpires) : 168
    huntForm.maxAttempts = Number.isFinite(savedMaxAttempts) && savedMaxAttempts >= 0 ? Math.round(savedMaxAttempts) : 0
    // 边界 ⑤：抢机容量预检强制复位为安全默认值 true
    huntForm.precheckCapacity = true
    templateApplied.value = applied
  }

  function templateSnapshot() {
    return snapshot({
      accountId: form.accountId,
      region: region.value,
      shape: form.shape,
      ocpu: form.ocpu,
      memGb: form.memGb,
      baseline: form.baseline,
      bootGb: form.bootGb,
      huntIntervalSeconds: Math.max(WARN_INTERVAL, Math.round(huntForm.intervalSeconds)),
      huntExpiresInHours: huntForm.expiresInHours,
      huntMaxAttempts: huntForm.maxAttempts
    })
  }

  function resetTemplate() {
    clearFormTemplate('create_instance')
    templateApplied.value = false
    Object.assign(form, buildDefaultForm())
    huntForm.intervalSeconds = 60
    huntForm.expiresInHours = 168
    huntForm.maxAttempts = 0
    huntForm.precheckCapacity = true
    mode.value = defaultLaunchMode()
    lastAutoName = ''
    refreshAutoName()
    void Promise.all([loadRegionOptions(), loadQuota()])
  }

  const presets = ref<LaunchPresetDTO[]>([])
  const ads = ref<AvailabilityDomainDTO[]>([])
  const shapes = ref<ShapeDTO[]>([])
  const images = ref<ImageDTO[]>([])
  const subnets = ref<SubnetDTO[]>([])
  const loadingSubnets = ref(false)
  const quota = reactive({
    ocpuUsed: 0, ocpuLimit: 0,
    memUsed: 0, memLimit: 0,
    blockUsed: 0, blockLimit: 0
  })

  const loadingAds = ref(false)
  const loadingImages = ref(false)
  const optionError = ref('')

  const account = computed(() => accountById(form.accountId))
  const region = computed(() => form.region || getDefaultScopedRegion(account.value.regions, state))
  const selectedShape = computed(() => shapes.value.find(s => s.shape === form.shape))
  const availableShapes = computed(() => new Set(shapes.value.map(s => s.shape)))

  function presetUnavailable(p: LaunchPresetDTO): boolean {
    if (availableShapes.value.size === 0) return false
    return !availableShapes.value.has(p.shape)
  }

  const shapeUnavailable = computed(() =>
    !!form.shape && availableShapes.value.size > 0 && !availableShapes.value.has(form.shape)
  )
  const isFlexible = computed(() => selectedShape.value?.isFlexible ?? form.shape.includes('.Flex'))
  const isArm = computed(() => form.shape.includes('A1.Flex'))
  const isFreeShape = computed(() => FREE_SHAPES.has(form.shape))

  const shapeGroups = computed(() => {
    const groups = new Map<string, { value: string; label: string }[]>()
    for (const sh of [...shapes.value].sort((a, b) => a.shape.localeCompare(b.shape))) {
      const family = sh.shape.split('.').slice(0, 2).join('.')
      const spec = sh.isFlexible
        ? t.createInst.flexOcpu(sh.ocpuOptions?.min ?? 1, sh.ocpuOptions?.max ?? '?')
        : `${sh.ocpus} OCPU · ${sh.memoryInGBs} GB`
      const free = FREE_SHAPES.has(sh.shape) ? t.createInst.freeTag : ''
      const label = `${sh.shape} · ${spec}${sh.processorDescription ? ` · ${sh.processorDescription}` : ''}${free}`
      const list = groups.get(family) ?? []
      list.push({ value: sh.shape, label })
      groups.set(family, list)
    }
    return [...groups].map(([label, options]) => ({ label, options }))
  })

  const burstOptions = computed(() => [{
    label: '',
    options: baselineOptions(selectedShape.value?.baselineOcpuUtilizations)
  }])
  const canBurst = computed(() => (burstOptions.value[0]?.options.length ?? 0) > 1)

  const maxPerOcpu = computed(() => selectedShape.value?.memoryOptions?.maxPerOcpuInGBs ?? 6)
  const maxOcpu = computed(() => selectedShape.value?.ocpuOptions?.max ?? (isFlexible.value ? 4 : 1))
  const maxMem = computed(() =>
    Math.min(form.ocpu * maxPerOcpu.value, selectedShape.value?.memoryOptions?.maxInGBs ?? 24)
  )
  const minOcpu = computed(() => Math.max(1, Math.ceil(selectedShape.value?.ocpuOptions?.min ?? 1)))
  const minMem = computed(() => {
    const m = selectedShape.value?.memoryOptions
    return Math.max(1, m?.minInGBs ?? 1, Math.ceil((m?.minPerOcpuInGBs ?? 0) * form.ocpu))
  })

  const remainingOcpu = computed(() => Math.max(0, quota.ocpuLimit - quota.ocpuUsed))
  const remainingMem = computed(() => Math.max(0, quota.memLimit - quota.memUsed))

  const maxBootGb = computed(() => {
    if (!quota.blockLimit) return SLIDER_MAX_BOOT_GB
    const remaining = Math.max(0, quota.blockLimit - quota.blockUsed)
    return Math.max(50, Math.min(SLIDER_MAX_BOOT_GB, remaining))
  })

  const overQuota = computed(() => {
    if (!isArm.value || quota.ocpuLimit === 0) return false
    return form.ocpu > remainingOcpu.value || form.memGb > remainingMem.value
  })

  const subnetConflict = computed(() => {
    if (!form.subnetId || !form.publicIp) return ''
    const sn = subnets.value.find(x => x.id === form.subnetId)
    if (!sn?.prohibitPublicIpOnVnic) return ''
    return t.createInst.subnetConflict(sn.displayName)
  })

  const canNext = computed(() => {
    if (!usableAccounts.value.some(a => a.id === form.accountId)) return false
    if (step.value === 0) return !!region.value && !!form.ad && !loadingAds.value
    if (step.value === 1) return !overQuota.value && !shapeUnavailable.value
    if (step.value === 2) return !loadingImages.value && !loadingSubnets.value && !!form.imageId && !subnetConflict.value
    if (step.value === 3) return form.name.trim().length > 0
    return true
  })

  async function loadHuntLimits() {
    try {
      const { limits } = await huntApi.list()
      if (limits?.minIntervalSeconds > 0) minInterval.value = Math.max(60, limits.minIntervalSeconds)
    } catch {
      // keep fallback 60s (Cloudflare Workers Cron floor)
    }
  }

  async function loadPresets() {
    try {
      presets.value = (await launchApi.presets()).presets
    } catch {
      // optional presets
    }
  }

  async function loadQuota() {
    const accountId = form.accountId
    if (!accountId) return
    try {
      const { quotas } = await insights.quota(accountId)
      if (form.accountId !== accountId) return
      const items = quotas[0]?.items ?? []
      const find = (key: string) => items.find(i => i.key === key && i.known)
      const cores = find('ocpu')
      const mem = find('memory')
      const block = find('block')
      quota.ocpuUsed = cores?.used ?? 0
      quota.ocpuLimit = cores?.unlimited ? 0 : (cores?.limit ?? 0)
      quota.memUsed = mem?.used ?? 0
      quota.memLimit = mem?.unlimited ? 0 : (mem?.limit ?? 0)
      quota.blockUsed = block?.used ?? 0
      quota.blockLimit = block?.unlimited ? 0 : (block?.limit ?? 0)
    } catch {
      if (form.accountId !== accountId) return
      quota.ocpuLimit = 0
      quota.memLimit = 0
      quota.blockLimit = 0
    }
  }

  let optionSeq = 0
  let shapesKey = ''

  async function loadShapes() {
    if (!form.accountId || !region.value) return
    const key = `${form.accountId}|${region.value}|${form.ad}`
    if (key === shapesKey) return
    shapesKey = key
    if (form.ad && !ads.value.some(a => a.name === form.ad)) {
      shapesKey = ''
      return
    }
    try {
      const { shapes: list } = await launchApi.shapes(form.accountId, region.value, form.ad || undefined)
      if (key !== shapesKey) return
      shapes.value = list
    } catch (err) {
      if (key !== shapesKey) return
      optionError.value = t.createInst.shapesFailed(errorText(err))
      shapes.value = []
      shapesKey = ''
    }
  }

  async function loadRegionOptions() {
    if (!form.accountId || !region.value) return
    const seq = ++optionSeq
    const accountId = form.accountId
    const regionName = region.value
    loadingAds.value = true
    optionError.value = ''
    try {
      const adResult = await launchApi.availabilityDomains(accountId, regionName)
      if (seq !== optionSeq) return
      ads.value = adResult.availabilityDomains
      if (!ads.value.some(a => a.name === form.ad)) {
        form.ad = ads.value[0]?.name ?? ''
      }
      await loadShapes()
    } catch (err) {
      if (seq !== optionSeq) return
      optionError.value = t.createInst.adsFailed(errorText(err))
      ads.value = []
      shapes.value = []
      shapesKey = ''
    } finally {
      if (seq === optionSeq) loadingAds.value = false
    }
  }

  async function loadImages() {
    if (!form.accountId || !region.value || !form.shape) return
    const key = `${form.accountId}|${region.value}|${form.shape}`
    loadingImages.value = true
    try {
      const { images: list } = await launchApi.images(form.accountId, region.value, form.shape)
      if (key !== `${form.accountId}|${region.value}|${form.shape}`) return
      images.value = list
      if (!list.some(i => i.id === form.imageId)) {
        const ubuntu = list.find(i => i.operatingSystem.toLowerCase().includes('ubuntu'))
        form.imageId = (ubuntu ?? list[0])?.id ?? ''
      }
    } catch (err) {
      if (key !== `${form.accountId}|${region.value}|${form.shape}`) return
      optionError.value = t.createInst.imagesFailed(errorText(err))
      form.imageId = ''
      images.value = []
    } finally {
      loadingImages.value = false
    }
  }

  async function loadSubnets() {
    if (!form.accountId || !region.value) return
    const key = `${form.accountId}|${region.value}`
    loadingSubnets.value = true
    try {
      const { subnets: list } = await network.subnets(form.accountId, region.value)
      if (key !== `${form.accountId}|${region.value}`) return
      subnets.value = (list ?? []).filter(sn => sn.lifecycleState === 'AVAILABLE')
      if (form.subnetId && !subnets.value.some(sn => sn.id === form.subnetId)) {
        pickSubnet('')
      }
    } catch {
      subnets.value = []
    } finally {
      loadingSubnets.value = false
    }
  }

  function pickSubnet(id: string) {
    form.subnetId = id
    form.autoVcn = id === ''
  }

  function pickShape(name: string) {
    const sh = shapes.value.find(x => x.shape === name)
    if (!sh) return
    form.shape = sh.shape
    form.baseline = ''
    if (sh.isFlexible) {
      const minC = Math.max(1, Math.ceil(sh.ocpuOptions?.min ?? 1))
      form.ocpu = minC
      const perOcpu = Math.min(sh.memoryOptions?.maxPerOcpuInGBs ?? 6, 6)
      form.memGb = Math.max(sh.memoryOptions?.minInGBs ?? 1, minC * perOcpu)
    } else {
      form.ocpu = sh.ocpus
      form.memGb = sh.memoryInGBs
    }
    void loadImages()
  }

  function onOcpu(v: number) {
    form.ocpu = v
    if (form.memGb > v * maxPerOcpu.value) form.memGb = v * maxPerOcpu.value
    if (form.memGb < minMem.value) form.memGb = minMem.value
  }

  function pickPreset(p: LaunchPresetDTO) {
    form.shape = p.shape
    form.baseline = ''
    form.ocpu = p.ocpus
    form.memGb = p.memoryInGbs
    form.bootGb = p.bootGb
    void loadImages()
  }

  const imageLabel = (im: ImageDTO) =>
    im.displayName || `${im.operatingSystem} ${im.operatingSystemVersion}`

  const osFilter = ref('')
  const latestOnly = ref(true)

  function imageFamily(im: ImageDTO): string {
    const name = im.displayName || ''
    const stripped = name.replace(/-\d{4}\.\d{2}\.\d{2}-\d+$/, '')
    return stripped || `${im.operatingSystem} ${im.operatingSystemVersion}`
  }

  const osFiltered = computed(() =>
    osFilter.value ? images.value.filter(i => i.operatingSystem === osFilter.value) : images.value
  )

  const visibleImages = computed(() => {
    if (!latestOnly.value) return osFiltered.value
    const newest = new Map<string, ImageDTO>()
    for (const im of osFiltered.value) {
      const key = imageFamily(im)
      const prev = newest.get(key)
      if (!prev || new Date(im.timeCreated) > new Date(prev.timeCreated)) newest.set(key, im)
    }
    return [...newest.values()]
  })

  const hiddenBuilds = computed(() => osFiltered.value.length - visibleImages.value.length)

  const osFamilies = computed(() => {
    const count = new Map<string, number>()
    for (const im of images.value) {
      count.set(im.operatingSystem, (count.get(im.operatingSystem) ?? 0) + 1)
    }
    return [...count.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([os, n]) => ({ os, n }))
  })

  const selectedImage = computed(() => images.value.find(i => i.id === form.imageId))

  async function next() {
    if (!canNext.value || submitting.value) return
    if (step.value < STEPS.value.length - 1) {
      step.value++
      if (step.value === 2) await Promise.all([loadImages(), loadSubnets()])
      return
    }

    const drawer = state.drawer
    const template = templateSnapshot()
    const hunt = mode.value === 'hunt'
    const common = {
      accountId: form.accountId,
      region: region.value,
      displayName: form.name.trim(),
      shape: form.shape,
      ocpus: form.ocpu,
      memoryInGbs: form.memGb,
      baselineOcpuUtilization: canBurst.value && form.baseline ? form.baseline : undefined,
      imageId: form.imageId,
      bootVolumeGb: form.bootGb,
      subnetId: form.subnetId || undefined,
      autoCreateNetwork: form.autoVcn,
      assignPublicIp: form.publicIp,
      enableIpv6: form.ipv6,
      sshPublicKey: form.sshKey.trim() || undefined,
      cloudInit: form.cloudInit.trim() || undefined
    }
    const request = snapshot(hunt ? {
      mode: 'hunt' as const,
      body: {
        ...common,
        name: common.displayName,
        availabilityDomains: form.ad ? [form.ad] : undefined,
        intervalSeconds: huntForm.intervalSeconds,
        precheckCapacity: huntForm.precheckCapacity,
        maxAttempts: huntForm.maxAttempts || undefined,
        expiresInHours: huntForm.expiresInHours
      }
    } : {
      mode: 'now' as const,
      body: { ...common, availabilityDomain: form.ad }
    })
    const risk = intervalTooFast.value
      ? t.createInst.riskBody(huntForm.intervalSeconds, WARN_INTERVAL)
      : ''
    ask({
      level: 2,
      target: targetLabel(account.value.code, common.region, common.displayName),
      title: hunt ? t.createInst.huntTitle : t.createInst.title,
      body: hunt
        ? t.createInst.huntBody(huntForm.intervalSeconds, common.shape, durationText(huntForm.expiresInHours), risk)
        : `${common.shape} · ${common.ocpus} OCPU / ${common.memoryInGbs} GB · ${common.bootVolumeGb} GB · ${t.createInst.nowSub}`,
      okLabel: hunt ? (risk ? t.createInst.huntRiskOk : t.createInst.huntCreate) : t.createInst.title,
      onConfirm: async () => {
        submitting.value = true
        try {
          if (request.mode === 'hunt') {
            const res = await huntApi.create(request.body)
            toast({ tone: 'accent', title: t.createInst.huntStarted, body: res.notice }, 9000)
          } else if (!await launchInstance(request.body)) return
          saveFormTemplate('create_instance', template)
          if (drawer?.kind !== 'create-instance' || form.accountId !== common.accountId ||
              region.value !== common.region || form.name.trim() !== common.displayName) return
          if (closeDrawerIf(drawer) && hunt) void router.push('/hunt')
        } catch (err) {
          toastError(hunt ? t.createInst.huntFailed : t.store.launchFailed, err)
        } finally {
          submitting.value = false
        }
      }
    })
  }

  function autoName(r: string): string {
    const abbr = (r.split('-')[1] ?? '').slice(0, 3).toLowerCase() || 'oci'
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), b => chars[b % chars.length] ?? 'a').join('')
    return `${abbr}-${rand}`
  }

  let lastAutoName = ''
  function refreshAutoName() {
    if (form.name && form.name !== lastAutoName) return
    lastAutoName = autoName(region.value)
    form.name = lastAutoName
  }

  onMounted(async () => {
    applySavedLaunchTemplate()
    mode.value = defaultLaunchMode()
    const probe = state.drawer?.kind === 'create-instance' && state.drawer.hunt
    if (probe && usableAccounts.value.some(a => a.id === probe.accountId) &&
        (!state.accountFilter.size || state.accountFilter.has(probe.accountId)) &&
        (!state.regionFilter.size || state.regionFilter.has(probe.region))) {
      Object.assign(form, {
        accountId: probe.accountId, region: probe.region, ad: probe.ad, shape: probe.shape,
        ocpu: probe.ocpus ?? 1, memGb: probe.memoryGb ?? 1
      })
      mode.value = 'hunt'
    }
    await Promise.all([loadPresets(), loadHuntLimits()])
    if (!form.region) form.region = getDefaultScopedRegion(account.value.regions, state)
    await Promise.all([loadRegionOptions(), loadQuota()])
    if (!form.name) refreshAutoName()
  })

  watch(() => scopeKey(usableAccounts.value, state), () => {
    Object.assign(form, resolveDefaultAccountScope(usableAccounts.value, state, form))
  })
  watch(() => form.accountId, () => {
    form.region = getDefaultScopedRegion(accountById(form.accountId).regions, state, form.region)
    void loadQuota()
  })
  watch([() => form.accountId, () => form.region], () => {
    optionSeq++
    step.value = 0
    ads.value = []
    images.value = []
    subnets.value = []
    form.imageId = ''
    form.subnetId = ''
    form.autoVcn = true
    void loadRegionOptions()
  })
  watch(region, refreshAutoName)
  watch(() => form.ad, () => void loadShapes())
  watch(() => form.shape, () => {
    if (step.value >= 2) void loadImages()
  })

  return {
    state,
    closeDrawer,
    STEPS,
    step,
    submitting,
    mode,
    huntForm,
    minInterval,
    intervalTooFast,
    DURATION_PRESETS,
    customDuration,
    durationText,
    pickDuration,
    intervalHint,
    form,
    presets,
    ads,
    shapes,
    images,
    subnets,
    loadingSubnets,
    quota,
    loadingAds,
    loadingImages,
    optionError,
    account,
    region,
    presetUnavailable,
    shapeUnavailable,
    isFlexible,
    isArm,
    isFreeShape,
    shapeGroups,
    burstOptions,
    canBurst,
    pickShape,
    maxPerOcpu,
    maxOcpu,
    maxMem,
    minOcpu,
    minMem,
    remainingOcpu,
    remainingMem,
    maxBootGb,
    overQuota,
    subnetConflict,
    canNext,
    pickSubnet,
    onOcpu,
    pickPreset,
    imageLabel,
    osFilter,
    latestOnly,
    visibleImages,
    hiddenBuilds,
    osFamilies,
    selectedImage,
    templateApplied,
    resetTemplate,
    next
  }
}

export type LaunchDraft = ReturnType<typeof useLaunchDraft>
