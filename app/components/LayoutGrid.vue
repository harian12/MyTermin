<script setup lang="ts">
import { defineAsyncComponent, shallowRef } from 'vue'
import {
  Plus,
  Sparkles,
  Command,
  Terminal,
  Square,
  Columns2,
  Rows2,
  LayoutGrid as GridIcon,
  PanelTop,
  Radio,
  X,
  Maximize2,
  Minimize2,
  FolderOpen,
  Clock,
  Search,
  ListTodo,
  CheckCircle2,
  XCircle,
  GitBranch,
  Pin
} from 'lucide-vue-next'
import type { LayoutType, TerminalTab } from '~/types/terminal'
import { useEditorStore } from '~/composables/useEditorStore'
import { useProjectExplorer } from '~/composables/useProjectExplorer'
import { useModalStack } from '~/composables/useModalStack'
import { useAppDialog } from '~/composables/useAppDialog'

const {
  workstations,
  activeWorkstationId,
  terminals,
  activeTerminalId,
  activeWorkstation,
  currentLayout,
  terminalSplitPercent,
  addTerminal,
  removeTerminal,
  togglePinTerminal,
  renameTerminal,
  moveTerminalTab,
  setLayout,
  isBroadcastInput,
  toggleBroadcastInput,
  saveSession
} = useWorkspaceStore()

const { viewportMode, openFiles, lastFocusedPane, isTerminalVisible: isTerminalAreaVisible } = useEditorStore()
const { pickFolder, setWorkstationFolder, recentProjects } = useProjectExplorer()
const { statuses, formatDuration } = useShellIntegration()
const { isShortcut } = useSettingsStore()
const { tasks, loadTasks, runTask } = useTaskRunner()
const { hasAnyModal } = useModalStack()
const { dialog: appDialog } = useAppDialog()
const { isOpen: isCommandPaletteOpen } = useCommandPalette()
const { isPaletteOpen: isHistoryPaletteOpen } = useCommandHistory()
const appAnyModalOpen = useState<boolean>('app-any-modal-open', () => false)

// Lazy-load secondary panels/modals so initial startup stays light
const TaskPanel = defineAsyncComponent(() => import('~/components/TaskPanel.vue'))
const UnifiedSearchModal = defineAsyncComponent(() => import('~/components/UnifiedSearchModal.vue'))

// Panel Tasks & Unified Search memakai state global supaya tombol toolbar,
// shortcut keyboard, dan modal selalu sinkron.
const isTaskPanelOpen = useState<boolean>('layout-task-panel-open', () => false)
const isUnifiedSearchOpen = useState<boolean>('layout-unified-search-open', () => false)
const paneRefs = new Map<string, any>()

const focusUnifiedSearchInput = () => {
  nextTick(() => {
    const input = document.querySelector<HTMLInputElement>('[aria-label="Unified Search"] input[type="text"]')
    input?.focus()
    input?.select()
  })
}

const getTermStatus = (termId: string) => statuses.value[termId] || null

const registerPane = (termId: string, el: any) => {
  if (el) paneRefs.set(termId, el)
  else paneRefs.delete(termId)
}

// Unified Search memakai ini untuk menelusuri scrollback semua terminal.
const searchTerminalBuffers = (query: string, caseSensitive = false) => {
  const results: { termId: string; title: string; line: number; text: string }[] = []
  for (const [termId, pane] of paneRefs.entries()) {
    let title = 'Terminal'
    for (const ws of workstations.value) {
      const match = ws.terminals.find(t => t.id === termId)
      if (match) {
        title = match.title
        break
      }
    }
    const hits = pane?.searchInBuffer?.(query, caseSensitive, 20) || []
    for (const hit of hits) {
      results.push({ termId, title, line: hit.line, text: hit.text })
    }
  }
  return results
}

const jumpToBufferLine = (termId: string, line: number) => {
  const ownerWs = workstations.value.find(w => w.terminals.some(t => t.id === termId))
  if (ownerWs && ownerWs.id !== activeWorkstationId.value) {
    activeWorkstationId.value = ownerWs.id
  }
  activeTerminalId.value = termId
  nextTick(() => {
    const pane = paneRefs.get(termId)
    pane?.scrollToBufferLine?.(line)
  })
}

