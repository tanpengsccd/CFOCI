<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, ref, watch } from 'vue'
import { errorText, terminal as terminalApi } from '@/api'
import type { SftpEntryDTO, SshConnectionDTO } from '@/api/types'
import { fmtDateTime, locale } from '@/i18n'
import { useStore } from '@/store'
import { formatBytes } from '@/lib/format'
import {
  joinSftpPath,
  normalizeSftpPath,
  parentSftpPath,
  splitSftpBreadcrumbs,
  validateSftpEntryName
} from '@/lib/wave3'
import LockedControlGuard from '@/components/cfsmx/LockedControlGuard.vue'
import OverlayDrawer from '@/components/cfsmx/OverlayDrawer.vue'
import SelectMenu from '@/components/SelectMenu.vue'
import EmptyState from '@/components/EmptyState.vue'

const props = defineProps<{
  connections: SshConnectionDTO[]
  websshEnabled: boolean
  lockReason: string
  initialConnectionId?: string
}>()

const emit = defineEmits<{
  requestUnlock: []
}>()

const { ask, toast, toastError } = useStore()
const isEn = computed(() => locale.value === 'en')

const selectedId = ref('')
const currentPath = ref('/')
const pathInput = ref('/')
const entries = ref<SftpEntryDTO[]>([])
const loading = ref(false)
const loadError = ref('')
const uploading = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)

const connGroups = computed(() => [{
  label: isEn.value ? 'SSH Connections' : 'SSH 连接档案',
  options: props.connections.map(c => ({
    value: c.id,
    label: `${c.name} (${c.username}@${c.host}:${c.port})`
  }))
}])

const breadcrumbs = computed(() => splitSftpBreadcrumbs(currentPath.value))

const sortedEntries = computed(() =>
  [...entries.value].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name)
  })
)

let listSeq = 0
async function loadDir(targetPath = currentPath.value) {
  if (!selectedId.value || !props.websshEnabled) return
  const norm = normalizeSftpPath(targetPath)
  const seq = ++listSeq
  loading.value = true
  loadError.value = ''
  try {
    const res = await terminalApi.listFiles(selectedId.value, norm)
    if (seq !== listSeq) return
    currentPath.value = normalizeSftpPath(res.path || norm)
    pathInput.value = currentPath.value
    entries.value = res.items ?? []
  } catch (err) {
    if (seq !== listSeq) return
    loadError.value = errorText(err)
  } finally {
    if (seq === listSeq) loading.value = false
  }
}

watch(
  () => [props.connections, props.initialConnectionId] as const,
  ([list, initId]) => {
    if (initId && list.some(c => c.id === initId)) {
      selectedId.value = initId
      return
    }
    if (!selectedId.value || !list.some(c => c.id === selectedId.value)) {
      selectedId.value = list[0]?.id ?? ''
    }
  },
  { immediate: true }
)

watch([selectedId, () => props.websshEnabled], ([id, enabled]) => {
  if (id && enabled) {
    currentPath.value = '/'
    pathInput.value = '/'
    void loadDir('/')
  } else {
    entries.value = []
  }
}, { immediate: true })

function navigateTo(path: string) {
  void loadDir(path)
}

function goUp() {
  void loadDir(parentSftpPath(currentPath.value))
}

