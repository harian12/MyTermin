<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import {
  Search,
  FolderOpen,
  Loader2,
  CaseSensitive,
  Replace,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  X
} from 'lucide-vue-next'
import { useProjectExplorer, type SearchResultItem } from '~/composables/useProjectExplorer'
import { useEditorStore } from '~/composables/useEditorStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useAppDialog } from '~/composables/useAppDialog'
import { getFileIcon } from '~/utils/fileIcons'

const MODAL_ID = 'global-search-modal'
const MAX_RESULTS = 200

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'update:open', val: boolean): void
}>()

const { searchInFiles, cancelSearch, replaceInFiles } = useProjectExplorer()
const { openFiles, openFileAtPosition, reloadFileIfClean } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { showAppAlert, showAppConfirm } = useAppDialog()
const { pushModal, removeModal, isTopModal } = useModalStack()

const searchQuery = ref('')
const replaceQuery = ref('')
const isReplaceOpen = ref(false)
const matchCase = ref(false)
const isSearching = ref(false)
const isReplacing = ref(false)
const replaceNotification = ref<string | null>(null)
const results = ref<SearchResultItem[]>([])
const selectedIndex = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const listContainerRef = ref<HTMLElement | null>(null)
let searchTimeout: ReturnType<typeof setTimeout> | null = null
let notificationTimeout: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const normPathLower = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

const displayResults = computed(() =>
  results.value.map(item => ({
    item,
    iconMeta: getFileIcon(item.rel_path)
  }))
)

const isTruncated = computed(() => results.value.length >= MAX_RESULTS)

const showReplaceNotification = (msg: string, duration = 3000) => {
  replaceNotification.value = msg
  if (notificationTimeout) clearTimeout(notificationTimeout)
  notificationTimeout = setTimeout(() => {
    replaceNotification.value = null
    notificationTimeout = null
  }, duration)
}

const clearPendingSearch = () => {
  if (searchTimeout) {
    clearTimeout(searchTimeout)
    searchTimeout = null
  }
  searchSeq++
}

const confirmDirtyTabs = async (targetPaths: string[], actionLabel: string): Promise<boolean> => {
  const targets = new Set(targetPaths.map(normPathLower))
  const dirtyNames = openFiles.value
    .filter(f => f.isDirty && !f.isDiff && !f.isScratchpad && f.path && targets.has(normPathLower(f.path)))
    .map(f => f.name)
  if (dirtyNames.length === 0) return true
  const preview = dirtyNames.slice(0, 6).join(', ')
  const extra = dirtyNames.length > 6 ? ` (+${dirtyNames.length - 6} lainnya)` : ''
  return await showAppConfirm(
    `File berikut memiliki perubahan belum disimpan di editor:\n${preview}${extra}\n\n${actionLabel} akan memodifikasi versi di disk dan tidak menimpa tab yang masih dirty. Lanjutkan?`,
    'Peringatan Tab Belum Disimpan',
    'warning',
    'Lanjutkan'
  )
}

const performSearch = async () => {
  if (searchTimeout) {
    clearTimeout(searchTimeout)
    searchTimeout = null
  }
  const seq = ++searchSeq
  const q = searchQuery.value
  if (!q.trim()) {
    void cancelSearch()
    results.value = []
    isSearching.value = false
    return
  }

  isSearching.value = true
  try {
    const res = await searchInFiles(q, matchCase.value, MAX_RESULTS, { searchId: seq })
    if (seq === searchSeq) {
      results.value = res
      selectedIndex.value = 0
    }
  } finally {
    if (seq === searchSeq) {
      isSearching.value = false
    }
  }
}