// Shortcut level LayoutGrid: panel Tasks, unified search, dan run task.
// Forwarding dari xterm sudah terjadi di attachCustomKeyEventHandler TerminalPane.
const hasOpenModal = () => (
  hasAnyModal() ||
  appDialog.value.isOpen ||
  appAnyModalOpen.value ||
  isUnifiedSearchOpen.value ||
  isCommandPaletteOpen.value ||
  isHistoryPaletteOpen.value
)

function onGridShortcut(e: KeyboardEvent) {
  if (hasOpenModal()) return

  if (isShortcut(e, 'taskPanel')) {
    e.preventDefault()
    isTaskPanelOpen.value = !isTaskPanelOpen.value
    return
  }

  if (isShortcut(e, 'unifiedSearch')) {
    e.preventDefault()
    isUnifiedSearchOpen.value = true
    return
  }

  if (isShortcut(e, 'runTask')) {
    e.preventDefault()
    runFirstTask()
  }
}

const runFirstTask = async () => {
  const folder = activeWorkstation.value.folderPath
  if (!folder) return
  await loadTasks(folder)
  const first = tasks.value.find(t => /^(build|dev|start|serve)$/i.test(t.label)) || tasks.value[0]
  if (first) runTask(first)
}

onMounted(() => {
  window.addEventListener('keydown', onGridShortcut, true)
})

const editingTermId = ref<string | null>(null)
const editingTitle = ref('')

// Drag Terminal Tab Reorder Logic
const isDraggingTab = ref(false)
const dragStartIndex = ref<number | null>(null)
const currentDragIndex = ref<number | null>(null)
const startX = ref(0)
const hasMoved = ref(false)
let dragResetTimer: ReturnType<typeof setTimeout> | null = null
let activeTabDragMove: ((e: PointerEvent) => void) | null = null
let activeTabDragUp: (() => void) | null = null

const cleanupTabDragListeners = () => {
  if (activeTabDragMove) {
    window.removeEventListener('pointermove', activeTabDragMove)
    activeTabDragMove = null
  }
  if (activeTabDragUp) {
    window.removeEventListener('pointerup', activeTabDragUp)
    window.removeEventListener('pointercancel', activeTabDragUp)
    activeTabDragUp = null
  }
}

const handleTabPointerDown = (e: PointerEvent, index: number, termId: string) => {
  if (e.button !== 0 || editingTermId.value === termId) return
  const target = e.target as HTMLElement
  if (target.closest('button') || target.closest('input')) {
    return
  }

  cleanupTabDragListeners()
  if (dragResetTimer) {
    clearTimeout(dragResetTimer)
    dragResetTimer = null
  }

  dragStartIndex.value = index
  currentDragIndex.value = index
  startX.value = e.clientX
  hasMoved.value = false

  // Cache tab rects at drag start and re-measure on nextTick after swaps
  let cachedRects: { left: number; right: number; idx: number }[] = []
  const measureTabRects = () => {
    const next: { left: number; right: number; idx: number }[] = []
    document.querySelectorAll<HTMLElement>('[data-term-tab-index]').forEach((el) => {
      const rect = el.getBoundingClientRect()
      next.push({
        left: rect.left,
        right: rect.right,
        idx: Number(el.getAttribute('data-term-tab-index'))
      })
    })
    cachedRects = next
  }
  measureTabRects()

  const handlePointerMove = (moveEvt: PointerEvent) => {
    const deltaX = Math.abs(moveEvt.clientX - startX.value)
    if (deltaX > 4) {
      hasMoved.value = true
      isDraggingTab.value = true
    }

    if (!isDraggingTab.value) return

    for (const slot of cachedRects) {
      if (moveEvt.clientX >= slot.left && moveEvt.clientX <= slot.right) {
        if (currentDragIndex.value !== null && currentDragIndex.value !== slot.idx) {
          moveTerminalTab(currentDragIndex.value, slot.idx)
          currentDragIndex.value = slot.idx
          nextTick(() => {
            if (isDraggingTab.value) measureTabRects()
          })
        }
        break
      }
    }
  }

  const handlePointerUp = () => {
    cleanupTabDragListeners()
    if (dragResetTimer) clearTimeout(dragResetTimer)
    dragResetTimer = setTimeout(() => {
      dragResetTimer = null
      isDraggingTab.value = false
      dragStartIndex.value = null
      currentDragIndex.value = null
      hasMoved.value = false
    }, 50)
  }

  activeTabDragMove = handlePointerMove
  activeTabDragUp = handlePointerUp
  window.addEventListener('pointermove', handlePointerMove)
  window.addEventListener('pointerup', handlePointerUp)
  window.addEventListener('pointercancel', handlePointerUp)
}

