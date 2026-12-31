<script setup lang="ts">
import {
  Copy,
  ClipboardPaste,
  Trash2,
  Plus,
  X,
  CopyPlus,
  LayoutGrid,
  Columns2,
  Rows2,
  Square,
  PanelTop,
  Sparkles,
  Search,
  Download,
  GitBranch,
  CheckSquare,
  RotateCcw,
  Pencil,
  Pin
} from 'lucide-vue-next'

import { useSettingsStore } from '~/composables/useSettingsStore'
import { useAppDialog } from '~/composables/useAppDialog'
import { useModalStack } from '~/composables/useModalStack'

const props = defineProps<{
  visible: boolean
  x: number
  y: number
  hasSelection: boolean
  targetPaneId?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'action', action: string): void
}>()

const MODAL_ID = 'custom-context-menu'
const { settings } = useSettingsStore()
const { dialog: appDialog } = useAppDialog()
const { pushModal, removeModal, isTopModal } = useModalStack()

const menuRef = ref<HTMLElement | null>(null)
let listenersAttached = false

const kb = (key: string, fallback: string) => {
  const map = settings.value.keybindings as Record<string, string | undefined> | undefined
  const val = map?.[key]
  return val || fallback
}

// Adjust position to stay inside viewport
const pos = ref({
  left: '0px',
  top: '0px'
})

const updatePosition = () => {
  if (!props.visible || typeof window === 'undefined') return
  const winWidth = window.innerWidth
  const winHeight = window.innerHeight

  const el = menuRef.value
  const menuWidth = el?.offsetWidth || 216
  const menuHeight = el?.offsetHeight || 560

  let posX = props.x
  let posY = props.y

  if (posX + menuWidth > winWidth) {
    posX = winWidth - menuWidth - 8
  }
  if (posY + menuHeight > winHeight) {
    posY = winHeight - menuHeight - 8
  }

  pos.value = {
    left: `${Math.max(8, Math.round(posX))}px`,
    top: `${Math.max(8, Math.round(posY))}px`
  }
}

const handleAction = (action: string) => {
  emit('action', action)
  emit('close')
}

const handlePointerOutside = (e: Event) => {
  if (menuRef.value && !menuRef.value.contains(e.target as Node)) {
    emit('close')
  }
}

const handleScrollDismiss = (e: Event) => {
  if (menuRef.value && menuRef.value.contains(e.target as Node)) return
  emit('close')
}

const handleResize = () => {
  emit('close')
}

const handleBlur = () => {
  emit('close')
}

const handleKeydown = (e: KeyboardEvent) => {
  if (!props.visible || !isTopModal(MODAL_ID) || appDialog.value.isOpen) return
  if (e.repeat || e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    emit('close')
  }
}

const attachListeners = () => {
  if (listenersAttached || typeof window === 'undefined') return
  window.addEventListener('pointerdown', handlePointerOutside, true)
  window.addEventListener('contextmenu', handlePointerOutside, true)
  window.addEventListener('scroll', handleScrollDismiss, true)
  window.addEventListener('blur', handleBlur)
  window.addEventListener('resize', handleResize)
  window.addEventListener('keydown', handleKeydown, true)
  listenersAttached = true
}

const detachListeners = () => {
  if (!listenersAttached || typeof window === 'undefined') return
  window.removeEventListener('pointerdown', handlePointerOutside, true)
  window.removeEventListener('contextmenu', handlePointerOutside, true)
  window.removeEventListener('scroll', handleScrollDismiss, true)
  window.removeEventListener('blur', handleBlur)
  window.removeEventListener('resize', handleResize)
  window.removeEventListener('keydown', handleKeydown, true)
  listenersAttached = false
}

watch(
  () => props.visible,
  (visible) => {
    if (visible) {
      pushModal(MODAL_ID, () => emit('close'))
      attachListeners()
    } else {
      removeModal(MODAL_ID)
      detachListeners()
    }
  },
  { immediate: true }
)

watch(
  () => [props.visible, props.x, props.y],
  async ([visible]) => {
    if (!visible) return
    updatePosition()
    await nextTick()
    if (!props.visible) return
    updatePosition()
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  removeModal(MODAL_ID)
  detachListeners()
})
</script>

