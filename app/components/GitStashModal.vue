<script setup lang="ts">
import { shallowRef } from 'vue'
import { Archive, GitBranch, ArrowDownToLine, Upload, Trash2, Eye, Plus, Loader2 } from 'lucide-vue-next'

interface Props {
  open: boolean
}

const props = defineProps<Props>()
const emit = defineEmits<{
  (e: 'update:open', val: boolean): void
}>()

const { stashList, isBusy, refreshStashList, stashSave, stashApply, stashDrop, stashShow, createTag, refreshTags, tagList } = useGitExtras()
const { showAppPrompt, showAppConfirm } = useAppDialog()
const { copyToClipboard } = useTauriPty()

const activeTab = ref<'stash' | 'tag'>('stash')
const preview = shallowRef<{ selector: string; patch: string } | null>(null)
const selectedDiffFile = ref<string | null>(null)
const newTag = ref('')
const MAX_DIFF_LINES = 1000
let previewSeq = 0

interface StashDiffFile {
  name: string
  additions: number
  deletions: number
  lines: string[]
}

const parseDiffSinglePass = (patch: string): { files: StashDiffFile[]; allLines: string[]; totalAdditions: number; totalDeletions: number } => {
  if (!patch) return { files: [], allLines: [], totalAdditions: 0, totalDeletions: 0 }
  const allLines = patch.split('\n')
  const files: StashDiffFile[] = []
  let current: StashDiffFile | null = null
  let hasPlusHeader = false
  let totalAdditions = 0
  let totalDeletions = 0

  for (const line of allLines) {
    if (line.startsWith('diff --git ')) {
      const header = line.slice('diff --git '.length)
      const splitIdx = header.lastIndexOf(' b/')
      const fallbackName = splitIdx !== -1 ? header.slice(splitIdx + 3).trim() : header.trim()
      current = {
        name: fallbackName,
        additions: 0,
        deletions: 0,
        lines: [line]
      }
      hasPlusHeader = false
      files.push(current)
      continue
    }

    if (!current) continue
    current.lines.push(line)

    if (line.startsWith('+++ b/')) {
      current.name = line.slice('+++ b/'.length).trim()
      hasPlusHeader = true
    } else if (line.startsWith('--- a/') && line !== '--- /dev/null' && !hasPlusHeader) {
      current.name = line.slice('--- a/'.length).trim()
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      current.additions++
      totalAdditions++
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      current.deletions++
      totalDeletions++
    }
  }

  return { files, allLines, totalAdditions, totalDeletions }
}

const parsedPreview = computed(() => parseDiffSinglePass(preview.value?.patch || ''))
const parsedDiffFiles = computed<StashDiffFile[]>(() => parsedPreview.value.files)
const totalAdditions = computed(() => parsedPreview.value.totalAdditions)
const totalDeletions = computed(() => parsedPreview.value.totalDeletions)

const rawDiffLines = computed(() => {
  if (selectedDiffFile.value) {
    return parsedDiffFiles.value.find(f => f.name === selectedDiffFile.value)?.lines || []
  }
  return parsedPreview.value.allLines
})

const isDiffTruncated = computed(() => rawDiffLines.value.length > MAX_DIFF_LINES)

const displayedDiffLines = computed(() => {
  return rawDiffLines.value.slice(0, MAX_DIFF_LINES).map((line, idx) => {
    let type: 'add' | 'del' | 'hunk' | 'header' | 'normal' = 'normal'
    if (line.startsWith('+') && !line.startsWith('+++')) type = 'add'
    else if (line.startsWith('-') && !line.startsWith('---')) type = 'del'
    else if (line.startsWith('@@')) type = 'hunk'
    else if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('---') || line.startsWith('+++')) type = 'header'
    return { id: idx, line, type }
  })
})

