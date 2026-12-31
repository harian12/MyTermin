<script setup lang="ts">
import {
  Search,
  History,
  Trash2
} from 'lucide-vue-next'
import { useCommandHistory } from '~/composables/useCommandHistory'
import { filterByScope } from '~/utils/commandHistory'
import type { CommandHistoryEntry } from '~/types/terminal'

const MODAL_ID = 'command-history-palette'
const historyDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'short',
  timeStyle: 'medium'
})

const formatHistoryTime = (ts: number | string) => {
  try {
    return historyDateFormatter.format(new Date(ts))
  } catch {
    return String(ts)
  }
}

const {
  entries,
  isPaletteOpen,
  closePalette,
  recordCommand,
  removeEntry,
  clearHistory
} = useCommandHistory()

const { activeWorkstation, activeTerminalId } = useWorkspaceStore()
const { writePty, copyToClipboard } = useTauriPty()
const { showAppConfirm, dialog: appDialog } = useAppDialog()
const { pushModal, removeModal, isTopModal } = useModalStack()

const searchQuery = ref('')
const selectedIndex = ref(0)
const scope = ref<'project' | 'all'>('project')
const inputRef = ref<HTMLInputElement | null>(null)
const listContainerRef = ref<HTMLElement | null>(null)
let focusTimer: ReturnType<typeof setTimeout> | null = null

const clearFocusTimer = () => {
  if (focusTimer) {
    clearTimeout(focusTimer)
    focusTimer = null
  }
}

const projectFolder = computed(() => activeWorkstation.value.folderPath || '')

const filteredEntries = computed(() => {
  let list = filterByScope(entries.value, scope.value, projectFolder.value)

  const q = searchQuery.value.trim().toLowerCase()
  if (q) {
    list = list.filter(e =>
      e.cmd.toLowerCase().includes(q) ||
      (e.cwd && e.cwd.toLowerCase().includes(q))
    )
  }
  return list.map(entry => ({
    entry,
    formattedAt: formatHistoryTime(entry.at)
  }))
})

const handleClearHistory = async () => {
  if (entries.value.length === 0) return
  const confirmed = await showAppConfirm(
    `Hapus seluruh ${entries.value.length} entri histori perintah secara permanen?`,
    'Bersihkan Histori',
    'destructive',
    'Hapus Semua'
  )
  if (!confirmed) return
  clearHistory()
}

const hasActiveTextSelection = (): boolean => {
  const input = inputRef.value
  if (input && document.activeElement === input) {
    return (input.selectionStart ?? 0) !== (input.selectionEnd ?? 0)
  }
  const winSel = window.getSelection?.()?.toString() || ''
  return winSel.length > 0
}

const handleKeyDown = async (e: KeyboardEvent) => {
  if (!isPaletteOpen.value || appDialog.value.isOpen) return

  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (selectedIndex.value < filteredEntries.value.length - 1) {
      selectedIndex.value++
      scrollToSelected()
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (selectedIndex.value > 0) {
      selectedIndex.value--
      scrollToSelected()
    }
  } else if (e.key === 'Tab') {
    e.preventDefault()
    scope.value = scope.value === 'project' ? 'all' : 'project'
  } else if (e.key === 'Enter') {
    if (e.isComposing) return
    e.preventDefault()
    const item = filteredEntries.value[selectedIndex.value]?.entry
    if (!item) return
    if (e.ctrlKey || e.metaKey) {
      pasteSelected(item)
    } else {
      executeSelected(item)
    }
  } else if (e.key === 'Escape') {
    if (!isTopModal(MODAL_ID)) return
    e.preventDefault()
    closePalette()
  } else if (e.key === 'Delete') {
    const isEditingInput = document.activeElement === inputRef.value
    if (isEditingInput && !e.shiftKey) return
    e.preventDefault()
    const item = filteredEntries.value[selectedIndex.value]?.entry
    if (item) {
      removeEntry(item.id)
      if (selectedIndex.value >= filteredEntries.value.length && selectedIndex.value > 0) {
        selectedIndex.value--
      }
    }
  } else if ((e.key === 'c' || e.key === 'C') && (e.ctrlKey || e.metaKey)) {
    if (hasActiveTextSelection()) return
    e.preventDefault()
    const item = filteredEntries.value[selectedIndex.value]?.entry
    if (item) {
      copyItem(item)
    }
  }
}

watch(
  () => isPaletteOpen.value,
  (val) => {
    clearFocusTimer()
    if (val) {
      searchQuery.value = ''
      selectedIndex.value = 0
      pushModal(MODAL_ID, closePalette)
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleKeyDown)
      }
      nextTick(() => {
        focusTimer = setTimeout(() => {
          focusTimer = null
          inputRef.value?.focus()
        }, 50)
      })
    } else {
      removeModal(MODAL_ID)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleKeyDown)
      }
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  clearFocusTimer()
  removeModal(MODAL_ID)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeyDown)
  }
})

watch(searchQuery, () => {
  selectedIndex.value = 0
})

watch(scope, () => {
  selectedIndex.value = 0
})

watch(filteredEntries, (newList) => {
  if (selectedIndex.value >= newList.length) {
    selectedIndex.value = Math.max(0, newList.length - 1)
  }
})

const scrollToSelected = () => {
  nextTick(() => {
    if (!listContainerRef.value) return
    const selectedEl = listContainerRef.value.children[selectedIndex.value] as HTMLElement
    if (selectedEl) {
      selectedEl.scrollIntoView({ block: 'nearest' })
    }
  })
}

