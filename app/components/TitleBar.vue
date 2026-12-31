<script setup lang="ts">
import {
  Plus,
  X,
  Sparkles,
  Settings,
  Minus,
  Maximize2,
  Copy,
  Pencil,
  Check,
  Search,
  FolderKanban,
  PanelLeft,
  Radio,
  Keyboard,
  AppWindow,
  TerminalSquare,
  Columns2,
  Rows2,
  FileCode2
} from 'lucide-vue-next'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'

const {
  workstations,
  activeWorkstationId,
  isSidebarOpen,
  toggleSidebar,
  addWorkstation,
  switchWorkstation,
  renameWorkstation,
  removeWorkstation,
  moveWorkstationTab,
  saveNotification
} = useWorkspaceStore()
const { isTauri } = useTauriPty()
const { settings } = useSettingsStore()
const { openFiles, viewportMode, splitOrientation, lastFocusedPane } = useEditorStore()

const setViewportMode = (mode: 'terminal-full' | 'split' | 'editor-full') => {
  viewportMode.value = mode
  if (mode === 'terminal-full') lastFocusedPane.value = 'terminal'
  else if (mode === 'editor-full') lastFocusedPane.value = 'editor'
}

const isMaximized = ref(false)
let isUnmounted = false
let unlistenMaximizeResize: (() => void) | null = null
let maximizeSyncTimer: ReturnType<typeof setTimeout> | null = null

const syncMaximizedState = async () => {
  if (!isTauri.value || isUnmounted) return
  try {
    const val = await getCurrentWindow().isMaximized()
    if (!isUnmounted) {
      isMaximized.value = val
    }
  } catch {
    // Silent
  }
}

const scheduleSyncMaximizedState = () => {
  if (maximizeSyncTimer) clearTimeout(maximizeSyncTimer)
  maximizeSyncTimer = setTimeout(() => {
    maximizeSyncTimer = null
    syncMaximizedState()
  }, 120)
}

const wsTabsRef = ref<HTMLElement | null>(null)
const handleWsTabsWheel = (e: WheelEvent) => {
  if (wsTabsRef.value && e.deltaY !== 0) {
    wsTabsRef.value.scrollLeft += e.deltaY
  }
}

watch(activeWorkstationId, () => {
  nextTick(() => {
    const activeEl = wsTabsRef.value?.querySelector(`[data-ws-tab-id="${activeWorkstationId.value}"]`) as HTMLElement
    activeEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
  })
})

const emit = defineEmits<{
  (e: 'open-presets'): void
  (e: 'open-settings'): void
  (e: 'open-palette'): void
  (e: 'open-shortcuts'): void
  (e: 'open-ports'): void
}>()

const editingWsId = ref<string | null>(null)
const editingName = ref('')

// Drag Workstation Tab Reorder Logic
const isDraggingTab = ref(false)
const dragStartIndex = ref<number | null>(null)
const currentDragIndex = ref<number | null>(null)
const startX = ref(0)
const hasMoved = ref(false)
let dragResetTimer: ReturnType<typeof setTimeout> | null = null
let activeDragMove: ((e: PointerEvent) => void) | null = null
let activeDragUp: (() => void) | null = null

const cleanupTabDragListeners = () => {
  if (activeDragMove) {
    window.removeEventListener('pointermove', activeDragMove)
    activeDragMove = null
  }
  if (activeDragUp) {
    window.removeEventListener('pointerup', activeDragUp)
    window.removeEventListener('pointercancel', activeDragUp)
    activeDragUp = null
  }
}

