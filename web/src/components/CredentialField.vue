<script setup lang="ts">
/** §6.6 CredentialField —— 私钥输入：失焦立即打码，无显示/导出入口 */
import { pemIssue } from '@/lib/accountInput'
import { t } from '@/i18n'
import { computed, ref, watch } from 'vue'

const props = defineProps<{ modelValue: string; fingerprint?: string; existing?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [string]; changed: [] }>()

const focused = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const fileError = ref('')
const fileName = ref('')

const filled = computed(() => !!props.modelValue.trim())
const shown = computed(() => (focused.value ? props.modelValue : filled.value ? '•'.repeat(24) : ''))

/**
 * 读取本地 .pem 文件。
 *
 * 文件只在浏览器内存里读一次就丢，不上传原文件——私钥走的还是
 * 保存账号那一条路径（后端加密落库），这里只是替用户省掉打开
 * 文本编辑器再复制粘贴的麻烦。
 */
async function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  // 清掉 value，否则连续选同一个文件不会再触发 change。
  input.value = ''
  if (file) await importFile(file)
}

const hovering = ref(false)
let preserveErrorOnNextEmpty = false

function clear(nextError = '') {
  fileName.value = ''
  fileError.value = nextError
  focused.value = false
  hovering.value = false
  if (fileInput.value) fileInput.value.value = ''
  preserveErrorOnNextEmpty = Boolean(nextError && props.modelValue)
  emit('update:modelValue', '')
  emit('changed')
}
watch(() => props.modelValue, (val) => {
  if (!val) {
    fileName.value = ''
    focused.value = false
    if (fileInput.value) fileInput.value.value = ''
    if (preserveErrorOnNextEmpty) {
      preserveErrorOnNextEmpty = false
    } else {
      fileError.value = ''
    }
  } else {
    preserveErrorOnNextEmpty = false
  }
})
function edit(text: string) {
  fileName.value = ''
  const issue = text.trim() && pemIssue(text)
  fileError.value = issue ? t.ui[issue] : ''
  emit('update:modelValue', text)
}
async function importFile(file: File) {
  hovering.value = false
  if (file.size > 65536) {
    clear(t.ui.pemTooLarge(Math.round(file.size / 1024)))
    return
  }
  try {
    const text = (await file.text()).trim()
    const issue = pemIssue(text)
    if (issue) {
      clear(t.ui[issue])
      return
    }
    edit(text)
    fileName.value = file.name
    emit('changed')
  } catch {
    clear(t.ui.pemReadError)
  }
}
defineExpose({ importFile, reset: () => clear() })
</script>

<template>
  <div class="field dropzone" :class="{ hovering }" @dragenter.prevent="hovering = true"
       @dragover.prevent="hovering = true" @dragleave="hovering = false"
       @drop.prevent.stop="hovering = false; $event.dataTransfer?.files[0] && importFile($event.dataTransfer.files[0])">
    <span class="text-xs" aria-live="polite">{{ hovering ? t.ui.pemRelease : t.ui.pemDrop }} · .pem / .key / .txt</span>
    <div class="cred__label">
      <label for="pem">{{ t.ui.pemLabel }}</label>
      <button type="button" class="cred__upload" @click="fileInput?.click()">
        {{ t.ui.pemFromFile }}
      </button>
      <input ref="fileInput" type="file" class="cred__file"
             accept=".pem,.key,.txt,application/x-pem-file,text/plain"
             @change="onFile" />
    </div>

    <textarea id="pem" class="textarea cred" :class="{ 'is-filled': filled && !focused }"
              :style="{ height: focused ? '140px' : '44px' }"
              :value="shown"
              :placeholder="existing ? t.ui.pemKeepEmpty : '-----BEGIN PRIVATE KEY-----'"
              spellcheck="false" autocomplete="off"
              @focus="focused = true" @blur="focused = false"
              @input="edit(($event.target as HTMLTextAreaElement).value)" />

    <button v-if="modelValue" type="button" class="btn self-start" @click="clear()">{{ t.ui.pemClear }}</button>
    <span v-if="fileError" class="cred__note is-err">{{ fileError }}</span>
    <span v-else class="cred__note" :class="{ 'is-ok': filled }">
      {{ filled
        ? t.ui.pemStored(fingerprint ?? '', fileName)
        : t.ui.pemMaskedNote }}
    </span>
  </div>
</template>

<style scoped>
.dropzone { border: 1px dashed var(--border-control); padding: 12px; border-radius: var(--radius-md); overflow-wrap: anywhere; }
.dropzone.hovering { border: 2px dashed var(--primary); background: var(--accent-soft); color: var(--primary); }
.hovering > * { pointer-events: none; }
@media (max-width: 767px) { .dropzone .cred__upload { min-height: 44px; } }
.cred { transition: height var(--dur-fast) var(--ease-standard); }
.cred.is-filled { border-color: var(--success); }
.cred__label { display: flex; align-items: center; gap: 8px; }
.cred__label > label { flex: 1 1 auto; font-size: 12px; color: var(--muted-foreground); }
.cred__upload {
  flex: none; height: 24px; padding: 0 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--border); background: transparent;
  color: var(--primary); font-size: 12px; cursor: pointer;
}
.cred__upload:hover { border-color: var(--primary); background: var(--accent-soft); }
.cred__file { display: none; }
.cred__note { font-size: 12px; color: var(--text-tertiary); line-height: 16px; }
.cred__note.is-ok { color: var(--success); }
.cred__note.is-err { color: var(--destructive); }
</style>