function formatModTime(iso: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : fmtDateTime(d).replace(/\//g, '-')
}

/* ---------- 单层右侧 Sheet（文件编辑 / 新建目录 / 重命名） ---------- */

type SheetMode = null | 'editor' | 'mkdir' | 'rename'
const sheetMode = ref<SheetMode>(null)
const sheetBusy = ref(false)
const sheetError = ref('')

// Editor state
const editFilePath = ref('')
const editContent = ref('')
const editTruncated = ref(false)
const editFileSize = ref(0)

// Mkdir state
const newDirName = ref('')

// Rename state
const renameSource = ref<SftpEntryDTO | null>(null)
const renameTargetPath = ref('')

async function openFileEditor(entry: SftpEntryDTO) {
  if (!selectedId.value || !props.websshEnabled) return
  sheetMode.value = 'editor'
  sheetBusy.value = true
  sheetError.value = ''
  editFilePath.value = entry.path
  editContent.value = ''
  editTruncated.value = false
  editFileSize.value = entry.size
  try {
    const res = await terminalApi.viewFile(selectedId.value, entry.path)
    editFilePath.value = res.path || entry.path
    editContent.value = res.content ?? ''
    editTruncated.value = Boolean(res.truncated)
    editFileSize.value = res.size ?? entry.size
  } catch (err) {
    sheetError.value = errorText(err)
  } finally {
    sheetBusy.value = false
  }
}

async function saveEditedFile() {
  if (!selectedId.value || !editFilePath.value) return
  sheetBusy.value = true
  sheetError.value = ''
  try {
    await terminalApi.writeFile(selectedId.value, editFilePath.value, editContent.value)
    toast({ tone: 'success', title: isEn.value ? 'File saved' : '文件已保存', body: editFilePath.value })
    sheetMode.value = null
    void loadDir(currentPath.value)
  } catch (err) {
    sheetError.value = errorText(err)
  } finally {
    sheetBusy.value = false
  }
}

function openMkdirSheet() {
  newDirName.value = ''
  sheetError.value = ''
  sheetMode.value = 'mkdir'
}

async function submitMkdir() {
  if (!selectedId.value) return
  const err = validateSftpEntryName(newDirName.value, locale.value)
  if (err) {
    sheetError.value = err
    return
  }
  const target = joinSftpPath(currentPath.value, newDirName.value.trim())
  sheetBusy.value = true
  sheetError.value = ''
  try {
    await terminalApi.mkdir(selectedId.value, target)
    toast({ tone: 'success', title: isEn.value ? 'Directory created' : '目录已创建', body: target })
    sheetMode.value = null
    void loadDir(currentPath.value)
  } catch (e) {
    sheetError.value = errorText(e)
  } finally {
    sheetBusy.value = false
  }
}

function openRenameSheet(entry: SftpEntryDTO) {
  renameSource.value = entry
  renameTargetPath.value = entry.path
  sheetError.value = ''
  sheetMode.value = 'rename'
}

async function submitRename() {
  if (!selectedId.value || !renameSource.value) return
  const target = normalizeSftpPath(renameTargetPath.value)
  if (!target || target === '/' || target === renameSource.value.path) {
    sheetError.value = isEn.value ? 'Enter a valid new path.' : '请输入不同于原路径的新路径。'
    return
  }
  sheetBusy.value = true
  sheetError.value = ''
  try {
    await terminalApi.renameFile(selectedId.value, renameSource.value.path, target)
    toast({ tone: 'success', title: isEn.value ? 'Path renamed' : '已重命名', body: target })
    sheetMode.value = null
    void loadDir(currentPath.value)
  } catch (e) {
    sheetError.value = errorText(e)
  } finally {
    sheetBusy.value = false
  }
}

function triggerUpload() {
  fileInputRef.value?.click()
}

async function onFileSelected(ev: Event) {
  const input = ev.target as HTMLInputElement | null
  const file = input?.files?.[0]
  if (!file || !selectedId.value) return
  uploading.value = true
  try {
    const targetPath = joinSftpPath(currentPath.value, file.name)
    const res = await terminalApi.uploadFile(selectedId.value, currentPath.value, file)
    toast({
      tone: 'success',
      title: isEn.value ? 'File uploaded' : '文件上传成功',
      body: res.path || targetPath
    })
    void loadDir(currentPath.value)
  } catch (err) {
    toastError(isEn.value ? 'Upload failed' : '文件上传失败', err)
  } finally {
    uploading.value = false
    if (input) input.value = ''
  }
}

function downloadEntry(entry: SftpEntryDTO) {
  if (!selectedId.value) return
  window.location.href = terminalApi.downloadUrl(selectedId.value, entry.path)
}

function askDeleteEntry(entry: SftpEntryDTO) {
  if (!selectedId.value) return
  const connId = selectedId.value
  ask({
    level: 2,
    title: entry.isDir
      ? (isEn.value ? `Delete directory "${entry.name}"?` : `删除远端目录「${entry.name}」？`)
      : (isEn.value ? `Delete file "${entry.name}"?` : `删除远端文件「${entry.name}」？`),
    body: isEn.value
      ? 'This permanently removes the remote path via SFTP.'
      : '将通过 SFTP 永久删除远端主机上的该路径，请确认后再提交。',
    target: entry.path,
    okLabel: isEn.value ? 'Delete' : '删除',
    onConfirm: async () => {
      try {
        await terminalApi.deleteFile(connId, entry.path)
        toast({ tone: 'success', title: isEn.value ? 'Remote path deleted' : '远端路径已删除', body: entry.path })
        void loadDir(currentPath.value)
      } catch (err) {
        toastError(isEn.value ? 'Delete failed' : '删除失败', err)
      }
    }
  })
}
</script>

<template>
  <div class="space-y-4">
    <section class="card card-pad space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0 flex-1 sm:max-w-sm">
          <SelectMenu
            v-if="connections.length > 0"
            :model-value="selectedId"
            :groups="connGroups"
            :aria-label="isEn ? 'Select SSH profile' : '选择 SSH 连接档案'"
            @update:model-value="v => selectedId = String(v)"
          />
          <p v-else class="m-0 text-xs text-muted-foreground">
            {{ isEn ? 'Create an SSH profile in the WebSSH tab first.' : '请先在「WebSSH 终端」标签页新建至少一个 SSH 连接档案。' }}
          </p>
        </div>

        <LockedControlGuard
          :locked="!websshEnabled || !selectedId"
          :block="false"
          :visible-reason="false"
          :reason="!websshEnabled
            ? lockReason
            : (isEn ? 'Select or create an SSH profile first to manage remote files.' : '请先选择或新建一个 SSH 连接档案后再进行 SFTP 文件操作。')"
          :action-label="!websshEnabled ? (isEn ? 'Enable Master Switch' : '开启总闸') : undefined"
          :action="!websshEnabled ? () => emit('requestUnlock') : undefined"
        >
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" class="btn btn--sm" :disabled="loading" @click="goUp">
              <Icon icon="tabler:arrow-up" width="14" height="14" />
              <span>{{ isEn ? 'Up' : '上级' }}</span>
            </button>
            <button type="button" class="btn btn--sm" :disabled="loading" @click="loadDir(currentPath)">
              <Icon icon="tabler:refresh" width="14" height="14" :class="{ 'animate-spin': loading }" />
              <span>{{ isEn ? 'Refresh' : '刷新' }}</span>
            </button>
            <button type="button" class="btn btn--sm" @click="openMkdirSheet">
              <Icon icon="tabler:folder-plus" width="14" height="14" />
              <span>{{ isEn ? 'New Folder' : '新建目录' }}</span>
            </button>
            <button
              type="button"
              class="btn btn--sm"
              :class="websshEnabled ? 'btn--primary' : ''"
              :disabled="uploading"
              @click="triggerUpload"
            >
              <Icon icon="tabler:upload" width="14" height="14" />
              <span>{{ uploading ? (isEn ? 'Uploading…' : '上传中…') : (isEn ? 'Upload' : '上传文件') }}</span>
            </button>
            <input ref="fileInputRef" type="file" class="hidden" @change="onFileSelected">
          </div>
        </LockedControlGuard>
      </div>

      <div
        v-if="!websshEnabled"
        class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
      >
        {{ lockReason }}
      </div>

      <!-- 面包屑与路径直达（由 LockedControlGuard 统一锁死，零裸 :disabled） -->
      <div class="border-t border-border pt-3">
        <LockedControlGuard
          :locked="!websshEnabled || !selectedId"
          :visible-reason="false"
          :reason="!websshEnabled
            ? lockReason
            : (isEn ? 'Select an SSH profile above to browse remote paths.' : '请先在上方选择 SSH 连接档案后再浏览远端目录。')"
        >
          <div class="flex flex-wrap items-center gap-2">
            <nav aria-label="SFTP path" class="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs">
              <template v-for="(crumb, idx) in breadcrumbs" :key="crumb.path">
                <span v-if="idx > 0" class="text-muted-foreground">/</span>
                <button
                  type="button"
                  class="mono cursor-pointer rounded border-0 bg-transparent px-1.5 py-0.5 hover:bg-muted"
                  :class="idx === breadcrumbs.length - 1 ? 'font-semibold text-foreground' : 'text-muted-foreground'"
                  @click="navigateTo(crumb.path)"
                >
                  {{ crumb.label }}
                </button>
              </template>
            </nav>

            <form class="flex w-full items-center gap-1.5 sm:w-auto" @submit.prevent="navigateTo(pathInput)">
              <input
                v-model="pathInput"
                type="text"
                class="input mono h-8 flex-1 sm:w-56"
                placeholder="/etc"
              >
              <button type="submit" class="btn btn--sm">
                {{ isEn ? 'Go' : '前往' }}
              </button>
            </form>
          </div>
        </LockedControlGuard>
      </div>
    </section>

    <div
      v-if="loadError"
      role="alert"
      class="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
    >
      {{ loadError }}
    </div>

    <section class="card overflow-hidden">
      <div v-if="loading && entries.length === 0" class="py-12 text-center text-xs text-muted-foreground">
        {{ isEn ? 'Listing remote directory…' : '正在通过 SFTP 读取远端目录…' }}
      </div>

      <EmptyState
        v-else-if="sortedEntries.length === 0"
        :title="isEn ? 'Directory is empty' : '当前目录为空'"
        :sub="isEn ? 'Upload files or create a subdirectory above.' : '可通过上方按钮新建目录或上传本地文件。'"
      />

      <template v-else>
        <!-- 桌面表格（数值右对齐 tabular-nums） -->
        <div class="hidden overflow-x-auto md:block">
          <table class="w-full border-collapse text-left text-xs">
            <thead>
              <tr class="border-b border-border bg-muted/50 text-muted-foreground">
                <th class="px-4 py-2.5 font-medium">{{ isEn ? 'Name' : '名称' }}</th>
                <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Mode' : '权限' }}</th>
                <th class="px-3 py-2.5 text-right font-medium">{{ isEn ? 'Size' : '大小' }}</th>
                <th class="px-3 py-2.5 font-medium">{{ isEn ? 'Modified' : '修改时间' }}</th>
                <th class="px-4 py-2.5 text-right font-medium">{{ isEn ? 'Actions' : '操作' }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in sortedEntries"
                :key="item.path"
                class="border-b border-border/60 transition-colors last:border-b-0 hover:bg-muted/40"
              >
                <td class="px-4 py-2.5">
                  <button
                    type="button"
                    class="flex max-w-[340px] cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-foreground hover:text-primary"
                    @click="item.isDir ? navigateTo(item.path) : openFileEditor(item)"
                  >
                    <Icon
                      :icon="item.isDir ? 'tabler:folder' : 'tabler:file-text'"
                      width="16"
                      height="16"
                      class="shrink-0"
                      :class="item.isDir ? 'text-amber-600 dark:text-amber-300' : 'text-muted-foreground'"
                    />
                    <span class="mono truncate font-medium">{{ item.name }}</span>
                  </button>
                </td>
                <td class="mono px-3 py-2.5 text-muted-foreground">{{ item.mode || '—' }}</td>
                <td class="mono px-3 py-2.5 text-right tabular-nums text-foreground">
                  {{ item.isDir ? '—' : formatBytes(item.size) }}
                </td>
                <td class="mono px-3 py-2.5 text-muted-foreground tabular-nums">{{ formatModTime(item.modTime) }}</td>
                <td class="px-4 py-2.5 text-right">
                  <div class="inline-flex items-center gap-1">
                    <button
                      v-if="!item.isDir"
                      type="button"
                      class="btn btn--xs"
                      @click="openFileEditor(item)"
                    >
                      {{ isEn ? 'Edit' : '编辑' }}
                    </button>
                    <button
                      v-if="!item.isDir"
                      type="button"
                      class="btn btn--xs"
                      @click="downloadEntry(item)"
                    >
                      {{ isEn ? 'Download' : '下载' }}
                    </button>
                    <button type="button" class="btn btn--xs" @click="openRenameSheet(item)">
                      {{ isEn ? 'Rename' : '重命名' }}
                    </button>
                    <button type="button" class="btn btn--xs btn--danger" @click="askDeleteEntry(item)">
                      {{ isEn ? 'Delete' : '删除' }}
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 移动端摘要卡（320–390px 零横向溢出） -->
        <div class="divide-y divide-border md:hidden">
          <article v-for="item in sortedEntries" :key="item.path" class="space-y-2 p-3.5">
            <div class="flex items-start justify-between gap-2">
              <button
                type="button"
                class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-foreground"
                @click="item.isDir ? navigateTo(item.path) : openFileEditor(item)"
              >
                <Icon
                  :icon="item.isDir ? 'tabler:folder' : 'tabler:file-text'"
                  width="17"
                  height="17"
                  class="shrink-0"
                  :class="item.isDir ? 'text-amber-600 dark:text-amber-300' : 'text-muted-foreground'"
                />
                <span class="mono break-all text-xs font-semibold">{{ item.name }}</span>
              </button>
              <span class="mono shrink-0 text-xs text-muted-foreground tabular-nums">
                {{ item.isDir ? (isEn ? 'DIR' : '目录') : formatBytes(item.size) }}
              </span>
            </div>

            <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span class="mono">{{ item.mode || '—' }} · {{ formatModTime(item.modTime) }}</span>
              <div class="flex flex-wrap items-center gap-1.5">
                <button v-if="!item.isDir" type="button" class="btn btn--xs" @click="openFileEditor(item)">
                  {{ isEn ? 'Edit' : '编辑' }}
                </button>
                <button v-if="!item.isDir" type="button" class="btn btn--xs" @click="downloadEntry(item)">
                  {{ isEn ? 'Download' : '下载' }}
                </button>
                <button type="button" class="btn btn--xs" @click="openRenameSheet(item)">
                  {{ isEn ? 'Rename' : '重命名' }}
                </button>
                <button type="button" class="btn btn--xs btn--danger" @click="askDeleteEntry(item)">
                  {{ isEn ? 'Delete' : '删除' }}
                </button>
              </div>
            </div>
          </article>
        </div>
      </template>
    </section>

    <!-- 单层右侧 Sheet：在线文件查看/编辑、新建目录、重命名 -->
    <OverlayDrawer
      v-if="sheetMode !== null"
      :width="sheetMode === 'editor' ? 'wide' : 'narrow'"
      :aria-label="sheetMode === 'editor'
        ? (isEn ? 'Edit remote file' : '在线编辑远端文件')
        : sheetMode === 'mkdir'
          ? (isEn ? 'New directory' : '新建远端目录')
          : (isEn ? 'Rename path' : '重命名远端路径')"
      @close="sheetMode = null"
    >
      <div class="flex items-center justify-between border-b border-border px-5 py-4">
        <div class="min-w-0">
          <h2 class="m-0 truncate text-base font-semibold">
            {{
              sheetMode === 'editor'
                ? (isEn ? 'File Viewer & Editor' : '文件查看与在线编辑')
                : sheetMode === 'mkdir'
                  ? (isEn ? 'Create Directory' : '新建目录')
                  : (isEn ? 'Rename Path' : '重命名文件/目录')
            }}
          </h2>
          <p v-if="sheetMode === 'editor'" class="mono m-0 mt-0.5 truncate text-xs text-muted-foreground">
            {{ editFilePath }} · {{ formatBytes(editFileSize) }}
          </p>
        </div>
        <button type="button" class="btn btn--xs" @click="sheetMode = null">
          <Icon icon="tabler:x" width="14" height="14" />
        </button>
      </div>

      <!-- 文件编辑 -->
      <div v-if="sheetMode === 'editor'" class="flex flex-1 flex-col gap-3 overflow-y-auto p-5">
        <div
          v-if="editTruncated"
          class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
        >
          {{ isEn
            ? 'This file was truncated because it exceeds the preview limit. Saving is disabled to prevent data loss; please download instead.'
            : '该文件超过在线预览上限已被截断，为防止覆盖丢失数据已禁止在线保存，请使用下载功能处理。' }}
        </div>

        <div
          v-if="sheetError"
          role="alert"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ sheetError }}
        </div>

        <textarea
          v-model="editContent"
          :readonly="editTruncated || sheetBusy"
          spellcheck="false"
          class="textarea mono min-h-[380px] flex-1 resize-none leading-5"
        />

        <div class="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button type="button" class="btn" @click="sheetMode = null">{{ isEn ? 'Close' : '关闭' }}</button>
          <button
            type="button"
            class="btn btn--primary"
            :disabled="sheetBusy || editTruncated"
            @click="saveEditedFile"
          >
            {{ sheetBusy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save File' : '保存文件') }}
          </button>
        </div>
      </div>

      <!-- 新建目录 -->
      <form v-else-if="sheetMode === 'mkdir'" class="flex flex-1 flex-col gap-4 p-5" @submit.prevent="submitMkdir">
        <div class="field">
          <label for="sftp-mkdir-name">{{ isEn ? 'Directory Name' : '新目录名称' }}</label>
          <input id="sftp-mkdir-name" v-model="newDirName" type="text" class="input mono" placeholder="configs">
          <p class="m-0 text-xs text-muted-foreground">
            {{ isEn ? `Will create under: ${currentPath}` : `将创建于当前目录：${currentPath}` }}
          </p>
        </div>
        <div
          v-if="sheetError"
          role="alert"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ sheetError }}
        </div>
        <div class="mt-auto flex items-center justify-end gap-2 border-t border-border pt-4">
          <button type="button" class="btn" @click="sheetMode = null">{{ isEn ? 'Cancel' : '取消' }}</button>
          <button type="submit" class="btn btn--primary" :disabled="sheetBusy">
            {{ sheetBusy ? (isEn ? 'Creating…' : '创建中…') : (isEn ? 'Create' : '创建目录') }}
          </button>
        </div>
      </form>

      <!-- 重命名 -->
      <form v-else class="flex flex-1 flex-col gap-4 p-5" @submit.prevent="submitRename">
        <div class="field">
          <label>{{ isEn ? 'Current Path' : '原路径' }}</label>
          <input :value="renameSource?.path" type="text" class="input mono" readonly>
        </div>
        <div class="field">
          <label for="sftp-rename-path">{{ isEn ? 'New Path' : '新路径' }}</label>
          <input id="sftp-rename-path" v-model="renameTargetPath" type="text" class="input mono">
        </div>
        <div
          v-if="sheetError"
          role="alert"
          class="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {{ sheetError }}
        </div>
        <div class="mt-auto flex items-center justify-end gap-2 border-t border-border pt-4">
          <button type="button" class="btn" @click="sheetMode = null">{{ isEn ? 'Cancel' : '取消' }}</button>
          <button type="submit" class="btn btn--primary" :disabled="sheetBusy">
            {{ sheetBusy ? (isEn ? 'Renaming…' : '重命名中…') : (isEn ? 'Rename' : '确认重命名') }}
          </button>
        </div>
      </form>
    </OverlayDrawer>
  </div>
</template>