const handleTabPointerDown = (e: PointerEvent, index: number, wsId: string) => {
  if (e.button !== 0 || editingWsId.value === wsId) return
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
    document.querySelectorAll<HTMLElement>('[data-ws-tab-index]').forEach((el) => {
      const rect = el.getBoundingClientRect()
      next.push({
        left: rect.left,
        right: rect.right,
        idx: Number(el.getAttribute('data-ws-tab-index'))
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
          moveWorkstationTab(currentDragIndex.value, slot.idx)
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

  activeDragMove = handlePointerMove
  activeDragUp = handlePointerUp
  window.addEventListener('pointermove', handlePointerMove)
  window.addEventListener('pointerup', handlePointerUp)
  window.addEventListener('pointercancel', handlePointerUp)
}

onMounted(async () => {
  if (isTauri.value) {
    await syncMaximizedState()
    if (isUnmounted) return
    try {
      const unlisten = await getCurrentWindow().onResized(() => {
        scheduleSyncMaximizedState()
      })
      if (isUnmounted) {
        unlisten()
      } else {
        unlistenMaximizeResize = unlisten
      }
    } catch {
      // Silent
    }
  }
})

onBeforeUnmount(() => {
  isUnmounted = true
  cleanupTabDragListeners()
  if (dragResetTimer) {
    clearTimeout(dragResetTimer)
    dragResetTimer = null
  }
  if (maximizeSyncTimer) {
    clearTimeout(maximizeSyncTimer)
    maximizeSyncTimer = null
  }
  unlistenMaximizeResize?.()
  unlistenMaximizeResize = null
})

const handleTabClick = (wsId: string) => {
  if (!hasMoved.value && wsId !== activeWorkstationId.value) {
    switchWorkstation(wsId)
  }
}

const startRename = (wsId: string, currentName: string) => {
  editingWsId.value = wsId
  editingName.value = currentName
  nextTick(() => {
    const input = document.getElementById(`ws-rename-input-${wsId}`)
    input?.focus()
  })
}

const cancelRename = () => {
  editingWsId.value = null
}

const finishRename = (wsId: string) => {
  if (editingWsId.value !== wsId) return
  const nextName = editingName.value.trim()
  editingWsId.value = null
  if (nextName) {
    renameWorkstation(wsId, nextName)
  }
}

const openNewBlankWindow = async () => {
  if (isTauri.value) {
    try {
      await invoke('open_new_window', { blank: true })
    } catch (e) {
      console.error('Failed to open new blank window:', e)
    }
  } else {
    window.open(window.location.origin, '_blank')
  }
}

const minimizeWindow = async () => {
  if (isTauri.value) {
    try {
      await invoke('window_minimize')
    } catch (e) {
      console.warn('Fallback window minimize:', e)
      await getCurrentWindow().minimize()
    }
  }
}

const toggleMaximizeWindow = async () => {
  if (isTauri.value) {
    try {
      await invoke('window_toggle_maximize')
    } catch (e) {
      console.warn('Fallback window toggle maximize:', e)
      await getCurrentWindow().toggleMaximize()
    }
  }
}

const startWindowDrag = async () => {
  if (!isTauri.value) return
  try {
    await getCurrentWindow().startDragging()
  } catch (e) {
    try {
      await invoke('window_start_dragging')
    } catch (err) {
      console.warn('Failed window drag fallback:', err)
    }
  }
}

const handleTitleBarMouseDown = async (e: MouseEvent) => {
  if (e.button !== 0) return
  const target = e.target as HTMLElement | null
  if (!target) return

  // Jangan trigger drag jika mengklik tombol interaktif atau tab
  if (
    target.closest('button') ||
    target.closest('input') ||
    target.closest('textarea') ||
    target.closest('select') ||
    target.closest('a') ||
    target.closest('[role="button"]') ||
    target.closest('[data-ws-tab-index]') ||
    target.closest('[data-no-drag]')
  ) {
    return
  }

  // Single click starts native OS window dragging (double-click is handled by @dblclick)
  if (e.detail === 1) {
    await startWindowDrag()
  }
}

const handleTitleBarDblClick = async (e: MouseEvent) => {
  if (e.button !== 0) return
  const target = e.target as HTMLElement | null
  if (!target) return

  if (
    target.closest('button') ||
    target.closest('input') ||
    target.closest('textarea') ||
    target.closest('select') ||
    target.closest('a') ||
    target.closest('[role="button"]') ||
    target.closest('[data-ws-tab-index]') ||
    target.closest('[data-no-drag]')
  ) {
    return
  }

  await toggleMaximizeWindow()
}

const closeWindow = async () => {
  if (isTauri.value) {
    if (settings.value.closeToTray) {
      try {
        await getCurrentWindow().hide()
        return
      } catch (e) {
        console.warn('Close to tray fallback:', e)
      }
    }
    try {
      await getCurrentWindow().close()
    } catch (e) {
      console.warn('Fallback window close:', e)
      try {
        await invoke('window_destroy')
      } catch {}
    }
  }
}
</script>

<template>
  <header
    class="flex items-center justify-between h-10 bg-[#12131a] border-b border-border select-none px-2 z-40 relative cursor-default"
    data-tauri-drag-region
    @mousedown="handleTitleBarMouseDown"
    @dblclick="handleTitleBarDblClick"
  >
    <!-- Left: App Brand & Workstation Tabs -->
    <div class="flex items-center gap-1.5 min-w-0 flex-initial overflow-hidden" data-tauri-drag-region>
      <div
        class="flex items-center gap-2 px-2 text-white font-bold text-sm tracking-wide flex-shrink-0 cursor-default"
        data-tauri-drag-region
      >
        <AppLogo :size="16" />
        <span class="text-white font-bold tracking-wide">MyTermin</span>
      </div>

      <!-- Toggle Sidebar Button -->
      <UiTooltip text="Toggle Sidebar Workstation (Ctrl+B)" side="bottom">
        <button
          :class="[
            'p-1.5 rounded transition-colors mr-1 cursor-pointer flex-shrink-0',
            isSidebarOpen ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:bg-[#181924] hover:text-foreground'
          ]"
          @click="toggleSidebar"
        >
          <PanelLeft class="w-3.5 h-3.5" />
        </button>
      </UiTooltip>

      <!-- Workstation Tabs (Draggable & Reorderable & Scrollable) -->
      <div
        ref="wsTabsRef"
        class="flex items-center gap-1 overflow-x-auto no-scrollbar scroll-smooth py-0.5 flex-shrink min-w-0"
        @wheel.passive="handleWsTabsWheel"
      >
        <div
          v-for="(ws, index) in workstations"
          :key="ws.id"
          :data-ws-tab-index="index"
          :data-ws-tab-id="ws.id"
          :title="`${ws.name} (Double-click to rename, Drag to reorder)`"
          :class="[
            'group flex items-center gap-1.5 px-3 py-1 text-xs rounded-t-md transition-all border-b-2 font-medium cursor-pointer relative select-none touch-none flex-shrink-0',
            activeWorkstationId === ws.id
              ? 'bg-[#1e1f2b] text-foreground border-primary'
              : 'text-muted-foreground hover:bg-[#181924] hover:text-foreground border-transparent',
            isDraggingTab && currentDragIndex === index
              ? 'ring-2 ring-primary bg-primary/20 scale-[1.03] z-20 shadow-md shadow-black/50'
              : ''
          ]"
          @pointerdown="handleTabPointerDown($event, index, ws.id)"
          @click="handleTabClick(ws.id)"
          @dblclick="startRename(ws.id, ws.name)"
        >
          <FolderKanban class="w-3.5 h-3.5 text-primary/80 flex-shrink-0" />

          <!-- Inline Edit Workstation Name -->
          <div v-if="editingWsId === ws.id" class="flex items-center gap-1" @click.stop>
            <input
              :id="`ws-rename-input-${ws.id}`"
              v-model="editingName"
              type="text"
              class="w-24 px-1 py-0.5 text-xs bg-background border border-primary rounded text-foreground outline-none"
              @keydown.enter.prevent="finishRename(ws.id)"
              @keydown.esc.stop.prevent="cancelRename"
              @blur="finishRename(ws.id)"
            />
            <button
              class="p-0.5 text-emerald-400 hover:text-emerald-300"
              @click.stop="finishRename(ws.id)"
            >
              <Check class="w-3 h-3" />
            </button>
          </div>

          <!-- Judul tidak boleh pointer-events-none: span itu jadi bukan hover
               target, sehingga title-nya tidak pernah muncul. -->
          <span v-else class="max-w-[130px] truncate">
            {{ ws.name }}
          </span>

          <!-- Workstation Terminal Count Tag -->
          <span class="text-[10px] px-1 py-0.1 bg-secondary text-muted-foreground rounded-full font-mono">
            {{ ws.terminals.length }}
          </span>

          <!-- Workstation Actions: Rename, Close -->
          <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
            <UiTooltip v-if="editingWsId !== ws.id" text="Ubah Nama Workstation (F2)" side="bottom">
              <button
                type="button"
                aria-label="Ubah nama workstation"
                class="hover:bg-accent rounded p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                @pointerdown.stop
                @click.stop="startRename(ws.id, ws.name)"
              >
                <Pencil class="w-2.5 h-2.5" />
              </button>
            </UiTooltip>
            <UiTooltip v-if="workstations.length > 1" text="Tutup Workstation" side="bottom">
              <button
                type="button"
                aria-label="Tutup workstation"
                class="hover:bg-accent rounded p-0.5 text-muted-foreground hover:text-foreground cursor-pointer"
                @pointerdown.stop
                @click.stop="removeWorkstation(ws.id)"
              >
                <X class="w-3 h-3" />
              </button>
            </UiTooltip>
          </div>
        </div>

        <!-- Add Workstation Tab Button -->
        <UiTooltip text="Workstation Baru" side="bottom">
          <button
            class="p-1 rounded hover:bg-[#1e1f2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0"
            @click="addWorkstation()"
          >
            <Plus class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Open New Blank Window Button -->
        <UiTooltip text="Buka Jendela Baru (Blank)" side="bottom">
          <button
            class="p-1 rounded hover:bg-[#1e1f2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer flex-shrink-0 ml-0.5"
            @click="openNewBlankWindow"
          >
            <AppWindow class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>
    </div>

    <!-- Central Draggable Region (Mengisi seluruh area kosong titlebar agar dapat digeser) -->
    <div
      class="flex-1 h-full min-w-4 cursor-default self-stretch"
      data-tauri-drag-region
    />

    <!-- Notification Toast -->
    <div
      v-if="saveNotification"
      role="status"
      aria-live="polite"
      class="absolute left-1/2 -translate-x-1/2 top-11 px-3 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-[11px] font-medium animate-in fade-in zoom-in-95 pointer-events-none z-50"
    >
      {{ saveNotification }}
    </div>

    <!-- Right Controls -->
    <div class="flex items-center gap-1.5 flex-shrink-0">
      <!-- Viewport Mode Switcher (Terminal-first: Terminal | Split | Editor) -->
      <div
        v-if="openFiles.length > 0"
        data-no-drag
        role="group"
        aria-label="Mode tampilan terminal dan editor"
        class="flex items-center h-7 p-0.5 rounded bg-[#0d0e14] border border-border/60 gap-0.5 mr-0.5"
      >
        <UiTooltip text="Terminal Penuh" side="bottom">
          <button
            type="button"
            aria-label="Terminal penuh"
            :aria-pressed="viewportMode === 'terminal-full'"
            :class="[
              'h-6 w-6 inline-flex items-center justify-center rounded-sm transition-colors cursor-pointer',
              viewportMode === 'terminal-full'
                ? 'bg-primary/20 text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground hover:bg-[#1c1d2b]'
            ]"
            @click="setViewportMode('terminal-full')"
          >
            <TerminalSquare class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
        <UiTooltip :text="splitOrientation === 'horizontal' ? 'Split Kiri/Kanan' : 'Split Atas/Bawah'" side="bottom">
          <button
            type="button"
            aria-label="Split terminal dan editor"
            :aria-pressed="viewportMode === 'split'"
            :class="[
              'h-6 w-6 inline-flex items-center justify-center rounded-sm transition-colors cursor-pointer',
              viewportMode === 'split'
                ? 'bg-primary/20 text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground hover:bg-[#1c1d2b]'
            ]"
            @click="setViewportMode('split')"
          >
            <Rows2 v-if="splitOrientation === 'vertical'" class="w-3.5 h-3.5" />
            <Columns2 v-else class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
        <UiTooltip text="Editor Penuh" side="bottom">
          <button
            type="button"
            aria-label="Editor penuh"
            :aria-pressed="viewportMode === 'editor-full'"
            :class="[
              'h-6 w-6 inline-flex items-center justify-center rounded-sm transition-colors cursor-pointer',
              viewportMode === 'editor-full'
                ? 'bg-primary/20 text-primary shadow-sm'
                : 'text-muted-foreground hover:text-foreground hover:bg-[#1c1d2b]'
            ]"
            @click="setViewportMode('editor-full')"
          >
            <FileCode2 class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>

      <!-- Command Palette Launcher -->
      <UiTooltip text="Buka Command Palette (Ctrl+K)" side="bottom">
        <UiButton
          variant="ghost"
          size="sm"
          class="h-7 text-xs gap-1.5 text-muted-foreground hover:text-foreground border border-border/40 hover:bg-[#1c1d2b] px-2"
          @click="emit('open-palette')"
        >
          <Search class="w-3.5 h-3.5 text-white/80" />
          <span class="text-[11px] font-medium hidden sm:inline">Cari</span>
          <kbd class="px-1 py-0.2 rounded bg-muted/60 text-[9px] font-mono text-muted-foreground ml-0.5">Ctrl+K</kbd>
        </UiButton>
      </UiTooltip>

      <!-- Presets Launcher Button -->
      <UiButton
        variant="secondary"
        size="sm"
        class="h-7 text-xs gap-1.5 bg-secondary/70 text-foreground border border-border/60 hover:bg-secondary hover:border-primary/40"
        @click="emit('open-presets')"
      >
        <Sparkles class="w-3.5 h-3.5 text-primary" />
        <span class="text-[11px]">Presets</span>
      </UiButton>

      <!-- Port Manager Button -->
      <UiTooltip text="Port & Process Manager" side="bottom">
        <UiButton
          variant="ghost"
          size="icon"
          class="h-7 w-7 text-muted-foreground hover:text-emerald-400"
          @click="emit('open-ports')"
        >
          <Radio class="w-3.5 h-3.5" />
        </UiButton>
      </UiTooltip>

      <!-- Keyboard Shortcuts Cheatsheet Button -->
      <UiTooltip text="Keyboard Shortcuts (F1)" side="bottom">
        <UiButton
          variant="ghost"
          size="icon"
          class="h-7 w-7 text-muted-foreground hover:text-foreground"
          @click="emit('open-shortcuts')"
        >
          <Keyboard class="w-3.5 h-3.5" />
        </UiButton>
      </UiTooltip>

      <!-- Settings Button -->
      <UiTooltip text="Pengaturan" side="bottom">
        <UiButton
          variant="ghost"
          size="icon"
          aria-label="Pengaturan"
          class="h-7 w-7 text-muted-foreground hover:text-foreground"
          @click="emit('open-settings')"
        >
          <Settings class="w-3.5 h-3.5" />
        </UiButton>
      </UiTooltip>

      <!-- Windows Controls (Minimize, Maximize, Close) -->
      <div class="flex items-center ml-2 border-l border-border/40 pl-2">
        <button
          title="Minimize"
          aria-label="Minimize window"
          class="h-7 w-7 inline-flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground rounded transition-colors cursor-pointer"
          @click="minimizeWindow"
        >
          <Minus class="w-3.5 h-3.5" />
        </button>
        <button
          class="h-7 w-7 inline-flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground rounded transition-colors cursor-pointer"
          :title="isMaximized ? 'Restore' : 'Maximize'"
          :aria-label="isMaximized ? 'Restore window' : 'Maximize window'"
          @click="toggleMaximizeWindow"
        >
          <Copy v-if="isMaximized" class="w-3 h-3 -scale-x-100" />
          <Maximize2 v-else class="w-3 h-3" />
        </button>
        <button
          title="Tutup"
          aria-label="Tutup jendela"
          class="h-7 w-7 inline-flex items-center justify-center hover:bg-red-500 text-muted-foreground hover:text-white rounded transition-colors cursor-pointer"
          @click="closeWindow"
        >
          <X class="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  </header>
</template>

<style scoped>
.no-scrollbar::-webkit-scrollbar {
  display: none;
}
.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
}
</style>