const handleWindowKeyDown = (e: KeyboardEvent) => {
  if (!props.open) return

  if (e.key === 'Escape') {
    if (!isTopModal(MODAL_ID)) return
    e.preventDefault()
    emit('update:open', false)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (results.value.length === 0) return
    selectedIndex.value = (selectedIndex.value + 1) % results.value.length
    scrollToSelected()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (results.value.length === 0) return
    selectedIndex.value = (selectedIndex.value - 1 + results.value.length) % results.value.length
    scrollToSelected()
  } else if (e.key === 'Enter') {
    if (e.isComposing) return
    const target = e.target as HTMLElement | null
    if (target && target.getAttribute('data-role') === 'replace-input') return
    e.preventDefault()
    const selectedResult = results.value[selectedIndex.value]
    if (selectedResult) {
      handleSelect(selectedResult)
    }
  }
}

watch(
  () => props.open,
  (val) => {
    if (val) {
      pushModal(MODAL_ID, () => emit('update:open', false))
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleWindowKeyDown)
      }
      nextTick(() => {
        inputRef.value?.focus()
      })
    } else {
      clearPendingSearch()
      void cancelSearch()
      isSearching.value = false
      removeModal(MODAL_ID)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleWindowKeyDown)
      }
    }
  },
  { immediate: true }
)

watch(
  () => activeWorkstation.value?.folderPath,
  (newRoot, oldRoot) => {
    if (normPathLower(newRoot || '') === normPathLower(oldRoot || '')) return
    clearPendingSearch()
    void cancelSearch()
    searchQuery.value = ''
    results.value = []
    selectedIndex.value = 0
    isSearching.value = false
  }
)

watch([searchQuery, matchCase], () => {
  if (!props.open) return
  if (searchTimeout) clearTimeout(searchTimeout)
  searchTimeout = setTimeout(() => {
    searchTimeout = null
    void performSearch()
  }, 200)
})

const handleSelect = (item: SearchResultItem) => {
  openFileAtPosition(item.file_path, item.line_number, item.col_start + 1)
  emit('update:open', false)
}

const handleReplaceAll = async () => {
  const q = searchQuery.value
  if (!q || isReplacing.value || results.value.length === 0) return

  clearPendingSearch()
  const targetPaths = Array.from(new Set(results.value.map(r => r.file_path)))
  const capNote = isTruncated.value
    ? `\n\nPerhatian: hasil dibatasi hingga ${MAX_RESULTS} kemunculan. Replace akan mengganti semua kemunculan di ${targetPaths.length} file yang tampil.`
    : ''
  const confirmed = await showAppConfirm(
    `Ganti semua kemunculan "${q}" dengan "${replaceQuery.value}" di ${targetPaths.length} file?${capNote}`,
    'Konfirmasi Ganti Semua',
    'warning',
    'Ganti Semua'
  )
  if (!confirmed) return
  if (!(await confirmDirtyTabs(targetPaths, 'Replace All'))) return

  isReplacing.value = true
  try {
    const res = await replaceInFiles(q, replaceQuery.value, matchCase.value, targetPaths)
    if (res.success) {
      await Promise.all(targetPaths.map((p) => reloadFileIfClean(p)))
      showReplaceNotification(`Berhasil mengganti ${res.count || 0} teks!`)
      await performSearch()
    } else {
      await showAppAlert(`Gagal replace: ${res.error}`, 'Kesalahan')
    }
  } finally {
    isReplacing.value = false
  }
}

const handleReplaceCurrentFile = async () => {
  const q = searchQuery.value
  const currentItem = results.value[selectedIndex.value]
  if (!q || !currentItem || isReplacing.value) return

  clearPendingSearch()
  if (!(await confirmDirtyTabs([currentItem.file_path], 'Replace di file ini'))) return

  isReplacing.value = true
  try {
    const res = await replaceInFiles(q, replaceQuery.value, matchCase.value, [currentItem.file_path])
    if (res.success) {
      await reloadFileIfClean(currentItem.file_path)
      showReplaceNotification(`Berhasil mengganti ${res.count || 0} teks di ${currentItem.rel_path}!`)
      await performSearch()
    } else {
      await showAppAlert(`Gagal replace: ${res.error}`, 'Kesalahan')
    }
  } finally {
    isReplacing.value = false
  }
}

