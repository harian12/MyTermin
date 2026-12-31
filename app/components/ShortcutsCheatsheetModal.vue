<script setup lang="ts">
import { computed, ref, watch, nextTick, onBeforeUnmount } from 'vue'
import { Keyboard, Search, Settings, X } from 'lucide-vue-next'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useAppDialog } from '~/composables/useAppDialog'
import { useModalStack } from '~/composables/useModalStack'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'update:open', val: boolean): void
  (e: 'open-keybindings'): void
}>()

const MODAL_ID = 'shortcuts-cheatsheet-modal'
const { settings } = useSettingsStore()
const { dialog: appDialog } = useAppDialog()
const { pushModal, removeModal, isTopModal } = useModalStack()

const query = ref('')
const inputRef = ref<HTMLInputElement | null>(null)

const handleEscapeKey = (e: KeyboardEvent) => {
  if (!props.open || !isTopModal(MODAL_ID) || appDialog.value.isOpen) return
  if (e.repeat || e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    emit('update:open', false)
  }
}

watch(
  () => props.open,
  (val) => {
    if (val) {
      pushModal(MODAL_ID, () => emit('update:open', false))
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleEscapeKey, true)
      }
      query.value = ''
      nextTick(() => inputRef.value?.focus())
    } else {
      removeModal(MODAL_ID)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleEscapeKey, true)
      }
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  removeModal(MODAL_ID)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleEscapeKey, true)
  }
})

interface ShortcutItem {
  keys: string[]
  label: string
  customizable?: boolean
}

interface ShortcutGroup {
  title: string
  items: ShortcutItem[]
}

const kb = (key: string, fallback: string) => {
  const map = settings.value.keybindings as Record<string, string | undefined> | undefined
  const val = map?.[key]
  return val ?? fallback
}