const handleTabClick = (termId: string) => {
  if (!hasMoved.value) {
    activeTerminalId.value = termId
  }
}

const startRenameTab = (term: TerminalTab) => {
  editingTermId.value = term.id
  editingTitle.value = term.title
  nextTick(() => {
    const input = document.getElementById(`tab-rename-input-${term.id}`)
    input?.focus()
  })
}

const cancelRenameTab = () => {
  editingTermId.value = null
}

const finishRenameTab = (termId: string) => {
  if (editingTermId.value !== termId) return
  const nextTitle = editingTitle.value.trim()
  editingTermId.value = null
  if (nextTitle) {
    renameTerminal(termId, nextTitle)
  }
}

// Lazy mount: active workstation mounts immediately, background workstations mount on first visit
// and remain mounted afterward so their PTYs stay alive across switches.
const visitedWorkstationIds = shallowRef<Set<string>>(new Set([activeWorkstationId.value]))

watch(
  activeWorkstationId,
  (wsId) => {
    if (!wsId || visitedWorkstationIds.value.has(wsId)) return
    const next = new Set(visitedWorkstationIds.value)
    next.add(wsId)
    visitedWorkstationIds.value = next
  },
  { immediate: true }
)

watch(
  () => workstations.value.map(w => w.id).join(','),
  () => {
    const liveIds = new Set(workstations.value.map(w => w.id))
    let changed = false
    const next = new Set<string>()
    for (const id of visitedWorkstationIds.value) {
      if (liveIds.has(id)) next.add(id)
      else changed = true
    }
    if (activeWorkstationId.value && liveIds.has(activeWorkstationId.value) && !next.has(activeWorkstationId.value)) {
      next.add(activeWorkstationId.value)
      changed = true
    }
    if (changed) visitedWorkstationIds.value = next
  }
)

const allWorkstationTerminals = computed(() => {
  const list: { wsId: string; folderPath: string; term: TerminalTab }[] = []
  const visited = visitedWorkstationIds.value
  for (const ws of workstations.value) {
    if (ws.id !== activeWorkstationId.value && !visited.has(ws.id)) continue
    for (const term of ws.terminals) {
      list.push({ wsId: ws.id, folderPath: ws.folderPath || '', term })
    }
  }
  return list
})

const isTerminalVisibleInGrid = (wsId: string, termId: string): boolean => {
  if (wsId !== activeWorkstationId.value) return false
  return isTerminalVisible(termId)
}

// Resizable Split for 2-Terminal View (split-h & split-v)
// terminalSplitPercent berasal dari store (per-workstation), bukan ref lokal
const isDraggingTerminalSplit = ref(false)
let splitDragRafId: number | null = null
let activeSplitMove: ((e: MouseEvent) => void) | null = null
let activeSplitUp: (() => void) | null = null
let activeSplitBlur: (() => void) | null = null

const cleanupSplitDragListeners = () => {
  if (splitDragRafId !== null) {
    cancelAnimationFrame(splitDragRafId)
    splitDragRafId = null
  }
  if (activeSplitMove) {
    window.removeEventListener('mousemove', activeSplitMove)
    activeSplitMove = null
  }
  if (activeSplitUp) {
    window.removeEventListener('mouseup', activeSplitUp)
    activeSplitUp = null
  }
  if (activeSplitBlur) {
    window.removeEventListener('blur', activeSplitBlur)
    activeSplitBlur = null
  }
  isDraggingTerminalSplit.value = false
}

const startTerminalSplitDrag = (e: MouseEvent) => {
  e.preventDefault()
  cleanupSplitDragListeners()
  isDraggingTerminalSplit.value = true

  let lastClientX = e.clientX
  let lastClientY = e.clientY

  const finishDrag = () => {
    cleanupSplitDragListeners()
    saveSession(false)
  }

  const onMouseMove = (moveEvt: MouseEvent) => {
    if (!isDraggingTerminalSplit.value || moveEvt.buttons === 0) {
      finishDrag()
      return
    }
    lastClientX = moveEvt.clientX
    lastClientY = moveEvt.clientY
    if (splitDragRafId !== null) return
    splitDragRafId = requestAnimationFrame(() => {
      splitDragRafId = null
      const container = document.getElementById('terminal-grid-container')
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (currentLayout.value === 'split-h' && rect.width > 0) {
        const relX = lastClientX - rect.left
        const percent = Math.min(Math.max((relX / rect.width) * 100, 15), 85)
        terminalSplitPercent.value = Math.round(percent)
      } else if (currentLayout.value === 'split-v' && rect.height > 0) {
        const relY = lastClientY - rect.top
        const percent = Math.min(Math.max((relY / rect.height) * 100, 15), 85)
        terminalSplitPercent.value = Math.round(percent)
      }
    })
  }

  const onMouseUp = () => {
    finishDrag()
  }

  const onBlur = () => {
    finishDrag()
  }

  activeSplitMove = onMouseMove
  activeSplitUp = onMouseUp
  activeSplitBlur = onBlur
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  window.addEventListener('blur', onBlur)
}