watch(
  () => props.open,
  (open) => {
    if (open) {
      refreshStashList()
      refreshTags()
    } else {
      previewSeq++
      preview.value = null
      selectedDiffFile.value = null
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  previewSeq++
})

const handleStashSave = async () => {
  const message = await showAppPrompt(
    'Pesan untuk stash (opsional):',
    '',
    'mis. wip: refactor sidebar',
    'Simpan Perubahan',
    'Stash'
  )
  if (message === null) return
  await stashSave(message || undefined)
}

const handleStashDrop = async (selector: string, message: string) => {
  const confirmed = await showAppConfirm(
    `Apakah Anda yakin ingin menghapus stash "${selector}" (${message}) secara permanen?`,
    'Hapus Stash',
    'destructive',
    'Hapus'
  )
  if (!confirmed) return
  const res = await stashDrop(selector)
  if (res !== null && preview.value?.selector === selector) {
    previewSeq++
    preview.value = null
    selectedDiffFile.value = null
  }
}

const handlePreview = async (selector: string) => {
  if (preview.value?.selector === selector) {
    previewSeq++
    preview.value = null
    selectedDiffFile.value = null
    return
  }
  const seq = ++previewSeq
  selectedDiffFile.value = null
  const patch = await stashShow(selector)
  if (seq !== previewSeq || !props.open || patch === null) return
  preview.value = { selector, patch }
}

const handleCreateTag = async () => {
  const name = newTag.value.trim()
  if (!name || isBusy.value) return
  const res = await createTag(name)
  if (res !== null) {
    newTag.value = ''
  }
}
</script>

<template>
  <UiDialog
    :open="open"
    title="Git Stash & Tag"
    description="Simpan perubahan sementara, dan kelola tag repository."
    class="max-w-2xl"
    @update:open="emit('update:open', $event)"
  >
    <div class="space-y-3">
      <div class="flex gap-1 rounded-lg border border-border/50 bg-muted/30 p-1">
        <button
          v-for="tab in [{ key: 'stash', label: 'Stash' }, { key: 'tag', label: 'Tag' }]"
          :key="tab.key"
          :class="[
            'flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
            activeTab === tab.key ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
          ]"
          @click="activeTab = tab.key as 'stash' | 'tag'"
        >
          {{ tab.label }}
        </button>
      </div>

      <!-- STASH -->
      <div v-if="activeTab === 'stash'" class="space-y-2">
        <div class="flex items-center justify-between">
          <p class="text-[11px] text-muted-foreground">
            {{ stashList.length }} stash tersimpan
          </p>
          <UiButton size="sm" class="h-7 gap-1.5 text-xs" :disabled="isBusy" @click="handleStashSave">
            <Plus class="h-3.5 w-3.5" />
            <span>Stash Perubahan</span>
          </UiButton>
        </div>

        <p v-if="stashList.length === 0" class="rounded-md border border-dashed border-border/60 px-3 py-6 text-center text-[11px] text-muted-foreground">
          Belum ada stash.
        </p>

        <div v-else class="max-h-80 space-y-1.5 overflow-y-auto">
          <div
            v-for="entry in stashList"
            :key="entry.selector"
            class="rounded-md border border-border/50 bg-muted/10"
          >
            <div class="flex items-center gap-2 px-2.5 py-2">
              <Archive class="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <div class="min-w-0 flex-1">
                <p class="truncate text-[11px] font-medium text-foreground/90">{{ entry.message }}</p>
                <p class="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <span v-if="entry.branch" class="flex items-center gap-1">
                    <GitBranch class="h-2.5 w-2.5" />{{ entry.branch }}
                  </span>
                  <span>{{ entry.date }}</span>
                </p>
              </div>
              <div class="flex shrink-0 items-center gap-0.5">
                <UiTooltip text="Lihat patch" side="bottom" class="flex-shrink-0">
                  <button
                    class="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    @click="handlePreview(entry.selector)"
                  >
                    <Eye class="h-3.5 w-3.5" />
                  </button>
                </UiTooltip>
                <UiTooltip text="Apply (pertahankan stash)" side="bottom" class="flex-shrink-0">
                  <button
                    class="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    :disabled="isBusy"
                    @click="stashApply(entry.selector, false)"
                  >
                    <ArrowDownToLine class="h-3.5 w-3.5" />
                  </button>
                </UiTooltip>
                <UiTooltip text="Pop (hapus setelah apply)" side="bottom" class="flex-shrink-0">
                  <button
                    class="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    :disabled="isBusy"
                    @click="stashApply(entry.selector, true)"
                  >
                    <Upload class="h-3.5 w-3.5" />
                  </button>
                </UiTooltip>
                <UiTooltip text="Hapus stash" side="bottom" class="flex-shrink-0">
                  <button
                    class="rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                    :disabled="isBusy"
                    @click="handleStashDrop(entry.selector, entry.message)"
                  >
                    <Trash2 class="h-3.5 w-3.5" />
                  </button>
                </UiTooltip>
              </div>
            </div>

            <div v-if="preview?.selector === entry.selector" class="border-t border-border/40 bg-[#090a0f]">
              <div class="flex items-center justify-between px-2.5 py-1.5 border-b border-border/40">
                <div class="flex items-center gap-2">
                  <span class="font-mono text-[10px] text-primary font-semibold">{{ entry.selector }}</span>
                  <div class="flex items-center gap-1.5 text-[10px] font-mono">
                    <span v-if="totalAdditions > 0" class="text-emerald-400 font-semibold">+{{ totalAdditions }}</span>
                    <span v-if="totalDeletions > 0" class="text-rose-400 font-semibold">-{{ totalDeletions }}</span>
                    <span class="text-muted-foreground">({{ parsedDiffFiles.length }} file)</span>
                  </div>
                </div>
                <button
                  class="rounded px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground font-mono"
                  @click="copyToClipboard(preview.patch)"
                >
                  Salin Patch
                </button>
              </div>

              <!-- File Tabs Filter -->
              <div v-if="parsedDiffFiles.length > 1" class="flex items-center gap-1 px-2 py-1 overflow-x-auto no-scrollbar border-b border-border/30 bg-[#0d0e14]">
                <button
                  :class="[
                    'px-2 py-0.5 rounded text-[10px] font-mono transition-colors whitespace-nowrap',
                    selectedDiffFile === null ? 'bg-primary/20 text-primary font-bold' : 'text-muted-foreground hover:text-foreground'
                  ]"
                  @click="selectedDiffFile = null"
                >
                  Semua ({{ parsedDiffFiles.length }})
                </button>
                <button
                  v-for="file in parsedDiffFiles"
                  :key="file.name"
                  :class="[
                    'px-2 py-0.5 rounded text-[10px] font-mono transition-colors flex items-center gap-1 whitespace-nowrap',
                    selectedDiffFile === file.name ? 'bg-primary/20 text-primary font-bold' : 'text-muted-foreground hover:text-foreground'
                  ]"
                  @click="selectedDiffFile = file.name"
                >
                  <span>{{ file.name.split('/').pop() || file.name }}</span>
                  <span class="text-[9px] text-emerald-400">+{{ file.additions }}</span>
                  <span class="text-[9px] text-rose-400">-{{ file.deletions }}</span>
                </button>
              </div>

              <!-- Syntax-Highlighted Diff Line Viewer -->
              <div class="max-h-60 overflow-auto font-mono text-[10.5px] leading-relaxed p-2 space-y-0.5 select-text">
                <div
                  v-for="item in displayedDiffLines"
                  :key="item.id"
                  :class="[
                    'px-1.5 py-0.2 rounded-xs whitespace-pre-wrap break-all',
                    item.type === 'add' ? 'bg-emerald-500/15 text-emerald-300' :
                    item.type === 'del' ? 'bg-rose-500/15 text-rose-300' :
                    item.type === 'hunk' ? 'bg-sky-500/10 text-sky-400 font-semibold text-[10px] my-0.5' :
                    item.type === 'header' ? 'text-muted-foreground/60 text-[10px] italic' : 'text-foreground/80'
                  ]"
                >{{ item.line || ' ' }}</div>
                <div
                  v-if="isDiffTruncated"
                  class="mt-1 px-2 py-1 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] font-sans"
                >
                  Diff terlalu besar ({{ rawDiffLines.length.toLocaleString() }} baris). Menampilkan {{ MAX_DIFF_LINES.toLocaleString() }} baris pertama — gunakan "Salin Patch" untuk melihat seluruh isi.
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- TAG -->
      <div v-else class="space-y-2">
        <div class="flex items-center gap-2">
          <UiInput
            v-model="newTag"
            placeholder="Nama tag, mis. v0.3.0"
            class="h-8 flex-1 font-mono text-xs"
            @keydown.enter="handleCreateTag"
          />
          <UiButton size="sm" class="h-8 shrink-0 gap-1.5 text-xs" :disabled="!newTag.trim() || isBusy" @click="handleCreateTag">
            <Plus class="h-3.5 w-3.5" />
            <span>Buat Tag</span>
          </UiButton>
        </div>

        <p v-if="tagList.length === 0" class="rounded-md border border-dashed border-border/60 px-3 py-6 text-center text-[11px] text-muted-foreground">
          Belum ada tag.
        </p>

        <div v-else class="flex max-h-72 flex-wrap gap-1.5 overflow-y-auto">
          <span
            v-for="tag in tagList"
            :key="tag"
            class="rounded border border-border/50 bg-muted/20 px-2 py-1 font-mono text-[11px] text-foreground/90"
          >
            {{ tag }}
          </span>
        </div>
      </div>

      <p v-if="isBusy" class="flex items-center gap-1.5 text-[10px] text-muted-foreground">
        <Loader2 class="h-3 w-3 animate-spin" />
        Menjalankan operasi git…
      </p>
    </div>
  </UiDialog>
</template>