<template>
  <div
    v-if="visible"
    ref="menuRef"
    :style="pos"
    class="fixed z-[110] w-52 max-h-[calc(100vh-16px)] overflow-y-auto rounded-lg border border-border/80 bg-[#151622]/95 backdrop-blur-md p-1 shadow-2xl text-popover-foreground animate-in fade-in zoom-in-95 select-none"
    @contextmenu.prevent
  >
    <!-- Terminal Clipboard Section -->
    <button
      :disabled="!hasSelection"
      :class="[
        'w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md transition-colors cursor-pointer',
        hasSelection ? 'hover:bg-accent hover:text-foreground text-foreground/90' : 'text-muted-foreground/40 cursor-not-allowed'
      ]"
      @click="hasSelection && handleAction('copy')"
    >
      <div class="flex items-center gap-2">
        <Copy class="w-3.5 h-3.5 text-indigo-400" />
        <span>Copy Selection</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">Ctrl+C</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('paste')"
    >
      <div class="flex items-center gap-2">
        <ClipboardPaste class="w-3.5 h-3.5 text-emerald-400" />
        <span>Paste</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">Ctrl+V</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('select-all')"
    >
      <div class="flex items-center gap-2">
        <CheckSquare class="w-3.5 h-3.5 text-blue-400" />
        <span>Select All</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">Ctrl+A</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('clear')"
    >
      <div class="flex items-center gap-2">
        <Trash2 class="w-3.5 h-3.5 text-amber-400" />
        <span>Clear Screen</span>
      </div>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('reset')"
    >
      <div class="flex items-center gap-2">
        <RotateCcw class="w-3.5 h-3.5 text-rose-400" />
        <span>Reset State Terminal</span>
      </div>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('search')"
    >
      <div class="flex items-center gap-2">
        <Search class="w-3.5 h-3.5 text-sky-400" />
        <span>Cari di Buffer</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">{{ kb('searchBuffer', 'Ctrl+F') }}</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('export')"
    >
      <div class="flex items-center gap-2">
        <Download class="w-3.5 h-3.5 text-teal-400" />
        <span>Export Log ke File</span>
      </div>
    </button>

    <div class="h-px bg-border/50 my-1" />

    <!-- Tab & Session Operations -->
    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('command-palette')"
    >
      <div class="flex items-center gap-2">
        <Sparkles class="w-3.5 h-3.5 text-white" />
        <span>Command Palette</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">{{ kb('commandPalette', 'Ctrl+K') }}</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('new-tab')"
    >
      <div class="flex items-center gap-2">
        <Plus class="w-3.5 h-3.5 text-blue-400" />
        <span>Tab Baru</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">{{ kb('newTab', 'Ctrl+T') }}</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('git-worktrees')"
    >
      <div class="flex items-center gap-2">
        <GitBranch class="w-3.5 h-3.5 text-sky-400" />
        <span>Branch & Worktree...</span>
      </div>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('duplicate')"
    >
      <div class="flex items-center gap-2">
        <CopyPlus class="w-3.5 h-3.5 text-purple-400" />
        <span>Duplikat Tab</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">{{ kb('duplicateTab', 'Ctrl+Shift+D') }}</kbd>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('rename-tab')"
    >
      <div class="flex items-center gap-2">
        <Pencil class="w-3.5 h-3.5 text-amber-400" />
        <span>Ganti Nama Tab</span>
      </div>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('toggle-pin-tab')"
    >
      <div class="flex items-center gap-2">
        <Pin class="w-3.5 h-3.5 text-emerald-400" />
        <span>Pin / Unpin Tab</span>
      </div>
    </button>

    <button
      class="w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded-md hover:bg-accent hover:text-foreground text-foreground/90 transition-colors cursor-pointer"
      @click="handleAction('close-tab')"
    >
      <div class="flex items-center gap-2">
        <X class="w-3.5 h-3.5 text-red-400" />
        <span>Tutup Tab</span>
      </div>
      <kbd class="text-[10px] text-muted-foreground font-mono">{{ kb('closeTab', 'Ctrl+W') }}</kbd>
    </button>

    <div class="h-px bg-border/50 my-1" />

    <!-- Color Picker -->
    <div class="px-2.5 py-1 text-[10px] font-semibold text-muted-foreground tracking-wider uppercase">
      Warna Tab
    </div>
    <div class="flex items-center gap-1.5 px-2.5 py-1.5">
      <button title="Hijau (Emerald)" aria-label="Warna tab hijau" class="w-4 h-4 rounded-full bg-emerald-500 hover:ring-2 ring-emerald-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-emerald')" />
      <button title="Biru (Blue)" aria-label="Warna tab biru" class="w-4 h-4 rounded-full bg-blue-500 hover:ring-2 ring-blue-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-blue')" />
      <button title="Kuning (Amber)" aria-label="Warna tab kuning" class="w-4 h-4 rounded-full bg-amber-500 hover:ring-2 ring-amber-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-amber')" />
      <button title="Merah (Rose)" aria-label="Warna tab merah" class="w-4 h-4 rounded-full bg-rose-500 hover:ring-2 ring-rose-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-rose')" />
      <button title="Ungu (Purple)" aria-label="Warna tab ungu" class="w-4 h-4 rounded-full bg-purple-500 hover:ring-2 ring-purple-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-purple')" />
      <button title="Cyan" aria-label="Warna tab cyan" class="w-4 h-4 rounded-full bg-cyan-500 hover:ring-2 ring-cyan-500/50 hover:scale-110 transition-all cursor-pointer" @click="handleAction('color-cyan')" />
      <button title="Hapus warna tab" aria-label="Hapus warna tab" class="ml-auto w-4 h-4 rounded-full border border-border flex items-center justify-center hover:bg-muted transition-all cursor-pointer" @click="handleAction('color-none')">
        <X class="w-2.5 h-2.5 text-muted-foreground" />
      </button>
    </div>

    <!-- Layout Switch Quick Pick -->
    <div class="px-2.5 py-1 text-[10px] font-semibold text-muted-foreground tracking-wider uppercase">
      Layout View
    </div>

    <div class="grid grid-cols-5 gap-0.5 px-1 py-0.5">
      <UiTooltip text="Single View" side="bottom" class="contents">
        <button
          class="flex flex-col items-center justify-center p-1 rounded-md hover:bg-accent hover:text-foreground text-muted-foreground transition-colors cursor-pointer"
          @click="handleAction('layout-single')"
        >
          <Square class="w-3.5 h-3.5" />
          <span class="text-[9px] mt-0.5">1x1</span>
        </button>
      </UiTooltip>

      <UiTooltip text="Split Horizontal" side="bottom" class="contents">
        <button
          class="flex flex-col items-center justify-center p-1 rounded-md hover:bg-accent hover:text-foreground text-muted-foreground transition-colors cursor-pointer"
          @click="handleAction('layout-split-h')"
        >
          <Columns2 class="w-3.5 h-3.5" />
          <span class="text-[9px] mt-0.5">2-Col</span>
        </button>
      </UiTooltip>

      <UiTooltip text="Split Vertical" side="bottom" class="contents">
        <button
          class="flex flex-col items-center justify-center p-1 rounded-md hover:bg-accent hover:text-foreground text-muted-foreground transition-colors cursor-pointer"
          @click="handleAction('layout-split-v')"
        >
          <Rows2 class="w-3.5 h-3.5" />
          <span class="text-[9px] mt-0.5">2-Row</span>
        </button>
      </UiTooltip>

      <UiTooltip text="3-Pane (1 Atas + 2 Bawah)" side="bottom" class="contents">
        <button
          class="flex flex-col items-center justify-center p-1 rounded-md hover:bg-accent hover:text-foreground text-muted-foreground transition-colors cursor-pointer"
          @click="handleAction('layout-split-3')"
        >
          <PanelTop class="w-3.5 h-3.5" />
          <span class="text-[9px] mt-0.5">3-Pane</span>
        </button>
      </UiTooltip>

      <UiTooltip text="4-Grid (2x2)" side="bottom" class="contents">
        <button
          class="flex flex-col items-center justify-center p-1 rounded-md hover:bg-accent hover:text-foreground text-muted-foreground transition-colors cursor-pointer"
          @click="handleAction('layout-grid-2x2')"
        >
          <LayoutGrid class="w-3.5 h-3.5 text-primary" />
          <span class="text-[9px] mt-0.5">4-Grid</span>
        </button>
      </UiTooltip>
    </div>
  </div>
</template>