onBeforeUnmount(() => {
  paneRefs.clear()
  window.removeEventListener('keydown', onGridShortcut, true)
  cleanupTabDragListeners()
  cleanupSplitDragListeners()
  if (dragResetTimer) {
    clearTimeout(dragResetTimer)
    dragResetTimer = null
  }
})

const handleOpenProjectFolder = async (folderPath?: string) => {
  const folder = folderPath || (await pickFolder())
  if (folder) {
    await setWorkstationFolder(folder)
    if (terminals.value.length === 0) {
      addTerminal({ cwd: folder })
    }
  }
}

const toggleFullscreenTerminal = () => {
  if (viewportMode.value === 'terminal-full') {
    viewportMode.value = 'split'
  } else {
    viewportMode.value = 'terminal-full'
  }
}

const emit = defineEmits<{
  (e: 'focus', termId: string): void
  (e: 'close', termId: string): void
  (e: 'open-presets'): void
  (e: 'contextmenu', payload: { x: number; y: number; hasSelection: boolean; selectionText?: string; paneId: string }): void
}>()

defineExpose({ searchTerminalBuffers, jumpToBufferLine, isTaskPanelOpen })

// Kapasitas layout dinamis: single=1, split=2, split-3=3, grid-2x2=4
const layoutCapacity = computed(() => {
  if (currentLayout.value === 'single') return 1
  if (currentLayout.value === 'split-h' || currentLayout.value === 'split-v') return 2
  if (currentLayout.value === 'split-3') return 3
  if (currentLayout.value === 'grid-2x2') return 4
  return 1
})

// Index awal sliding window untuk tab yang tampil di grid
const windowStartIndex = ref(0)

const updateWindow = () => {
  const count = terminals.value.length
  const cap = layoutCapacity.value
  if (count <= cap) {
    windowStartIndex.value = 0
    return
  }
  const activeIdx = terminals.value.findIndex(t => t.id === activeTerminalId.value)
  if (activeIdx === -1) return

  if (activeIdx < windowStartIndex.value) {
    windowStartIndex.value = activeIdx
  } else if (activeIdx >= windowStartIndex.value + cap) {
    windowStartIndex.value = activeIdx - cap + 1
  }

  const maxStart = Math.max(0, count - cap)
  if (windowStartIndex.value > maxStart) {
    windowStartIndex.value = maxStart
  }
  if (windowStartIndex.value < 0) {
    windowStartIndex.value = 0
  }
}

watch(
  [activeTerminalId, currentLayout, () => terminals.value.map(t => t.id).join(',')],
  updateWindow,
  { immediate: true }
)

const colorMap: Record<string, string> = {
  emerald: '#10b981',
  blue: '#3b82f6',
  amber: '#f59e0b',
  rose: '#f43f5e',
  purple: '#a855f7',
  cyan: '#06b6d4'
}

// Menentukan terminal mana saja yang aktif tampil di viewport grid
const isTerminalVisible = (termId: string): boolean => {
  if (terminals.value.length === 0) return false

  if (currentLayout.value === 'single') {
    return activeTerminalId.value === termId
  }

  const idx = terminals.value.findIndex(t => t.id === termId)
  if (idx === -1) return false

  return idx >= windowStartIndex.value && idx < windowStartIndex.value + layoutCapacity.value
}

// Menghitung terminal yang sedang tampil di grid
const visibleTerminals = computed(() => {
  return terminals.value.filter(t => isTerminalVisible(t.id))
})

const visibleCount = computed(() => visibleTerminals.value.length)

