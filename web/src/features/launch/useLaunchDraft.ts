import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { locale, t } from '@/i18n'
import { getDefaultScopedRegion, resolveDefaultAccountScope, scopeKey } from '@/lib/accountScope'
import { snapshot, targetLabel } from '@/lib/confirmation'
import { useStore } from '@/store'
import { baselineOptions, shortAd } from '@/lib/adapt'
import { ALWAYS_FREE } from '@/lib/freetier'
import {
  applySafeFormTemplate,
  clearFormTemplate,
  loadFormTemplate,
  saveFormTemplate
} from '@/lib/formTemplate'
import { markHuntDirty, markWorkspaceDirty } from '@/composables/usePageCache'
import { useDebouncedRef } from '@/composables/useDebouncedRef'
import {
  capacity as capacityApi,
  errorText,
  hunt as huntApi,
  insights,
  launch as launchApi,
  network,
  type AvailabilityDomainDTO,
  type CapacityProbeResult,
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
  const isEn = computed(() => locale.value === 'en')

  const drawerCtx = computed(() => (state.drawer?.kind === 'create-instance' ? state.drawer : null))
  const isAccountLocked = computed(() =>
    Boolean(drawerCtx.value?.lockedAccount && drawerCtx.value?.accountId)
  )

  const defaultLaunchMode = (): 'now' | 'hunt' =>
    drawerCtx.value && (drawerCtx.value.defaultMode === 'hunt' || !!drawerCtx.value.hunt)
      ? 'hunt'
      : 'now'

  const mode = ref<'now' | 'hunt'>(defaultLaunchMode())
  const submitting = ref(false)

  /* ---------- 抢机配置（支持同配置多次抢机 targetCount 1-20） ---------- */

  const huntForm = reactive({
    targetCount: 1,
    intervalSeconds: 60,
    expiresInHours: 168,
    maxAttempts: 0,
    precheckCapacity: true
  })

  const minInterval = ref(60)
  const maxTargetCount = ref(20)
  const intervalTooFast = computed(() => huntForm.intervalSeconds < WARN_INTERVAL)

  const DURATION_PRESETS = computed(() => [
    { hours: 24, label: t.createInst.dur1d },
    { hours: 72, label: t.createInst.dur3d },
    { hours: 168, label: t.createInst.dur1w },
    { hours: 720, label: t.createInst.dur1m }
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

  /* ---------- 表单主体 ---------- */

  const usableAccounts = computed(() =>
    state.accounts.filter(a => a.status === 'ok')
  )

  function buildDefaultForm() {
    const baseScope = resolveDefaultAccountScope(usableAccounts.value, state)
    const lockedId = drawerCtx.value?.accountId
    const lockedRegion = drawerCtx.value?.region
    const pickedAccountId = lockedId && state.accounts.some(a => a.id === lockedId)
      ? lockedId
      : baseScope.accountId
    const pickedRegion = lockedRegion || (
      pickedAccountId === baseScope.accountId
        ? baseScope.region
        : getDefaultScopedRegion(accountById(pickedAccountId).regions, state)
    )
    return {
      accountId: pickedAccountId,
      region: pickedRegion,
      /** 'all' 表示全部可用区自动轮询（抢机轮询全部 AD，立即创建自动取首个可用区） */
      adStrategy: 'all',
      ad: '',
      shape: 'VM.Standard.A1.Flex',
      ocpu: ALWAYS_FREE.armOcpus as number,
      memGb: ALWAYS_FREE.armMemoryGB as number,
      baseline: '',
      imageId: '',
      bootGb: 50,
      vpu: 10,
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
        if (isAccountLocked.value && drawerCtx.value?.accountId) {
          return {
            accountId: drawerCtx.value.accountId,
            region: drawerCtx.value.region || getDefaultScopedRegion(accountById(drawerCtx.value.accountId).regions, state),
            ad: '',
            adStrategy: 'all',
            imageId: '',
            subnetId: ''
          }
        }
        return {
          ...resolveDefaultAccountScope(usableAccounts.value, state, merged),
          ad: '',
          adStrategy: 'all',
          imageId: '',
          subnetId: ''
        }
      }
    })
    Object.assign(form, values)
    const rawSavedVpu = stored?.data?.vpu
    const savedVpu = typeof rawSavedVpu === 'number' ? rawSavedVpu : NaN
    form.vpu = [0, 10, 20].includes(savedVpu) ? savedVpu : 10
    const savedInterval = Number(stored?.data?.huntIntervalSeconds)
    const savedExpires = Number(stored?.data?.huntExpiresInHours)
    const savedMaxAttempts = Number(stored?.data?.huntMaxAttempts)
    huntForm.intervalSeconds = Number.isFinite(savedInterval) ? Math.max(WARN_INTERVAL, Math.round(savedInterval)) : 60
    huntForm.expiresInHours = Number.isFinite(savedExpires) && savedExpires > 0 ? Math.round(savedExpires) : 168
    huntForm.maxAttempts = Number.isFinite(savedMaxAttempts) && savedMaxAttempts >= 0 ? Math.round(savedMaxAttempts) : 0
    // 安全默认值复位：预检必须开启、默认抢 1 台防止误连抢多台
    huntForm.precheckCapacity = true
    huntForm.targetCount = 1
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
      vpu: form.vpu,
      huntIntervalSeconds: Math.max(WARN_INTERVAL, Math.round(huntForm.intervalSeconds)),
      huntExpiresInHours: huntForm.expiresInHours,
      huntMaxAttempts: huntForm.maxAttempts
    })
  }

  function resetTemplate() {
    clearFormTemplate('create_instance')
    templateApplied.value = false
    Object.assign(form, buildDefaultForm())
    huntForm.targetCount = 1
    huntForm.intervalSeconds = 60
    huntForm.expiresInHours = 168
    huntForm.maxAttempts = 0
    huntForm.precheckCapacity = true
    mode.value = defaultLaunchMode()
    lastAutoName = ''
    refreshAutoName()
    invalidateProbe()
    void reloadRegionData()
  }

  /* ---------- 区域选项 / 配额 / 实时库存探测 ---------- */

  const presets = ref<LaunchPresetDTO[]>([])
  const ads = ref<AvailabilityDomainDTO[]>([])
  const shapes = ref<ShapeDTO[]>([])
  const images = ref<ImageDTO[]>([])
  const subnets = ref<SubnetDTO[]>([])
  const loadingAds = ref(false)
  const loadingImages = ref(false)
  const loadingSubnets = ref(false)
  const optionError = ref('')

  const quota = reactive({
    loaded: false,
    failed: false,
    ocpuUsed: 0, ocpuLimit: 0,
    memUsed: 0, memLimit: 0,
    blockUsed: 0, blockLimit: 0,
    microUsed: 0, microLimit: 0,
    unlimited: { ocpu: false, mem: false, block: false, micro: false }
  })

  function resetQuotaState() {
    quota.loaded = false
    quota.failed = false
    quota.ocpuUsed = 0
    quota.ocpuLimit = 0
    quota.memUsed = 0
    quota.memLimit = 0
    quota.blockUsed = 0
    quota.blockLimit = 0
    quota.microUsed = 0
    quota.microLimit = 0
    quota.unlimited.ocpu = false
    quota.unlimited.mem = false
    quota.unlimited.block = false
    quota.unlimited.micro = false
  }

  function invalidateProbe() {
    probeSeq++
    probing.value = false
    probeResult.value = null
    probeError.value = ''
  }

  function resetRegionDependents() {
    optionSeq++
    imagesSeq++
    subnetsSeq++
    shapesKey = ''
    loadingAds.value = false
    loadingImages.value = false
    loadingSubnets.value = false
    ads.value = []
    shapes.value = []
    images.value = []
    subnets.value = []
    form.ad = ''
    form.adStrategy = 'all'
    form.imageId = ''
    form.subnetId = ''
    form.autoVcn = true
    osFilter.value = ''
    imageSearch.value = ''
    invalidateProbe()
    optionError.value = ''
  }

  const probing = ref(false)
  const probeResult = ref<CapacityProbeResult | null>(null)
  const probeError = ref('')

  const account = computed(() => accountById(form.accountId))
  const region = computed(() => form.region || getDefaultScopedRegion(account.value.regions, state))
  const effectiveAd = computed(() => {
    if (form.adStrategy !== 'all' && ads.value.some(a => a.name === form.adStrategy)) {
      return form.adStrategy
    }
    return form.ad || ads.value[0]?.name || ''
  })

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

  const burstOptions = computed(() => baselineOptions(selectedShape.value?.baselineOcpuUtilizations))
  const canBurst = computed(() => burstOptions.value.length > 1)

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

  const remainingOcpu = computed(() =>
    !quota.unlimited.ocpu && quota.ocpuLimit > 0 ? Math.max(0, quota.ocpuLimit - quota.ocpuUsed) : null
  )
  const remainingMem = computed(() =>
    !quota.unlimited.mem && quota.memLimit > 0 ? Math.max(0, quota.memLimit - quota.memUsed) : null
  )
  const remainingBlock = computed(() =>
    !quota.unlimited.block && quota.blockLimit > 0 ? Math.max(0, quota.blockLimit - quota.blockUsed) : null
  )
  const remainingMicro = computed(() =>
    !quota.unlimited.micro && quota.microLimit > 0 ? Math.max(0, quota.microLimit - quota.microUsed) : null
  )

  const maxBootGb = computed(() => {
    if (quota.unlimited.block || !quota.blockLimit) return SLIDER_MAX_BOOT_GB
    const remaining = Math.max(0, quota.blockLimit - quota.blockUsed)
    return Math.max(50, Math.min(SLIDER_MAX_BOOT_GB, remaining))
  })

  const overQuota = computed(() => {
    if (!isArm.value || quota.unlimited.ocpu || quota.unlimited.mem || quota.ocpuLimit === 0) return false
    return form.ocpu > (remainingOcpu.value ?? 0) || form.memGb > (remainingMem.value ?? 0)
  })

  const subnetConflict = computed(() => {
    if (!form.subnetId || !form.publicIp) return ''
    const sn = subnets.value.find(x => x.id === form.subnetId)
    if (!sn?.prohibitPublicIpOnVnic) return ''
    return t.createInst.subnetConflict(sn.displayName)
  })

  const targetCountError = computed(() => {
    if (mode.value !== 'hunt') return ''
    const n = Number(huntForm.targetCount)
    if (!Number.isInteger(n) || n < 1 || n > maxTargetCount.value) {
      return isEn.value
        ? `Target count must be an integer between 1 and ${maxTargetCount.value}.`
        : `目标抢机台数须为 1–${maxTargetCount.value} 之间的整数。`
    }
    return ''
  })

  const canSubmit = computed(() => {
    if (!form.accountId || !usableAccounts.value.some(a => a.id === form.accountId)) return false
    if (!region.value || !effectiveAd.value || loadingAds.value) return false
    if (shapeUnavailable.value || loadingImages.value || loadingSubnets.value) return false
    if (!form.imageId || !!subnetConflict.value) return false
    if (!form.name.trim()) return false
    if (mode.value === 'now' && overQuota.value) return false
    if (mode.value === 'hunt') {
      if (huntForm.intervalSeconds < minInterval.value) return false
      if (targetCountError.value) return false
    }
    return true
  })

  async function loadHuntLimits() {
    try {
      const { limits } = await huntApi.list()
      if (limits?.minIntervalSeconds > 0) minInterval.value = Math.max(60, limits.minIntervalSeconds)
      if (limits?.maxTargetCount && limits.maxTargetCount > 0) maxTargetCount.value = limits.maxTargetCount
    } catch {
      // keep safe defaults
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
    if (!accountId) {
      quota.loaded = true
      return
    }
    quota.loaded = false
    quota.failed = false
    try {
      const { quotas } = await insights.quota(accountId)
      if (form.accountId !== accountId) return
      const items = quotas[0]?.items ?? []
      const find = (key: string) => items.find(i => i.key === key && i.known)
      const cores = find('ocpu')
      const mem = find('memory')
      const block = find('block')
      const micro = find('micro')
      quota.unlimited.ocpu = Boolean(cores?.unlimited)
      quota.unlimited.mem = Boolean(mem?.unlimited)
      quota.unlimited.block = Boolean(block?.unlimited)
      quota.unlimited.micro = Boolean(micro?.unlimited)
      quota.ocpuUsed = cores?.used ?? 0
      quota.ocpuLimit = cores?.unlimited ? 0 : (cores?.limit ?? 0)
      quota.memUsed = mem?.used ?? 0
      quota.memLimit = mem?.unlimited ? 0 : (mem?.limit ?? 0)
      quota.blockUsed = block?.used ?? 0
      quota.blockLimit = block?.unlimited ? 0 : (block?.limit ?? 0)
      quota.microUsed = micro?.used ?? account.value.quota.microUsed ?? 0
      quota.microLimit = micro?.unlimited ? 0 : (micro?.limit ?? account.value.quota.microLimit ?? 0)
      quota.loaded = true
    } catch {
      if (form.accountId !== accountId) return
      quota.unlimited.ocpu = false
      quota.unlimited.mem = false
      quota.unlimited.block = false
      quota.unlimited.micro = false
      quota.ocpuLimit = 0
      quota.memLimit = 0
      quota.blockLimit = 0
      quota.microLimit = 0
      quota.failed = true
      quota.loaded = true
    }
  }

  let optionSeq = 0
  let imagesSeq = 0
  let subnetsSeq = 0
  let probeSeq = 0
  let shapesKey = ''

  async function loadShapes() {
    if (!form.accountId || !region.value) return
    const adParam = effectiveAd.value
    const key = `${form.accountId}|${region.value}|${adParam}`
    if (key === shapesKey) return
    shapesKey = key
    try {
      const { shapes: list } = await launchApi.shapes(form.accountId, region.value, adParam || undefined)
      if (key !== shapesKey) return
      shapes.value = list
    } catch (err) {
      if (key !== shapesKey) return
      optionError.value = t.createInst.shapesFailed(errorText(err))
      shapes.value = []
      shapesKey = ''
    }
  }

  async function loadImages() {
    if (!form.accountId || !region.value || !form.shape) return
    const seq = ++imagesSeq
    const key = `${form.accountId}|${region.value}|${form.shape}`
    loadingImages.value = true
    try {
      const { images: list } = await launchApi.images(form.accountId, region.value, form.shape)
      if (seq !== imagesSeq || key !== `${form.accountId}|${region.value}|${form.shape}`) return
      images.value = list
      if (!list.some(i => i.id === form.imageId)) {
        const ubuntu = list.find(i => i.operatingSystem.toLowerCase().includes('ubuntu'))
        form.imageId = (ubuntu ?? list[0])?.id ?? ''
      }
    } catch (err) {
      if (seq !== imagesSeq || key !== `${form.accountId}|${region.value}|${form.shape}`) return
      optionError.value = t.createInst.imagesFailed(errorText(err))
      form.imageId = ''
      images.value = []
    } finally {
      if (seq === imagesSeq && key === `${form.accountId}|${region.value}|${form.shape}`) {
        loadingImages.value = false
      }
    }
  }

  async function loadSubnets() {
    if (!form.accountId || !region.value) return
    const seq = ++subnetsSeq
    const key = `${form.accountId}|${region.value}`
    loadingSubnets.value = true
    try {
      const { subnets: list } = await network.subnets(form.accountId, region.value)
      if (seq !== subnetsSeq || key !== `${form.accountId}|${region.value}`) return
      subnets.value = (list ?? []).filter(sn => sn.lifecycleState === 'AVAILABLE')
      if (form.subnetId && !subnets.value.some(sn => sn.id === form.subnetId)) {
        pickSubnet('')
      }
    } catch {
      if (seq !== subnetsSeq || key !== `${form.accountId}|${region.value}`) return
      subnets.value = []
    } finally {
      if (seq === subnetsSeq && key === `${form.accountId}|${region.value}`) {
        loadingSubnets.value = false
      }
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
      if (form.adStrategy !== 'all' && !ads.value.some(a => a.name === form.adStrategy)) {
        form.adStrategy = 'all'
      }
      await Promise.all([loadShapes(), loadImages(), loadSubnets()])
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

  async function reloadRegionData() {
    await Promise.all([loadRegionOptions(), loadQuota()])
  }

  async function probeLiveCapacity() {
    if (!form.accountId || !region.value || !form.shape || probing.value) return
    const seq = ++probeSeq
    probing.value = true
    probeError.value = ''
    probeResult.value = null
    try {
      const res = await capacityApi.probe({
        accountId: form.accountId,
        region: region.value,
        shape: form.shape,
        ocpus: isFlexible.value ? form.ocpu : undefined,
        memoryGb: isFlexible.value ? form.memGb : undefined
      })
      if (seq !== probeSeq) return
      probeResult.value = res
    } catch (err) {
      if (seq !== probeSeq) return
      probeError.value = errorText(err)
      toastError(isEn.value ? 'Capacity probe failed' : '探测实时库存失败', err)
    } finally {
      if (seq === probeSeq) probing.value = false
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

  function pickPreset(p: { shape: string; ocpus: number; memoryInGbs: number; bootGb?: number }) {
    form.shape = p.shape
    form.baseline = ''
    form.ocpu = p.ocpus
    form.memGb = p.memoryInGbs
    if (p.bootGb) form.bootGb = p.bootGb
    void loadImages()
  }

  const imageLabel = (im: ImageDTO) =>
    im.displayName || `${im.operatingSystem} ${im.operatingSystemVersion}`

  const osFilter = ref('')
  const imageSearch = ref('')
  const {
    debounced: debouncedImageSearch,
    onCompositionStart: onImageSearchCompositionStart,
    onCompositionEnd: onImageSearchCompositionEnd
  } = useDebouncedRef(imageSearch, 180)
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
    let base = osFiltered.value
    if (latestOnly.value) {
      const newest = new Map<string, ImageDTO>()
      for (const im of base) {
        const key = imageFamily(im)
        const prev = newest.get(key)
        if (!prev || new Date(im.timeCreated) > new Date(prev.timeCreated)) newest.set(key, im)
      }
      base = [...newest.values()]
    }
    const q = debouncedImageSearch.value.trim().toLowerCase()
    if (!q) return base
    return base.filter(im =>
      `${im.displayName} ${im.operatingSystem} ${im.operatingSystemVersion}`.toLowerCase().includes(q)
    )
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

  async function submit() {
    if (!canSubmit.value || submitting.value) return
    const drawer = state.drawer
    const template = templateSnapshot()
    const isHunt = mode.value === 'hunt'
    const adList = form.adStrategy === 'all'
      ? (ads.value.length ? ads.value.map(a => a.name) : undefined)
      : [form.adStrategy]
    const targetCount = Math.max(1, Math.min(maxTargetCount.value, Math.round(Number(huntForm.targetCount) || 1)))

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
      vpu: form.vpu,
      subnetId: form.subnetId || undefined,
      autoCreateNetwork: form.autoVcn,
      assignPublicIp: form.publicIp,
      enableIpv6: form.ipv6,
      sshPublicKey: form.sshKey.trim() || undefined,
      cloudInit: form.cloudInit.trim() || undefined
    }

    const needsPaidConfirm = !isHunt && (
      !isFreeShape.value
      || form.vpu >= 20
      || (isArm.value && (
        (remainingOcpu.value !== null ? form.ocpu > remainingOcpu.value : form.ocpu > ALWAYS_FREE.armOcpus)
        || (remainingMem.value !== null ? form.memGb > remainingMem.value : form.memGb > ALWAYS_FREE.armMemoryGB)
      ))
      || (form.shape === 'VM.Standard.E2.1.Micro' && remainingMicro.value !== null && remainingMicro.value < 1)
      || (remainingBlock.value !== null ? form.bootGb > remainingBlock.value : form.bootGb > ALWAYS_FREE.blockGB)
    )

    const request = snapshot(isHunt ? {
      mode: 'hunt' as const,
      body: {
        ...common,
        name: common.displayName,
        targetCount,
        availabilityDomains: adList,
        intervalSeconds: huntForm.intervalSeconds,
        precheckCapacity: huntForm.precheckCapacity,
        maxAttempts: huntForm.maxAttempts || undefined,
        expiresInHours: huntForm.expiresInHours
      }
    } : {
      mode: 'now' as const,
      body: {
        ...common,
        availabilityDomain: effectiveAd.value,
        ...(needsPaidConfirm ? { allowPaid: true } : {})
      }
    })

    const risk = intervalTooFast.value
      ? t.createInst.riskBody(huntForm.intervalSeconds, WARN_INTERVAL)
      : ''
    const adNote = form.adStrategy === 'all'
      ? (isEn.value ? 'All ADs round-robin' : '全部可用区轮询')
      : shortAd(effectiveAd.value)
    const countNote = isHunt && targetCount > 1
      ? (isEn.value ? ` · Target ${targetCount} instances` : ` · 目标连抢 ${targetCount} 台`)
      : ''
    const paidNote = needsPaidConfirm
      ? (isEn.value
        ? ' · Paid resource warning: exceeds Always Free shape/VPU/quota, confirm to proceed as paid.'
        : ' · 付费提示：当前规格、VPU 或容量超出 Always Free 免费范围，确认即按付费创建。')
      : ''

    ask({
      level: 2,
      target: targetLabel(account.value.code, common.region, common.displayName),
      title: isHunt ? t.createInst.huntTitle : t.createInst.title,
      body: isHunt
        ? `${t.createInst.huntBody(huntForm.intervalSeconds, common.shape, durationText(huntForm.expiresInHours), risk)} · ${adNote}${countNote}`
        : `${common.shape} · ${common.ocpus} OCPU / ${common.memoryInGbs} GB · ${common.bootVolumeGb} GB (${common.vpu} VPU) · ${adNote}${paidNote}`,
      okLabel: isHunt ? (risk ? t.createInst.huntRiskOk : t.createInst.huntCreate) : t.createInst.title,
      onConfirm: async () => {
        submitting.value = true
        try {
          if (request.mode === 'hunt') {
            const res = await huntApi.create(request.body)
            markHuntDirty(common.accountId)
            toast({ tone: 'accent', title: t.createInst.huntStarted, body: res.notice }, 9000)
          } else {
            if (!await launchInstance(request.body)) {
              return
            }
            markWorkspaceDirty(common.accountId)
          }
          saveFormTemplate('create_instance', template)
          if (drawer?.kind !== 'create-instance' || form.accountId !== common.accountId ||
              region.value !== common.region || form.name.trim() !== common.displayName) return
          if (closeDrawerIf(drawer) && isHunt) void router.push('/tasks')
        } catch (err) {
          toastError(isHunt ? t.createInst.huntFailed : t.store.launchFailed, err)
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
    const probe = drawerCtx.value?.hunt
    if (probe && usableAccounts.value.some(a => a.id === probe.accountId)) {
      Object.assign(form, {
        accountId: probe.accountId,
        region: probe.region,
        adStrategy: probe.ad || 'all',
        ad: probe.ad,
        shape: probe.shape,
        ocpu: probe.ocpus ?? 1,
        memGb: probe.memoryGb ?? 1
      })
      mode.value = 'hunt'
    }
    await Promise.all([loadPresets(), loadHuntLimits()])
    if (!form.region) form.region = getDefaultScopedRegion(account.value.regions, state)
    await reloadRegionData()
    if (!form.name) refreshAutoName()
  })

  watch(() => scopeKey(usableAccounts.value, state), () => {
    if (isAccountLocked.value) return
    Object.assign(form, resolveDefaultAccountScope(usableAccounts.value, state, form))
  })
  watch(() => form.accountId, () => {
    resetQuotaState()
    resetRegionDependents()
    if (isAccountLocked.value && drawerCtx.value?.region) {
      form.region = drawerCtx.value.region
    } else {
      form.region = getDefaultScopedRegion(accountById(form.accountId).regions, state, form.region)
    }
    void loadQuota()
  })
  watch([() => form.accountId, () => form.region], () => {
    resetRegionDependents()
    void loadRegionOptions()
  })
  watch(region, refreshAutoName)
  watch(() => form.adStrategy, () => {
    if (form.adStrategy !== 'all') form.ad = form.adStrategy
    invalidateProbe()
    void loadShapes()
  })
  watch(() => form.shape, () => {
    form.imageId = ''
    invalidateProbe()
    void loadImages()
  })
  watch([() => form.ocpu, () => form.memGb], () => {
    invalidateProbe()
  })

  return {
    state,
    closeDrawer,
    isAccountLocked,
    submitting,
    mode,
    huntForm,
    minInterval,
    maxTargetCount,
    intervalTooFast,
    targetCountError,
    DURATION_PRESETS,
    customDuration,
    durationText,
    pickDuration,
    intervalHint,
    usableAccounts,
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
    effectiveAd,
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
    remainingBlock,
    remainingMicro,
    maxBootGb,
    overQuota,
    subnetConflict,
    canSubmit,
    probing,
    probeResult,
    probeError,
    probeLiveCapacity,
    pickSubnet,
    onOcpu,
    pickPreset,
    imageLabel,
    osFilter,
    imageSearch,
    onImageSearchCompositionStart,
    onImageSearchCompositionEnd,
    latestOnly,
    visibleImages,
    hiddenBuilds,
    osFamilies,
    selectedImage,
    templateApplied,
    resetTemplate,
    submit
  }
}

export type LaunchDraft = ReturnType<typeof useLaunchDraft>