const groups = computed<ShortcutGroup[]>(() => [
  {
    title: 'Global',
    items: [
      { keys: [kb('commandPalette', 'Ctrl+K')], label: 'Command Palette', customizable: true },
      { keys: ['Ctrl+P'], label: 'Quick Open File' },
      { keys: ['Ctrl+Shift+F'], label: 'Cari & Ganti di Semua File' },
      { keys: [kb('unifiedSearch', 'Ctrl+Shift+U')], label: 'Unified Search (Terminal + File)', customizable: true },
      { keys: ['Ctrl+Shift+N'], label: 'Buka Jendela Baru (Blank Workspace)' },
      { keys: [kb('toggleSidebar', 'Ctrl+B')], label: 'Toggle Sidebar', customizable: true },
      { keys: ['F1', 'Ctrl+/ (Luar Editor)'], label: 'Buka Cheatsheet Shortcut Ini' },
      { keys: ['Ctrl+Shift+P'], label: 'Buka Presets Workspace' }
    ]
  },
  {
    title: 'Editor Kode',
    items: [
      { keys: ['Ctrl+/'], label: 'Toggle Komentar Baris (Comment)' },
      { keys: ['Shift+Alt+A'], label: 'Toggle Komentar Blok' },
      { keys: ['Ctrl+N'], label: 'File Draf Baru (Tanpa Save)' },
      { keys: ['Ctrl+S'], label: 'Simpan File' },
      { keys: ['Ctrl+Shift+S'], label: 'Simpan Semua File' },
      { keys: [kb('reopenClosedTab', 'Ctrl+Shift+T')], label: 'Buka Kembali Tab yang Ditutup', customizable: true },
      { keys: ['Shift+Alt+F'], label: 'Format Dokumen (Prettier)' },
      { keys: ['Alt+Z'], label: 'Toggle Word Wrap' },
      { keys: ['Ctrl+D'], label: 'Pilih Kata Berikutnya (Multi-Cursor)' },
      { keys: ['Ctrl+Alt+Up', 'Ctrl+Alt+Down'], label: 'Tambah Kursor Atas / Bawah' },
      { keys: ['Shift+Alt+I'], label: 'Kursor di Akhir Tiap Baris' },
      { keys: ['Ctrl+F'], label: 'Cari di File' },
      { keys: ['Ctrl+H'], label: 'Cari & Ganti di File' },
      { keys: ['Ctrl+R'], label: 'Muat Ulang File dari Disk (Reload)' },
      { keys: ['Ctrl+Alt+L'], label: 'Kirim Referensi @path:baris ke Terminal Aktif' },
      { keys: ['Ctrl+W'], label: 'Tutup Tab File' }
    ]
  },
  {
    title: 'Terminal',
    items: [
      { keys: [kb('newTab', 'Ctrl+T')], label: 'Terminal Baru', customizable: true },
      { keys: [kb('closeTab', 'Ctrl+W')], label: 'Tutup Terminal', customizable: true },
      { keys: [kb('duplicateTab', 'Ctrl+Shift+D')], label: 'Duplikat Terminal', customizable: true },
      { keys: [kb('searchBuffer', 'Ctrl+F')], label: 'Cari di Buffer Terminal', customizable: true },
      { keys: [kb('commandHistory', 'Ctrl+R')], label: 'Histori Perintah', customizable: true },
      { keys: [kb('reopenClosedTerminal', 'Ctrl+Alt+T')], label: 'Buka Kembali Terminal yang Ditutup', customizable: true },
      { keys: [kb('toggleBroadcastInput', 'Ctrl+Alt+B')], label: 'Toggle Broadcast Input (Ketik Serentak)', customizable: true },
      { keys: ['Ctrl+C', 'Ctrl+Shift+C'], label: 'Copy seleksi (atau SIGINT)' },
      { keys: ['Ctrl+V', 'Ctrl+Shift+V'], label: 'Paste teks / gambar / path file' },
      { keys: ['Ctrl+='], label: 'Perbesar Font Terminal' },
      { keys: ['Ctrl+-'], label: 'Perkecil Font Terminal' },
      { keys: ['Ctrl+0'], label: 'Reset Ukuran Font Terminal' },
      { keys: ['Ctrl+Wheel'], label: 'Zoom Font Terminal' }
    ]
  },
  {
    title: 'Layout & Workstation',
    items: [
      { keys: ['Ctrl+Tab'], label: 'Terminal Berikutnya' },
      { keys: ['Ctrl+Shift+Tab'], label: 'Workstation Berikutnya' },
      { keys: [kb('splitHorizontal', 'Ctrl+Shift+E')], label: 'Layout Split Horizontal', customizable: true },
      { keys: [kb('splitVertical', 'Ctrl+Shift+O')], label: 'Layout Split Vertikal', customizable: true },
      { keys: [kb('grid2x2', 'Ctrl+Shift+G')], label: 'Layout Grid 2x2', customizable: true },
      { keys: [kb('singleView', 'Ctrl+Shift+L')], label: 'Layout Terminal Tunggal', customizable: true },
      { keys: ['Ctrl+Shift+←/→'], label: 'Geser Urutan Tab Terminal' },
      { keys: ['Ctrl+Shift+W'], label: 'Tutup Workstation Aktif' }
    ]
  },
  {
    title: 'Git & Code Review',
    items: [
      { keys: ['Ctrl+Enter'], label: 'Review: Approve & Next (Setujui & Lompat)' },
      { keys: ['Alt+A'], label: 'Review: Approve File (Stage)' },
      { keys: ['Alt+R'], label: 'Review: Reject File (Discard)' },
      { keys: ['Alt+S'], label: 'Review: Stage Hunk / Blok Terpilih' },
      { keys: ['Alt+D'], label: 'Review: Discard Hunk / Blok Terpilih' },
      { keys: ['Alt+[', 'Alt+]'], label: 'Review: Navigasi Antar Hunk / Blok' },
      { keys: ['Alt+←', 'Alt+→'], label: 'Review: Navigasi File Diff Sebelum / Sesudah' }
    ]
  },
  {
    title: 'Tools',
    items: [
      { keys: [kb('taskPanel', 'Ctrl+Shift+M')], label: 'Buka/Tutup Panel Tasks', customizable: true },
      { keys: [kb('runTask', 'Ctrl+Shift+B')], label: 'Jalankan Task Utama', customizable: true },
      { keys: [kb('aiPanel', 'Ctrl+Shift+I')], label: 'Buka AI CLI Runner', customizable: true }
    ]
  }
])