// CSS Grid class dinamis berdasarkan jumlah tab yang terlihat
const gridClass = computed(() => {
  const count = visibleCount.value

  if (currentLayout.value === 'single' || count <= 1) {
    return 'grid grid-cols-1 grid-rows-1'
  }

  if (currentLayout.value === 'split-h') {
    return 'grid grid-cols-2 grid-rows-1'
  }

  if (currentLayout.value === 'split-v') {
    return 'grid grid-cols-1 grid-rows-2'
  }

  if (currentLayout.value === 'split-3') {
    if (count === 2) return 'grid grid-cols-2 grid-rows-1'
    return 'grid grid-cols-2 grid-rows-2'
  }

  if (currentLayout.value === 'grid-2x2') {
    if (count === 2) return 'grid grid-cols-2 grid-rows-1'
    if (count === 3) return 'grid grid-cols-2 grid-rows-2'
    return 'grid grid-cols-2 grid-rows-2'
  }

  return 'grid grid-cols-1 grid-rows-1'
})
</script>

<template>
  <div
    class="w-full h-full bg-[#12131a] relative flex flex-col min-h-0 min-w-0 select-none overflow-hidden"
    @click="lastFocusedPane = 'terminal'"
    @focusin="lastFocusedPane = 'terminal'"
  >
    <!-- Top Terminal Tabs & Grid Toolbar (Mirip Tabs Code Editor) -->
    <div class="flex items-center justify-between h-9 bg-[#0d0e14] border-b border-border px-1 overflow-x-auto no-scrollbar flex-shrink-0">
      <!-- Left: Terminal Tabs List -->
      <div class="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0">
        <div
          v-for="(term, index) in terminals"
          :key="term.id"
          :data-term-tab-index="index"
          :class="[
            'group flex items-center gap-1.5 px-3 py-1 text-xs rounded-t font-mono cursor-pointer border-t-2 transition-all select-none relative touch-none',
            activeTerminalId === term.id
              ? 'bg-[#181924] text-foreground border-primary font-medium shadow-sm'
              : 'text-muted-foreground hover:bg-[#14151f] hover:text-foreground border-transparent',
            isDraggingTab && currentDragIndex === index
              ? 'ring-2 ring-primary bg-primary/20 scale-[1.02] z-20 shadow-md shadow-black/50'
              : ''
          ]"
          :title="`${term.title} (Double-click to rename, Drag to reorder)`"
          @pointerdown="handleTabPointerDown($event, index, term.id)"
          @click="handleTabClick(term.id)"
          @dblclick="startRenameTab(term)"
        >
          <!-- Color Indicator (Dot) -->
          <div
            v-if="term.color && colorMap[term.color]"
            class="w-2 h-2 rounded-full shadow-sm flex-shrink-0"
            :style="{ backgroundColor: colorMap[term.color] }"
          />

          <Terminal class="w-3.5 h-3.5 text-primary flex-shrink-0" />

          <!-- Status command terakhir (shell integration) -->
          <UiTooltip
            v-if="getTermStatus(term.id)"
            :text="`Exit ${getTermStatus(term.id)!.exitCode} — ${formatDuration(getTermStatus(term.id)!.durationMs)}`"
            side="bottom"
            :class="[
              'flex shrink-0 items-center',
              getTermStatus(term.id)!.exitCode === 0 ? 'text-emerald-400' : 'text-rose-400'
            ]"
          >
            <span>
              <CheckCircle2 v-if="getTermStatus(term.id)!.exitCode === 0" class="h-3 w-3" />
              <XCircle v-else class="h-3 w-3" />
            </span>
          </UiTooltip>
          <input
            v-if="editingTermId === term.id"
            :id="`tab-rename-input-${term.id}`"
            v-model="editingTitle"
            type="text"
            class="px-1 py-0.2 text-xs bg-background border border-primary rounded text-foreground outline-none w-28 font-mono"
            @keydown.enter.prevent="finishRenameTab(term.id)"
            @keydown.esc.stop.prevent="cancelRenameTab"
            @blur="finishRenameTab(term.id)"
            @click.stop
          />
          <span v-else class="truncate max-w-[120px]">{{ term.title }}</span>

          <!-- Branch Badge per tab terminal -->
          <span
            v-if="getTermStatus(term.id)?.branch && editingTermId !== term.id"
            class="inline-flex items-center gap-0.5 px-1 py-0.2 rounded bg-primary/10 text-primary text-[10px] max-w-[75px] truncate font-sans font-medium"
            :title="`Git Branch: ${getTermStatus(term.id)!.branch}`"
          >
            <GitBranch class="w-2.5 h-2.5 flex-shrink-0" />
            <span class="truncate">{{ getTermStatus(term.id)!.branch }}</span>
          </span>

          <!-- Pinned Tab Indicator -->
          <UiTooltip
            v-if="term.isPinned"
            text="Tab di-pin (kebal dari penutupan). Klik untuk unpin."
            side="bottom"
            class="flex-shrink-0"
          >
            <button
              class="p-0.5 rounded text-emerald-400 hover:text-emerald-300 transition-colors ml-0.5"
              @click.stop="togglePinTerminal(term.id)"
            >
              <Pin class="w-3 h-3 rotate-45" />
            </button>
          </UiTooltip>

          <!-- Close Terminal Tab Button -->
          <UiTooltip
            v-else-if="terminals.length > 1 && editingTermId !== term.id"
            text="Tutup Terminal"
            side="bottom"
            class="ml-0.5 opacity-0 group-hover:opacity-100 flex-shrink-0"
          >
            <button
              class="p-0.5 rounded hover:bg-white/10 text-muted-foreground hover:text-foreground transition-colors"
              @click.stop="removeTerminal(term.id)"
            >
              <X class="w-3 h-3" />
            </button>
          </UiTooltip>
        </div>

        <!-- Add New Terminal Button -->
        <UiTooltip text="Buka Terminal Baru (Ctrl+T)" side="bottom">
          <button
            class="p-1 rounded hover:bg-[#181924] text-muted-foreground hover:text-foreground transition-colors ml-1"
            @click="addTerminal()"
          >
            <Plus class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>

      <!-- Right: Layout Grid Switchers & Presets -->
      <div class="flex items-center gap-1 pl-2 flex-shrink-0">
        <!-- Layout Grid Switcher -->
        <div class="flex items-center bg-[#181924] p-0.5 rounded border border-border/50">
          <UiTooltip text="Single Terminal">
            <button
              :class="[
                'p-1 rounded transition-colors',
                currentLayout === 'single' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              ]"
              @click="setLayout('single')"
            >
              <Square class="w-3 h-3" />
            </button>
          </UiTooltip>
          <UiTooltip text="Split Horizontal (2 Kolom)">
            <button
              :class="[
                'p-1 rounded transition-colors',
                currentLayout === 'split-h' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              ]"
              @click="setLayout('split-h')"
            >
              <Columns2 class="w-3 h-3" />
            </button>
          </UiTooltip>
          <UiTooltip text="Split Vertikal (2 Baris)">
            <button
              :class="[
                'p-1 rounded transition-colors',
                currentLayout === 'split-v' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              ]"
              @click="setLayout('split-v')"
            >
              <Rows2 class="w-3 h-3" />
            </button>
          </UiTooltip>
          <UiTooltip text="3-Panel (1 Utama + 2 Split)">
            <button
              :class="[
                'p-1 rounded transition-colors',
                currentLayout === 'split-3' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              ]"
              @click="setLayout('split-3')"
            >
              <PanelTop class="w-3 h-3" />
            </button>
          </UiTooltip>
          <UiTooltip text="Grid 2x2">
            <button
              :class="[
                'p-1 rounded transition-colors',
                currentLayout === 'grid-2x2' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
              ]"
              @click="setLayout('grid-2x2')"
            >
              <GridIcon class="w-3 h-3" />
            </button>
          </UiTooltip>
        </div>

        <!-- Broadcast Input Toggle -->
        <UiTooltip :text="isBroadcastInput ? 'Broadcast Input Aktif: Input diketik ke semua terminal serentak (Klik / Ctrl+Alt+B untuk matikan)' : 'Broadcast Input: Ketik ke semua terminal aktif serentak (Ctrl+Alt+B)'">
          <button
            aria-label="Toggle Broadcast Input"
            :class="[
              'px-1.5 py-1 rounded border transition-colors flex items-center justify-center gap-1',
              isBroadcastInput
                ? 'bg-rose-500/20 text-rose-400 border-rose-500/50'
                : 'bg-[#181924] border-border/50 text-muted-foreground hover:text-foreground hover:border-border'
            ]"
            @click="toggleBroadcastInput()"
          >
            <Radio class="w-3.5 h-3.5" />
            <span v-if="isBroadcastInput" class="text-[9px] font-bold tracking-wider uppercase">LIVE</span>
          </button>
        </UiTooltip>

        <div class="w-px h-4 bg-border/50 mx-0.5 flex-shrink-0" aria-hidden="true" />

        <!-- Unified Search (buffer semua terminal + file project) -->
        <UiTooltip text="Cari di semua Terminal & File (Ctrl+Shift+U)">
          <button
            aria-label="Cari di semua Terminal dan File"
            class="p-1 rounded hover:bg-[#181924] text-muted-foreground hover:text-foreground transition-colors"
            @click="isUnifiedSearchOpen = true"
          >
            <Search class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Task Panel Toggle -->
        <UiTooltip :text="isTaskPanelOpen ? 'Tutup Panel Tasks (Ctrl+Shift+M)' : 'Buka Panel Tasks (Ctrl+Shift+M)'">
          <button
            aria-label="Toggle Panel Tasks"
            :class="[
              'p-1 rounded transition-colors',
              isTaskPanelOpen ? 'bg-primary text-primary-foreground' : 'hover:bg-[#181924] text-muted-foreground hover:text-foreground'
            ]"
            @click="isTaskPanelOpen = !isTaskPanelOpen"
          >
            <ListTodo class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Maximize / Restore Terminal Button -->
        <UiTooltip
          v-if="openFiles.length > 0"
          :text="viewportMode === 'terminal-full' ? 'Kembalikan Tampilan Split' : 'Fullscreen Terminal'"
        >
          <button
            class="p-1 rounded hover:bg-[#181924] text-muted-foreground hover:text-foreground transition-colors"
            @click="toggleFullscreenTerminal"
          >
            <Minimize2 v-if="viewportMode === 'terminal-full'" class="w-3.5 h-3.5" />
            <Maximize2 v-else class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>
    </div>

    <!-- Terminal Content Area -->
    <div class="flex min-h-0 flex-1 w-full">
      <div class="relative min-h-0 min-w-0 flex-1 overflow-hidden p-1.5">
      <!-- Persistent Dynamic Grid Container for All Workstations (PTY stays alive in background) -->
      <!-- Jangan dibungkus v-if/v-else: unmount akan mematikan seluruh PTY termasuk milik workstation lain -->
      <div
        id="terminal-grid-container"
        :class="[
          'w-full h-full min-h-0 min-w-0 transition-none',
          currentLayout === 'split-h' && visibleCount === 2 ? 'flex flex-row' :
          currentLayout === 'split-v' && visibleCount === 2 ? 'flex flex-col' :
          'grid gap-1.5 ' + gridClass
        ]"
      >
        <template v-for="item in allWorkstationTerminals" :key="item.term.id">
          <!-- Terminal Pane Viewport -->
          <div
            v-show="isTerminalVisibleInGrid(item.wsId, item.term.id)"
            :style="
              (currentLayout === 'split-h' || currentLayout === 'split-v') && visibleCount === 2
                ? {
                    flex: `${item.term.id === visibleTerminals[0]?.id ? terminalSplitPercent : 100 - terminalSplitPercent} 1 0%`
                  }
                : undefined
            "
            :class="[
              'min-h-0 min-w-0 overflow-hidden relative transition-none',
              (currentLayout === 'split-h' || currentLayout === 'split-v') && visibleCount === 2 ? '' : 'w-full h-full',
              currentLayout === 'grid-2x2' && visibleCount === 3 && item.term.id === visibleTerminals[2]?.id ? 'col-span-2' : '',
              currentLayout === 'split-3' && visibleCount === 3 && item.term.id === visibleTerminals[0]?.id ? 'col-span-2' : ''
            ]"
          >
            <TerminalPane
              :ref="el => registerPane(item.term.id, el)"
              :pane-id="item.term.id"
              :title="item.term.title"
              :shell="item.term.shell"
              :cwd="item.term.cwd"
              :project-folder="item.folderPath"
              :initial-command="item.term.initialCommand"
              :last-command="item.term.lastCommand"
              :is-active="activeWorkstationId === item.wsId && activeTerminalId === item.term.id"
              :is-tab-active="isTerminalAreaVisible && isTerminalVisibleInGrid(item.wsId, item.term.id)"
              @focus="activeTerminalId = $event"
              @close="emit('close', $event)"
              @contextmenu="emit('contextmenu', $event)"
            />
          </div>

          <!-- Draggable Divider Between Terminal 1 and Terminal 2 -->
          <div
            v-if="
              item.wsId === activeWorkstationId &&
              item.term.id === visibleTerminals[0]?.id &&
              visibleCount === 2 &&
              (currentLayout === 'split-h' || currentLayout === 'split-v')
            "
            :class="[
              'bg-border hover:bg-primary flex-shrink-0 transition-colors z-10 select-none flex items-center justify-center group',
              currentLayout === 'split-h' ? 'w-1.5 h-full cursor-col-resize' : 'h-1.5 w-full cursor-row-resize'
            ]"
            @mousedown="startTerminalSplitDrag"
          >
            <div
              :class="[
                'bg-muted-foreground/30 group-hover:bg-primary-foreground rounded-full',
                currentLayout === 'split-h' ? 'w-0.5 h-6' : 'h-0.5 w-6'
              ]"
            />
          </div>
        </template>
      </div>

      <!-- Empty State sebagai overlay, BUKAN pengganti grid:
           grid harus tetap mounted agar PTY semua workstation tidak di-unmount & restart -->
      <div
        v-if="terminals.length === 0"
        class="absolute inset-1.5 z-10 flex flex-col items-center justify-center border border-dashed border-border/60 rounded-xl bg-[#12131a]/60 p-6 text-center animate-in fade-in zoom-in-95"
      >
        <div class="p-3.5 rounded-2xl bg-[#181924] border border-border/60 shadow-xl mb-4 text-primary">
          <FolderOpen class="w-8 h-8" />
        </div>

        <h2 class="text-base font-bold text-foreground tracking-tight">
          {{ activeWorkstation.folderPath ? `Project: ${activeWorkstation.name}` : 'Pilih File Project / Mulai Terminal' }}
        </h2>
        <p class="text-xs text-muted-foreground max-w-sm mt-1 mb-5">
          {{
            activeWorkstation.folderPath
              ? `Direktori kerja aktif: ${activeWorkstation.folderPath}`
              : 'Buka folder project agar terminal dan editor otomatis terhubung dengan direktori kerja Anda.'
          }}
        </p>

        <div class="flex flex-wrap items-center justify-center gap-2">
          <!-- Buka Folder Project Button -->
          <UiButton
            variant="default"
            size="sm"
            class="gap-1.5 font-medium shadow-md bg-primary hover:bg-primary/80 text-primary-foreground"
            @click="handleOpenProjectFolder()"
          >
            <FolderOpen class="w-3.5 h-3.5" />
            <span>{{ activeWorkstation.folderPath ? 'Ganti Folder Project' : 'Pilih Folder Project' }}</span>
          </UiButton>

          <!-- Buka Terminal Baru Button -->
          <UiButton
            variant="secondary"
            size="sm"
            class="gap-1.5 font-medium border border-border/60"
            @click="addTerminal()"
          >
            <Plus class="w-3.5 h-3.5" />
            <span>Terminal Baru</span>
          </UiButton>
        </div>

        <!-- Quick Recent Projects List in Empty State -->
        <div
          v-if="!activeWorkstation.folderPath && recentProjects.length > 0"
          class="mt-6 pt-5 border-t border-border/50 w-full max-w-lg"
        >
          <div class="flex items-center justify-center gap-1.5 text-[11px] font-semibold text-muted-foreground mb-2.5">
            <Clock class="w-3.5 h-3.5" />
            <span>Project yang Pernah Dibuka</span>
          </div>

          <div class="flex flex-wrap items-center justify-center gap-1.5 max-h-40 overflow-y-auto no-scrollbar p-1">
            <UiTooltip
              v-for="rec in recentProjects"
              :key="rec.path"
              :text="rec.path"
              side="bottom"
              class="flex-shrink-0"
            >
              <button
                class="px-2.5 py-1.5 rounded-md bg-[#161722] hover:bg-primary/80 text-foreground text-xs border border-border/60 hover:border-primary transition-colors truncate max-w-[200px] font-mono shadow-sm"
                @click="handleOpenProjectFolder(rec.path)"
              >
                {{ rec.name }}
              </button>
            </UiTooltip>
          </div>
        </div>
      </div>
      </div>

      <!-- Panel Tasks -->
      <TaskPanel
        v-if="isTaskPanelOpen"
        v-model:open="isTaskPanelOpen"
        :project-folder="activeWorkstation.folderPath"
      />
    </div>

    <UnifiedSearchModal
      v-if="isUnifiedSearchOpen"
      v-model:open="isUnifiedSearchOpen"
      :searcher="searchTerminalBuffers"
      :on-jump="jumpToBufferLine"
      @vue:mounted="focusUnifiedSearchInput"
    />
  </div>
</template>

<style scoped>
.no-scrollbar::-webkit-scrollbar {
  display: none;
}
</style>