const executeSelected = (item: CommandHistoryEntry) => {
  if (item && activeTerminalId.value) {
    const termId = activeTerminalId.value
    writePty(termId, item.cmd + '\r')
    recordCommand(item.cmd, item.cwd, item.shell)
  }
  closePalette()
}

const selectItem = (idx: number) => {
  selectedIndex.value = idx
  const item = filteredEntries.value[idx]?.entry
  if (item) executeSelected(item)
}

const pasteSelected = (item: CommandHistoryEntry) => {
  if (item && activeTerminalId.value) {
    writePty(activeTerminalId.value, item.cmd)
  }
  closePalette()
}

const copyItem = async (item: CommandHistoryEntry) => {
  await copyToClipboard(item.cmd)
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="isPaletteOpen"
      class="fixed inset-0 z-[100] flex items-start justify-center pt-20 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150"
      @click="closePalette"
    >
      <div
        class="w-full max-w-2xl bg-[#14151f] border border-border/80 rounded-xl shadow-2xl overflow-hidden flex flex-col animate-in zoom-in-95 duration-150"
        @click.stop
      >
        <!-- Search Input Header -->
        <div class="flex items-center gap-3 px-4 py-3 border-b border-border/60 bg-[#181926]">
          <Search class="w-4 h-4 text-muted-foreground flex-shrink-0" />
          <input
            ref="inputRef"
            v-model="searchQuery"
            type="text"
            placeholder="Cari histori command..."
            class="flex-1 bg-transparent border-none text-sm text-foreground placeholder:text-muted-foreground outline-none font-medium"
          />
          <div class="flex items-center gap-1.5 ml-auto">
            <button
              @click="handleClearHistory"
              class="mr-2 px-2 py-1 text-[10px] flex items-center gap-1 text-red-400 hover:text-red-300 hover:bg-red-400/10 rounded transition-colors"
              title="Bersihkan Histori"
            >
              <Trash2 class="w-3 h-3" /> Bersihkan Histori
            </button>
            <kbd class="px-2 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-muted-foreground border border-border/40">Tab</kbd>
            <span class="text-xs text-muted-foreground mr-2">{{ scope === 'project' ? 'Project Ini' : 'Semua' }}</span>
            <kbd class="px-2 py-0.5 rounded bg-muted/60 text-[10px] font-mono text-muted-foreground border border-border/40">ESC</kbd>
          </div>
        </div>

        <!-- Scope Tabs -->
        <div class="flex px-2 pt-2 gap-1 bg-[#181926]">
          <button
            @click="scope = 'project'"
            class="px-3 py-1.5 text-xs font-medium rounded-t-md border-b-2 transition-colors"
            :class="scope === 'project' ? 'border-primary text-primary bg-primary/10' : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-white/5'"
          >
            Project Ini
          </button>
          <button
            @click="scope = 'all'"
            class="px-3 py-1.5 text-xs font-medium rounded-t-md border-b-2 transition-colors"
            :class="scope === 'all' ? 'border-primary text-primary bg-primary/10' : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-white/5'"
          >
            Semua Direktori
          </button>
        </div>

        <!-- Command List View -->
        <div ref="listContainerRef" class="max-h-80 overflow-y-auto p-1.5 space-y-1 bg-[#14151f]">
          <div v-if="filteredEntries.length === 0" class="p-6 text-center text-xs text-muted-foreground">
            Tidak ada histori yang cocok.
          </div>

          <div
            v-for="(row, idx) in filteredEntries"
            :key="row.entry.id"
            class="flex items-center gap-3 px-3 py-2.5 rounded-lg cursor-pointer transition-colors group"
            :class="idx === selectedIndex ? 'bg-primary/15 text-primary' : 'hover:bg-white/5 text-foreground'"
            @click="selectItem(idx)"
            @mouseenter="selectedIndex = idx"
          >
            <div class="flex items-center justify-center w-6 h-6 rounded bg-black/20 text-muted-foreground shrink-0 group-hover:text-primary transition-colors">
              <History class="w-3.5 h-3.5" />
            </div>

            <div class="flex flex-col flex-1 min-w-0 overflow-hidden">
              <div class="text-sm font-mono truncate" :class="idx === selectedIndex ? 'text-primary' : 'text-foreground'">
                {{ row.entry.cmd }}
              </div>
              <div class="text-[10px] text-muted-foreground truncate opacity-70 flex items-center gap-2 mt-0.5">
                <span>{{ row.formattedAt }}</span>
                <span v-if="row.entry.cwd">&bull; {{ row.entry.cwd }}</span>
                <span v-if="row.entry.runCount > 1">&bull; {{ row.entry.runCount }}x</span>
              </div>
            </div>

            <button
              @click.stop="removeEntry(row.entry.id)"
              class="opacity-0 group-hover:opacity-100 p-1.5 text-muted-foreground hover:text-red-400 hover:bg-red-400/10 rounded transition-all shrink-0"
              title="Hapus Entry (Delete)"
            >
              <Trash2 class="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <!-- Footer / Hints -->
        <div class="px-4 py-2 border-t border-border/60 bg-[#181926] flex items-center justify-between text-[10px] text-muted-foreground font-medium">
          <div class="flex gap-4">
            <span class="flex items-center gap-1.5"><kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">Enter</kbd> Jalankan</span>
            <span class="flex items-center gap-1.5"><kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">Ctrl</kbd>+<kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">Enter</kbd> Paste</span>
            <span class="flex items-center gap-1.5"><kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">Ctrl</kbd>+<kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">C</kbd> Copy</span>
          </div>
          <div class="flex gap-2">
            <span class="flex items-center gap-1"><kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">&uarr;</kbd><kbd class="px-1.5 py-0.5 rounded bg-muted text-[9px]">&darr;</kbd> Navigasi</span>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