const filteredGroups = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return groups.value
  return groups.value
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (i) => i.label.toLowerCase().includes(q) || i.keys.some((k) => k.toLowerCase().includes(q))
      )
    }))
    .filter((g) => g.items.length > 0)
})

const totalCount = computed(() =>
  filteredGroups.value.reduce((acc, g) => acc + g.items.length, 0)
)
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-[130] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 font-sans select-none"
      @mousedown.self="emit('update:open', false)"
    >
      <div
        class="bg-[#12131a] border border-border w-full max-w-2xl rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh] animate-in zoom-in-95 duration-100"
      >
        <!-- Header -->
        <div class="flex items-center justify-between px-5 py-3.5 border-b border-border bg-[#181924]">
          <div class="flex items-center gap-2.5">
            <div class="p-1.5 rounded-lg bg-primary/20 text-primary">
              <Keyboard class="w-4 h-4" />
            </div>
            <div>
              <h3 class="text-sm font-bold text-foreground">Keyboard Shortcuts</h3>
              <p class="text-[11px] text-muted-foreground">
                Daftar pintasan keyboard MyTermin. Yang bertanda dapat diubah di Settings → Pintasan.
              </p>
            </div>
          </div>
          <button
            class="p-1.5 hover:bg-white/10 rounded-lg text-muted-foreground hover:text-foreground transition-colors"
            @click="emit('update:open', false)"
          >
            <X class="w-4 h-4" />
          </button>
        </div>

        <!-- Search -->
        <div class="px-5 py-2.5 border-b border-border/60 bg-[#0d0e14]">
          <div class="flex items-center gap-2 bg-[#181924] border border-border/60 focus-within:border-primary px-2.5 py-1.5 rounded-lg">
            <Search class="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              placeholder="Cari shortcut atau aksi..."
              class="flex-1 bg-transparent border-none outline-none text-xs text-foreground placeholder:text-muted-foreground"
            />
          </div>
        </div>

        <!-- Groups -->
        <div class="p-5 overflow-y-auto flex-1 space-y-5">
          <div v-for="group in filteredGroups" :key="group.title" class="space-y-1.5">
            <h4 class="text-[10px] font-bold uppercase tracking-wider text-primary/90">{{ group.title }}</h4>
            <div class="space-y-0.5">
              <div
                v-for="item in group.items"
                :key="group.title + item.label"
                class="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-lg hover:bg-[#181924] transition-colors"
              >
                <span class="text-xs text-foreground/90 min-w-0 truncate">{{ item.label }}</span>
                <div class="flex items-center gap-1.5 flex-shrink-0">
                  <UiTooltip
                    v-if="item.customizable"
                    text="Dapat diubah di Settings → Pintasan"
                    side="left"
                    class="flex-shrink-0"
                  >
                    <span
                      class="px-1 py-0.5 rounded text-[9px] font-medium bg-primary/15 text-primary border border-primary/30"
                    >
                      dapat diubah
                    </span>
                  </UiTooltip>
                  <kbd
                    v-for="k in item.keys.filter(Boolean)"
                    :key="k"
                    class="px-2 py-0.5 rounded-md bg-[#0d0e14] border border-border/70 text-[10px] font-mono text-muted-foreground whitespace-nowrap"
                  >
                    {{ k }}
                  </kbd>
                  <span
                    v-if="item.keys.filter(Boolean).length === 0"
                    class="text-[10px] italic text-muted-foreground/60"
                  >
                    Tidak diset
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div v-if="totalCount === 0" class="p-8 text-center text-xs text-muted-foreground">
            Tidak ada shortcut yang cocok dengan "{{ query }}"
          </div>
        </div>

        <!-- Footer -->
        <div class="flex items-center justify-between px-5 py-2.5 bg-[#0e0f14] border-t border-border/50 text-[11px] text-muted-foreground font-mono">
          <span>{{ totalCount }} pintasan</span>
          <button
            class="flex items-center gap-1.5 px-2 py-1 rounded-md border border-border/60 bg-[#181924] text-foreground transition-colors hover:bg-primary/15 hover:border-primary/40 cursor-pointer"
            @click="emit('open-keybindings')"
          >
            <Settings class="w-3 h-3 text-primary" />
            <span>Ubah di Settings → Pintasan</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
