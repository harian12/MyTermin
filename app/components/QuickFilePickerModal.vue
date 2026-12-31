<script setup lang="ts">
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import {
  Search,
  FolderOpen,
  Loader2,
  Sparkles
} from 'lucide-vue-next'
import { useProjectExplorer } from '~/composables/useProjectExplorer'
import { useEditorStore } from '~/composables/useEditorStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useCommandPalette } from '~/composables/useCommandPalette'
import { getFileIcon, type FileIconMeta } from '~/utils/fileIcons'

const MODAL_ID = 'quick-file-picker-modal'

interface IndexedFileEntry {
  relPath: string
  relLower: string
  fileName: string
  dirPath: string
  iconMeta: FileIconMeta
}

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'update:open', val: boolean): void
}>()

const { projectFileList, isScanningFiles, scanProjectFiles } = useProjectExplorer()
const { openFile, activeFile, openFileAtPosition } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { openPalette } = useCommandPalette()
const { pushModal, removeModal, isTopModal } = useModalStack()

const searchQuery = ref('')
const selectedIndex = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)
const listContainerRef = ref<HTMLElement | null>(null)

// Precompute lowercase path, basename, dir, dan ikon sekali per scan
const indexedFiles = computed<IndexedFileEntry[]>(() => {
  return projectFileList.value.map((relPath) => {
    const slashIdx = relPath.lastIndexOf('/')
    return {
      relPath,
      relLower: relPath.toLowerCase(),
      fileName: slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath,
      dirPath: slashIdx >= 0 ? relPath.slice(0, slashIdx) : '',
      iconMeta: getFileIcon(relPath)
    }
  })
})

const parsedSearch = computed(() => {
  const q = searchQuery.value.trim()
  const colonIdx = q.lastIndexOf(':')
  if (colonIdx === 0) {
    const rawLine = q.substring(1)
    if (/^\d+$/.test(rawLine)) {
      const line = Math.max(1, parseInt(rawLine, 10))
      return { type: 'line_only' as const, line, q: '' }
    }
    return { type: 'line_only' as const, line: null, q: '' }
  }
  if (colonIdx > 0) {
    const rawLine = q.substring(colonIdx + 1)
    if (/^\d+$/.test(rawLine)) {
      const line = Math.max(1, parseInt(rawLine, 10))
      return { type: 'file_line' as const, line, q: q.substring(0, colonIdx).toLowerCase() }
    }
  }
  return { type: 'normal' as const, line: null, q: q.toLowerCase() }
})

const filteredFiles = computed(() => {
  if (parsedSearch.value.type === 'line_only') return []
  const q = parsedSearch.value.q
  if (!q) return indexedFiles.value.slice(0, 50)
  const matches: IndexedFileEntry[] = []
  for (let i = 0; i < indexedFiles.value.length && matches.length < 50; i++) {
    const entry = indexedFiles.value[i]!
    if (entry.relLower.includes(q)) {
      matches.push(entry)
    }
  }
  return matches
})

const handleSelect = (relPath: string) => {
  const root = activeWorkstation.value.folderPath
  if (!root) return
  const sep = root.includes('\\') || /^[a-zA-Z]:/.test(root) ? '\\' : '/'
  const fullPath = `${root.replace(/[\\/]+$/, '')}${sep}${relPath.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep)}`

  if (parsedSearch.value.line !== null) {
    openFileAtPosition(fullPath, parsedSearch.value.line)
  } else {
    openFile(fullPath)
  }
  emit('update:open', false)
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

const handleWindowKeyDown = (e: KeyboardEvent) => {
  if (!props.open) return

  if (e.key === 'Escape') {
    if (!isTopModal(MODAL_ID)) return
    e.preventDefault()
    emit('update:open', false)
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (filteredFiles.value.length === 0) return
    selectedIndex.value = (selectedIndex.value + 1) % filteredFiles.value.length
    scrollToSelected()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (filteredFiles.value.length === 0) return
    selectedIndex.value = (selectedIndex.value - 1 + filteredFiles.value.length) % filteredFiles.value.length
    scrollToSelected()
  } else if (e.key === 'Enter') {
    if (e.isComposing) return
    e.preventDefault()
    if (searchQuery.value.trim().startsWith('>')) {
      emit('update:open', false)
      openPalette()
      return
    }
    if (parsedSearch.value.type === 'line_only' && parsedSearch.value.line !== null && activeFile.value) {
      openFileAtPosition(activeFile.value.path, parsedSearch.value.line)
      emit('update:open', false)
      return
    }
    const selectedFile = filteredFiles.value[selectedIndex.value]
    if (selectedFile) {
      handleSelect(selectedFile.relPath)
    }
  }
}

watch(
  () => props.open,
  (val) => {
    if (val) {
      searchQuery.value = ''
      selectedIndex.value = 0
      pushModal(MODAL_ID, () => emit('update:open', false))
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleWindowKeyDown)
      }
      if (activeWorkstation.value.folderPath) {
        // Force refresh jika cache kosong agar tidak terjebak state stale
        scanProjectFiles(projectFileList.value.length === 0)
      }
      nextTick(() => {
        inputRef.value?.focus()
      })
    } else {
      removeModal(MODAL_ID)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleWindowKeyDown)
      }
    }
  },
  { immediate: true }
)

watch(searchQuery, () => {
  selectedIndex.value = 0
})