const scrollToSelected = () => {
  nextTick(() => {
    if (!listContainerRef.value) return
    const el = listContainerRef.value.children[selectedIndex.value] as HTMLElement
    if (el) {
      el.scrollIntoView({ block: 'nearest' })
    }
  })
}

onBeforeUnmount(() => {
  clearPendingSearch()
  void cancelSearch()
  removeModal(MODAL_ID)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleWindowKeyDown)
  }
  if (notificationTimeout) {
    clearTimeout(notificationTimeout)
    notificationTimeout = null
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-[100] bg-black/75 backdrop-blur-xs flex items-start justify-center pt-14 px-4"
      @click="emit('update:open', false)"
    >
      <div
        class="bg-[#12131a] border border-border w-full max-w-2xl rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[80vh] animate-in fade-in zoom-in-95 duration-100"
        @click.stop
      >
        <!-- Search & Replace Header -->
        <div class="flex flex-col border-b border-border bg-[#181924] p-3 space-y-2">
          <!-- Search Input Line -->
          <div class="flex items-center gap-2">
            <!-- Toggle Replace Input Button -->
            <button
              :title="isReplaceOpen ? 'Tutup Replace' : 'Buka Replace'"
              class="p-1 rounded hover:bg-[#252636] text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
              @click="isReplaceOpen = !isReplaceOpen"
            >
              <ChevronDown v-if="isReplaceOpen" class="w-3.5 h-3.5 text-primary" />
              <ChevronRight v-else class="w-3.5 h-3.5" />
            </button>

            <div class="flex items-center flex-1 bg-[#0d0e14] border border-border/80 focus-within:border-primary px-2.5 py-1.5 rounded-lg">
              <Search class="w-3.5 h-3.5 text-muted-foreground mr-2 flex-shrink-0" />
              <input
                ref="inputRef"
                v-model="searchQuery"
                type="text"
                placeholder="Cari teks di seluruh file project..."
                class="flex-1 bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground font-mono"
              />
            </div>

            <!-- Match Case Toggle -->
            <button
              title="Match Case (Sensitif Huruf Besar/Kecil)"
              :class="[
                'px-2 py-1 rounded-md text-xs flex items-center gap-1 transition-colors flex-shrink-0',
                matchCase ? 'bg-primary text-primary-foreground font-semibold' : 'text-muted-foreground bg-[#0d0e14] border border-border/60 hover:text-foreground'
              ]"
              @click="matchCase = !matchCase"
            >
              <CaseSensitive class="w-3.5 h-3.5" />
              <span class="text-[10px]">Aa</span>
            </button>

            <div v-if="isSearching" class="flex items-center pl-1">
              <Loader2 class="w-4 h-4 animate-spin text-primary" />
            </div>

            <button
              class="p-1 rounded hover:bg-white/10 text-muted-foreground hover:text-foreground ml-1"
              @click="emit('update:open', false)"
            >
              <X class="w-4 h-4" />
            </button>
          </div>

          <!-- Replace Input Line (Expandable) -->
          <div v-if="isReplaceOpen" class="flex items-center gap-2 pl-6 animate-in fade-in">
            <div class="flex items-center flex-1 bg-[#0d0e14] border border-border/80 focus-within:border-primary px-2.5 py-1.5 rounded-lg">
              <Replace class="w-3.5 h-3.5 text-muted-foreground mr-2 flex-shrink-0" />
              <input
                v-model="replaceQuery"
                data-role="replace-input"
                type="text"
                placeholder="Ganti dengan..."
                class="flex-1 bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground font-mono"
                @keydown.enter.stop="handleReplaceAll"
              />
            </div>

            <button
              title="Ganti pada file yang sedang dipilih"
              :disabled="!searchQuery.trim() || results.length === 0 || isReplacing"
              class="px-2.5 py-1.5 bg-secondary hover:bg-secondary/80 disabled:opacity-40 text-foreground text-xs rounded-lg font-medium transition-colors flex-shrink-0"
              @click="handleReplaceCurrentFile"
            >
              Ganti File Ini
            </button>

            <button
              title="Ganti di semua file project yang cocok"
              :disabled="!searchQuery.trim() || results.length === 0 || isReplacing"
              class="px-3 py-1.5 bg-primary hover:bg-primary/90 disabled:opacity-40 text-primary-foreground text-xs rounded-lg font-medium transition-colors flex-shrink-0 shadow-sm"
              @click="handleReplaceAll"
            >
              {{ isReplacing ? 'Mengganti...' : 'Ganti Semua' }}
            </button>
          </div>

          <!-- Truncation Warning -->
          <div v-if="isTruncated" class="text-[11px] text-amber-300 flex items-center justify-center gap-1.5 pt-0.5">
            <AlertTriangle class="w-3.5 h-3.5 shrink-0" />
            <span>Hasil dibatasi hingga {{ MAX_RESULTS }} kemunculan. Persempit query sebelum Replace All.</span>
          </div>

          <!-- Replace Toast Notification -->
          <div v-if="replaceNotification" class="text-xs text-emerald-400 font-mono text-center pt-1">
            {{ replaceNotification }}
          </div>
        </div>

        <!-- Results List -->
        <div
          ref="listContainerRef"
          class="overflow-y-auto flex-1 p-1 max-h-[420px] divide-y divide-border/20 font-mono"
        >
          <div
            v-for="(row, idx) in displayResults"
            :key="`${row.item.file_path}-${row.item.line_number}-${row.item.col_start}`"
            :class="[
              'flex flex-col gap-1 px-3 py-2 rounded-lg cursor-pointer text-xs select-none transition-colors m-0.5',
              selectedIndex === idx ? 'bg-primary/20 text-foreground border border-primary/40' : 'text-muted-foreground hover:bg-[#181924] hover:text-foreground border border-transparent'
            ]"
            @click="handleSelect(row.item)"
            @mouseenter="selectedIndex = idx"
          >
            <div class="flex items-center justify-between text-[11px]">
              <div class="flex items-center gap-1.5 min-w-0">
                <component
                  :is="row.iconMeta.icon"
                  :class="['w-3.5 h-3.5 flex-shrink-0', row.iconMeta.color]"
                />
                <span class="font-medium text-foreground truncate">{{ row.item.rel_path }}</span>
              </div>
              <span class="text-[10px] text-primary/80 font-mono flex-shrink-0">Baris {{ row.item.line_number }}</span>
            </div>

            <div class="text-[11px] text-muted-foreground/80 bg-[#0d0e14] px-2.5 py-1 rounded-md truncate border border-border/40 font-mono">
              {{ row.item.line_content }}
            </div>
          </div>

          <!-- Empty State -->
          <div
            v-if="results.length === 0 && !isSearching && searchQuery"
            class="p-8 text-center text-muted-foreground text-xs"
          >
            <Search class="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p>Tidak ada hasil untuk "{{ searchQuery }}"</p>
          </div>

          <div
            v-if="!searchQuery && !isSearching"
            class="p-8 text-center text-muted-foreground text-xs"
          >
            <FolderOpen class="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p>Ketik kata kunci untuk mencari atau mengganti teks di seluruh project</p>
          </div>
        </div>

        <!-- Footer Info -->
        <div class="flex items-center justify-between px-3.5 py-2 bg-[#0e0f14] border-t border-border/50 text-[10px] text-muted-foreground font-mono">
          <span>{{ results.length }} hasil ditemukan{{ isTruncated ? ` (maks ${MAX_RESULTS})` : '' }}</span>
          <div class="flex items-center gap-2">
            <span><kbd class="bg-muted px-1.5 py-0.5 rounded">↑↓</kbd> Navigasi</span>
            <span><kbd class="bg-muted px-1.5 py-0.5 rounded">↵</kbd> Buka di Baris</span>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