onBeforeUnmount(() => {
  removeModal(MODAL_ID)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleWindowKeyDown)
  }
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-[110] bg-black/60 backdrop-blur-xs flex items-start justify-center pt-16 px-4"
      @click="emit('update:open', false)"
    >
      <div
        class="bg-[#12131a] border border-border w-full max-w-xl rounded-lg shadow-2xl overflow-hidden flex flex-col max-h-[70vh] animate-in fade-in zoom-in-95 duration-100"
        @click.stop
      >
        <!-- Search Input Header -->
        <div class="flex items-center px-3.5 py-2.5 border-b border-border bg-[#181924]">
          <Search class="w-4 h-4 text-muted-foreground mr-2.5 flex-shrink-0" />
          <input
            ref="inputRef"
            v-model="searchQuery"
            type="text"
            placeholder="Ketik nama file (:baris untuk lompat, > untuk Command Palette)..."
            class="flex-1 bg-transparent border-none outline-none text-sm text-foreground placeholder:text-muted-foreground font-sans"
          />
          <div v-if="isScanningFiles" class="flex items-center gap-1.5 text-xs text-muted-foreground ml-2">
            <Loader2 class="w-3.5 h-3.5 animate-spin text-primary" />
            <span>Indexing...</span>
          </div>
          <kbd class="hidden sm:inline-block px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground bg-muted border border-border rounded ml-2">ESC</kbd>
        </div>

        <!-- File Results List -->
        <div
          ref="listContainerRef"
          class="overflow-y-auto flex-1 p-1 max-h-[380px] divide-y divide-border/20 font-sans"
        >
          <!-- Command Palette helper -->
          <div
            v-if="searchQuery.trim().startsWith('>')"
            class="flex items-center justify-between px-3 py-2 rounded-md cursor-pointer text-xs select-none transition-colors bg-primary/20 text-foreground"
            @click="emit('update:open', false); openPalette()"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <Sparkles class="w-4 h-4 text-primary flex-shrink-0" />
              <span class="font-medium">Buka Command Palette...</span>
            </div>
            <span class="text-[10px] text-muted-foreground/70 font-mono flex-shrink-0 ml-2">Enter</span>
          </div>

          <div
            v-else-if="parsedSearch.type === 'line_only' && activeFile && parsedSearch.line !== null"
            class="flex items-center justify-between px-3 py-2 rounded-md cursor-pointer text-xs select-none transition-colors bg-primary/20 text-foreground"
            @click="openFileAtPosition(activeFile.path, parsedSearch.line!); emit('update:open', false)"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="font-medium">Lompat ke baris {{ parsedSearch.line }} di file aktif ({{ activeFile.name }})</span>
            </div>
            <span class="text-[10px] text-muted-foreground/50 font-mono flex-shrink-0 ml-2">Enter</span>
          </div>

          <div
            v-else-if="parsedSearch.type === 'line_only' && activeFile && parsedSearch.line === null"
            class="flex items-center justify-between px-3 py-2.5 rounded-md text-xs select-none text-muted-foreground"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <span>Ketik nomor baris setelah <kbd class="px-1 py-0.5 rounded bg-muted text-foreground font-mono text-[10px]">:</kbd> untuk lompat di <span class="font-mono text-foreground">{{ activeFile.name }}</span></span>
            </div>
          </div>

          <div
            v-else-if="parsedSearch.type === 'line_only' && !activeFile"
            class="flex items-center px-3 py-2.5 rounded-md text-xs select-none text-muted-foreground"
          >
            <span>Buka file terlebih dahulu untuk lompat ke nomor baris.</span>
          </div>

          <div
            v-for="(item, idx) in filteredFiles"
            :key="item.relPath"
            :class="[
              'flex items-center justify-between px-3 py-2 rounded-md cursor-pointer text-xs select-none transition-colors',
              selectedIndex === idx ? 'bg-primary/20 text-foreground' : 'text-muted-foreground hover:bg-[#181924] hover:text-foreground'
            ]"
            @click="handleSelect(item.relPath)"
            @mouseenter="selectedIndex = idx"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <component
                :is="item.iconMeta.icon"
                :class="['w-4 h-4 flex-shrink-0', item.iconMeta.color]"
              />
              <span class="font-medium text-foreground truncate font-mono">
                {{ item.fileName }}
              </span>
              <span class="text-[11px] text-muted-foreground/60 truncate font-mono">
                {{ item.dirPath }}
              </span>
            </div>
            <span class="text-[10px] text-muted-foreground/50 font-mono flex-shrink-0 ml-2">Enter</span>
          </div>

          <!-- Empty State -->
          <div
            v-if="filteredFiles.length === 0 && !isScanningFiles && parsedSearch.type !== 'line_only'"
            class="p-8 text-center text-muted-foreground text-xs"
          >
            <FolderOpen class="w-8 h-8 mx-auto mb-2 opacity-30" />
            <p>Tidak ada file yang cocok dengan "{{ searchQuery }}"</p>
          </div>
        </div>

        <!-- Footer Info -->
        <div class="flex items-center justify-between px-3 py-1.5 bg-[#0e0f14] border-t border-border/50 text-[10px] text-muted-foreground font-mono">
          <span>{{ projectFileList.length }} file terindeks</span>
          <div class="flex items-center gap-2">
            <span><kbd class="bg-muted px-1 py-0.5 rounded">↑↓</kbd> Navigasi</span>
            <span><kbd class="bg-muted px-1 py-0.5 rounded">↵</kbd> Buka</span>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>
