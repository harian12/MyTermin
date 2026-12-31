<script setup lang="ts">
import { defineAsyncComponent, watchEffect, type Ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { PhysicalSize, PhysicalPosition } from '@tauri-apps/api/dpi'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { isSamePath } from '~/utils/pathContainment'
import { GitBranch, GitCommit, FolderOpen, Rows2, Columns2, ArrowLeftRight, Sparkles, ArrowDown, ArrowUp, FileEdit, RefreshCw, Loader2 } from 'lucide-vue-next'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useEditorStore } from '~/composables/useEditorStore'
import { useProjectExplorer } from '~/composables/useProjectExplorer'
import { useGitExtras } from '~/composables/useGitExtras'
import { useGitHubActions } from '~/composables/useGitHubActions'
import { useUpdater } from '~/composables/useUpdater'
import { useGitModals } from '~/composables/useGitModals'
import { useModalStack } from '~/composables/useModalStack'

// Lazy-load heavy modals and editor pane so startup does not pull Monaco or closed dialogs
const CodeEditorPane = defineAsyncComponent(() => import('~/components/CodeEditorPane.vue'))
const CommandPalette = defineAsyncComponent(() => import('~/components/CommandPalette.vue'))
const CommandHistoryPalette = defineAsyncComponent(() => import('~/components/CommandHistoryPalette.vue'))
const QuickFilePickerModal = defineAsyncComponent(() => import('~/components/QuickFilePickerModal.vue'))
const GlobalSearchModal = defineAsyncComponent(() => import('~/components/GlobalSearchModal.vue'))
const ShortcutsCheatsheetModal = defineAsyncComponent(() => import('~/components/ShortcutsCheatsheetModal.vue'))
const PresetModal = defineAsyncComponent(() => import('~/components/PresetModal.vue'))
const SettingsModal = defineAsyncComponent(() => import('~/components/SettingsModal.vue'))
const UpdateNotificationModal = defineAsyncComponent(() => import('~/components/UpdateNotificationModal.vue'))
const GitBranchModal = defineAsyncComponent(() => import('~/components/GitBranchModal.vue'))
const GitGraphModal = defineAsyncComponent(() => import('~/components/GitGraphModal.vue'))
const GitStashModal = defineAsyncComponent(() => import('~/components/GitStashModal.vue'))
const BranchCompareModal = defineAsyncComponent(() => import('~/components/BranchCompareModal.vue'))
const GitActionsModal = defineAsyncComponent(() => import('~/components/GitActionsModal.vue'))
const PortManagerModal = defineAsyncComponent(() => import('~/components/PortManagerModal.vue'))
const AiPanelModal = defineAsyncComponent(() => import('~/components/AiPanelModal.vue'))
const OnboardingModal = defineAsyncComponent(() => import('~/components/OnboardingModal.vue'))

const {
  workstations,
  activeWorkstationId,
  activeWorkstation,
  addWorkstation,
  switchWorkstation,
  removeWorkstation,
  terminals,
  renameTerminal,
  activeTerminalId,
  currentLayout,
  nextTab,
  prevTab,
  addTerminal,
  duplicateTerminal,
  removeTerminal,
  moveTerminalTab,
  toggleSidebar,
  isSidebarOpen,
  nextWorkstation,
  prevWorkstation,
  setLayout,
  togglePinTerminal,
  reopenClosedTerminal,
  toggleBroadcastInput,
  initFromStorage,
  loadCustomPresets,
  saveSession,
  sessionReady,
  applyStartupPreset,
  backgroundAlerts,
  runningPanes
} = useWorkspaceStore()
const {
  isEditorVisible,
  isTerminalVisible,
  viewportMode,
  splitOrientation,
  editorPosition,
  editorSplitPercent,
  initLayoutPrefs,
  saveLayoutPrefs,
  swapEditorTerminal,
  openFiles,
  openFile,
  lastFocusedPane,
  activeFile,
  activeFileId,
  createScratchpadFile,
  closeActiveFile,
  reopenClosedTab,
  nextFileTab,
  prevFileTab,
  editorCursorPos,
  activeLineBlame,
  initEditorSession,
  saveEditorSession,
  reloadOpenFilesFromDisk,
  reloadFile,
  saveAll
} = useEditorStore()
const { gitBranch, gitOverview, refreshGitStatus, setWorkstationFolder, startGitPolling, stopGitPolling, fetchBranches, pullGit, pushGit } = useProjectExplorer()
const { aheadBehind, fetchAll } = useGitExtras()
const {
  runningCount: actionsRunningCount,
  repoInfo,
  activeBranchFilter,
  isPollingActive: isActionsPollingActive,
  detectRepo,
  fetchRuns: fetchCiRuns
} = useGitHubActions()
const sidebarActiveTab = useState<'explorer' | 'search' | 'git' | 'terminals'>('sidebar-active-tab', () => 'explorer')
const { isTauri, pasteFromClipboard, copyToClipboard } = useTauriPty()
const { isShortcut, requestDesktopNotification, settings, updateSettings, initSettings, flushSettingsSave } = useSettingsStore()
const { showAppConfirm, showAppPrompt, dialog: appDialog } = useAppDialog()
const { flushHistorySave, isPaletteOpen: isHistoryPaletteOpen } = useCommandHistory()
const { loadConfig, loadEnvFile, envEntries, reset: resetProjectConfig } = useProjectConfig()
const { error: logError } = useDiagnostics()
const {
  showGitBranchModal,
  gitBranchModalTab,
  showGitGraphModal,
  showGitStashModal,
  showBranchCompareModal,
  showGitActionsModal,
  openBranchModal
} = useGitModals()
const { hasAnyModal } = useModalStack()
const appAnyModalOpen = useState<boolean>('app-any-modal-open', () => false)

const envEntriesAreEmpty = () => envEntries.value.length === 0

const isBenignDisposalError = (msg: string, stack = ''): boolean => {
  const looksLikeEditorOrTerm = /monaco|xterm|textmodel|diffeditor|webgl/i.test(`${msg}\n${stack}`)
  if (!looksLikeEditorOrTerm) return false
  return msg.includes('_isDisposed') || msg.includes('Model not found')
}

// Error runtime global disimpan agar bisa dilihat di Pengaturan > Diagnostik
// tanpa harus membuka DevTools.
const handleGlobalError = (event: ErrorEvent) => {
  const msg = event.message || String(event.error?.message || event.error || 'unknown error')
  const stack = `${event.filename || ''}\n${event.error?.stack || ''}`
  if (isBenignDisposalError(msg, stack)) {
    event.preventDefault?.()
    return
  }
  logError('runtime', msg)
}

const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
  const reasonMsg = String(event.reason?.message || event.reason || 'unhandled rejection')
  const stack = String(event.reason?.stack || '')
  if (isBenignDisposalError(reasonMsg, stack)) {
    event.preventDefault?.()
    return
  }
  logError('promise', reasonMsg)
}
const {
  status: updateStatus,
  currentAppVersion,
  newVersion,
  downloadProgress,
  isDownloading: isDownloadingUpdate,
  hasUpdate,
  fetchCurrentVersion,
  checkForUpdates,
  cancelRelaunch,
} = useUpdater()

const isPresetModalOpen = ref(false)
const isSettingsModalOpen = ref(false)
const settingsInitialTab = ref<'appearance' | 'session' | 'shortcuts' | 'cli' | 'diagnostics'>('appearance')
const handleOpenSettingsTab = (tab?: string) => {
  if (tab) {
    settingsInitialTab.value = tab as any
  }
  isSettingsModalOpen.value = true
}
const isQuickPickerOpen = ref(false)
const isGlobalSearchOpen = ref(false)
const isShortcutsOpen = ref(false)
const isUpdateModalOpen = ref(false)
const handleOpenUpdater = () => {
  isUpdateModalOpen.value = true
  if (!hasUpdate.value && !isDownloadingUpdate.value) {
    checkForUpdates(false)
  }
}
const isPortManagerModalOpen = ref(false)
const isAiPanelOpen = ref(false)
const isOnboardingOpen = ref(false)

watch(isUpdateModalOpen, (isOpen) => {
  if (!isOpen && updateStatus.value === 'downloaded') {
    cancelRelaunch()
  }
})

const { portsList: activePortsList, fetchPorts, startPolling: startPortPolling, stopPolling: stopPortPolling } = usePortManager()

const openFooterBranchPicker = async () => {
  await fetchBranches()
  openBranchModal('branches')
}

const gitChangesCount = computed(() => {
  return (gitOverview.value?.staged?.length || 0) +
    (gitOverview.value?.unstaged?.length || 0) +
    (gitOverview.value?.untracked?.length || 0)
})

const isPullingFooter = ref(false)
const handleFooterPull = async () => {
  if (isPullingFooter.value) return
  isPullingFooter.value = true
  try {
    const res = await pullGit()
    if (res.success) {
      await refreshGitStatus()
    } else {
      await showAppConfirm(
        `Gagal melakukan Git Pull: ${res.error || 'Terjadi kesalahan saat git pull'}`,
        'Git Pull Gagal',
        'destructive',
        'Tutup'
      )
    }
  } finally {
    isPullingFooter.value = false
  }
}

const isPushingFooter = ref(false)
const handleFooterPush = async () => {
  if (isPushingFooter.value) return
  isPushingFooter.value = true
  try {
    const res = await pushGit()
    if (res.success) {
      await refreshGitStatus()
    } else {
      await showAppConfirm(
        `Gagal melakukan push: ${res.error || 'Terjadi kesalahan saat git push'}`,
        'Git Push',
        'info',
        'OK'
      )
    }
  } finally {
    isPushingFooter.value = false
  }
}

const isWindowMaximized = useState<boolean>('window-is-maximized', () => false)
const hasOpenedEditor = ref(false)
watch(isEditorVisible, (visible) => {
  if (visible) hasOpenedEditor.value = true
}, { immediate: true })

const isFetchingFooter = ref(false)
const handleFooterFetch = async () => {
  if (isFetchingFooter.value) return
  isFetchingFooter.value = true
  try {
    await fetchAll()
  } finally {
    isFetchingFooter.value = false
  }
}

const openGitSidebarTab = () => {
  sidebarActiveTab.value = 'git'
  isSidebarOpen.value = true
}
const { isOpen: isCommandPaletteOpen, togglePalette, openPalette } = useCommandPalette()

// Window State Persistence (size / position / maximized)
const WINDOW_STATE_KEY = 'mytermin_window_state_v1'
let windowStateTimer: any = null
let unlistenResize: (() => void) | null = null
let unlistenOpenPaths: (() => void) | null = null

interface ExternalOpenTarget {
  path: string
  isDir: boolean
}

const handleExternalOpenTargets = async (targets: ExternalOpenTarget[]) => {
  if (!Array.isArray(targets) || targets.length === 0) return

  const dirs = targets.filter(t => t.isDir && t.path)
  const files = targets.filter(t => !t.isDir && t.path)

  for (const dir of dirs) {
    const existingWs = workstations.value.find(w => w.folderPath && isSamePath(w.folderPath, dir.path))
    if (existingWs) {
      switchWorkstation(existingWs.id)
      continue
    }
    const folderName = dir.path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir.path
    if (!activeWorkstation.value?.folderPath) {
      await setWorkstationFolder(dir.path)
    } else {
      addWorkstation(folderName, currentLayout.value || 'single', [{ id: '', title: 'Terminal 1', cwd: dir.path }])
      await setWorkstationFolder(dir.path)
    }
  }

  for (const file of files) {
    await openFile(file.path)
  }
}
let unlistenMove: (() => void) | null = null
let unlistenClose: (() => void) | null = null
let allowWindowClose = false
let isConfirmingClose = false
let onWindowFocus: (() => void) | null = null
let onBeforeUnload: (() => void) | null = null
let startupUpdateTimer: ReturnType<typeof setTimeout> | null = null
let startupPortTimer: ReturnType<typeof setTimeout> | null = null
let startupCicdTimer: ReturnType<typeof setTimeout> | null = null
let cicdTimer: ReturnType<typeof setInterval> | null = null
let lastFocusPortFetchAt = 0
let lastFocusGitRefreshAt = 0
let projectConfigLoadSeq = 0

const persistWindowState = async () => {
  if (!isTauri.value) return
  try {
    const w = getCurrentWindow()
    if (await w.isMinimized()) {
      return // Jangan simpan koordinat saat minimized (Windows mengembalikan -32000, -32000)
    }
    if (await w.isMaximized()) {
      const raw = localStorage.getItem(WINDOW_STATE_KEY)
      const prev = raw ? JSON.parse(raw) : {}
      localStorage.setItem(WINDOW_STATE_KEY, JSON.stringify({ ...prev, maximized: true }))
      return
    }
    const size = await w.outerSize()
    const pos = await w.outerPosition()
    // Pastikan bukan koordinat minimized
    if (pos.x < -10000 || pos.y < -10000) return

    localStorage.setItem(WINDOW_STATE_KEY, JSON.stringify({
      maximized: false,
      width: size.width,
      height: size.height,
      x: pos.x,
      y: pos.y
    }))
  } catch {
    // Silent
  }
}

const restoreWindowState = async () => {
  if (!isTauri.value) return
  try {
    const w = getCurrentWindow()

    const raw = localStorage.getItem(WINDOW_STATE_KEY)
    if (raw) {
      const state = JSON.parse(raw)
      if (state.maximized) {
        await w.maximize()
      } else {
        const wVal = typeof state.width === 'number' && state.width >= 800 ? state.width : 1200
        const hVal = typeof state.height === 'number' && state.height >= 600 ? state.height : 800
        if (typeof state.width === 'number' && typeof state.height === 'number' && state.width >= 800 && state.height >= 600) {
          await w.setSize(new PhysicalSize(state.width, state.height))
        }
        // Validasi posisi agar monitor yang terputus tidak menyembunyikan window di luar layar
        if (
          typeof state.x === 'number' &&
          typeof state.y === 'number' &&
          state.x >= -wVal + 100 &&
          state.y >= 0 &&
          state.x < 10000 &&
          state.y < 10000
        ) {
          await w.setPosition(new PhysicalPosition(state.x, state.y))
        }
      }
    }

    // Pastikan window selalu tampil dan fokus di layar
    await w.show()
    await w.setFocus()
  } catch {
    // Silent
  }
}

const setupWindowStatePersistence = async () => {
  if (!isTauri.value) return
  await restoreWindowState()
  try {
    const w = getCurrentWindow()
    try {
      isWindowMaximized.value = await w.isMaximized()
    } catch {
      // Silent
    }
    const debounced = () => {
      clearTimeout(windowStateTimer)
      windowStateTimer = setTimeout(persistWindowState, 500)
    }
    unlistenResize = await w.onResized(async () => {
      debounced()
      try {
        isWindowMaximized.value = await w.isMaximized()
      } catch {
        // Silent
      }
    })
    unlistenMove = await w.onMoved(debounced)

    // Confirm before closing app while terminal processes are running
    unlistenClose = await w.onCloseRequested(async (event) => {
      if (allowWindowClose) return
      if (isConfirmingClose) {
        event.preventDefault()
        return
      }

      if (hasRunningProcesses()) {
        isConfirmingClose = true
        try {
          const ok = await showAppConfirm(
            'Masih ada proses yang berjalan di terminal (server, build, atau CLI aktif). Yakin ingin keluar?',
            'Konfirmasi Keluar',
            'warning',
            'Keluar'
          )
          if (!ok) {
            event.preventDefault()
            return
          }
        } finally {
          isConfirmingClose = false
        }
      }

      allowWindowClose = true
      saveSession(false, true)
      saveEditorSession(true)
      flushHistorySave()
      flushSettingsSave()
      await persistWindowState()

      try {
        await invoke('kill_all_ptys')
      } catch {
        // Silent
      }
    })
  } catch {
    // Silent
  }
}

// Track running processes independently of tab visibility so active tabs also trigger confirmation
const hasRunningProcesses = () => {
  return (
    Object.values(runningPanes.value || {}).some(Boolean) ||
    Object.values(backgroundAlerts.value || {}).some((s) => s === 'running')
  )
}

// Resizable Split
const isDraggingSplit = ref(false)
let splitDragRafId: number | null = null
let activeSplitMove: ((e: MouseEvent) => void) | null = null
let activeSplitUp: (() => void) | null = null
let activeSplitBlur: (() => void) | null = null

const cleanupSplitDrag = () => {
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
  isDraggingSplit.value = false
}

const startSplitDrag = (e: MouseEvent) => {
  e.preventDefault()
  cleanupSplitDrag()
  isDraggingSplit.value = true

  let lastClientX = e.clientX
  let lastClientY = e.clientY

  const onMouseMove = (moveEvent: MouseEvent) => {
    if (!isDraggingSplit.value || moveEvent.buttons === 0) {
      cleanupSplitDrag()
      return
    }
    lastClientX = moveEvent.clientX
    lastClientY = moveEvent.clientY
    if (splitDragRafId !== null) return
    splitDragRafId = requestAnimationFrame(() => {
      splitDragRafId = null
      const container = document.getElementById('editor-terminal-container')
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (splitOrientation.value === 'horizontal' && rect.width > 0) {
        const rawX = editorPosition.value === 'right' ? (rect.right - lastClientX) : (lastClientX - rect.left)
        const minEdPx = Math.min(280, rect.width * 0.25)
        const minTermPx = Math.min(320, rect.width * 0.25)
        const minPct = (minEdPx / rect.width) * 100
        const maxPct = 100 - (minTermPx / rect.width) * 100
        const newPercent = Math.min(Math.max((rawX / rect.width) * 100, minPct), Math.max(minPct, maxPct))
        editorSplitPercent.value = Math.round(newPercent)
      } else if (rect.height > 0) {
        const rawY = editorPosition.value === 'right' ? (rect.bottom - lastClientY) : (lastClientY - rect.top)
        const minEdPx = Math.min(140, rect.height * 0.25)
        const minTermPx = Math.min(160, rect.height * 0.25)
        const minPct = (minEdPx / rect.height) * 100
        const maxPct = 100 - (minTermPx / rect.height) * 100
        const newPercent = Math.min(Math.max((rawY / rect.height) * 100, minPct), Math.max(minPct, maxPct))
        editorSplitPercent.value = Math.round(newPercent)
      }
    })
  }

  const onMouseUp = () => {
    cleanupSplitDrag()
    saveLayoutPrefs()
  }

  const onBlur = () => {
    cleanupSplitDrag()
    saveLayoutPrefs()
  }

  activeSplitMove = onMouseMove
  activeSplitUp = onMouseUp
  activeSplitBlur = onBlur
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', onMouseUp)
  window.addEventListener('blur', onBlur)
}

// Context Menu State
const contextMenuVisible = ref(false)
const contextMenuPos = ref({ x: 0, y: 0 })
const contextMenuHasSelection = ref(false)
const contextMenuSelectionText = ref('')
const contextMenuPaneId = ref('')

const handlePaneContextMenu = (payload: { x: number; y: number; hasSelection: boolean; selectionText?: string; paneId: string }) => {
  contextMenuPos.value = { x: payload.x, y: payload.y }
  contextMenuHasSelection.value = payload.hasSelection
  contextMenuSelectionText.value = payload.selectionText || ''
  contextMenuPaneId.value = payload.paneId
  contextMenuVisible.value = true
}

const handleContextMenuAction = async (action: string) => {
  if (action === 'copy') {
    const sel = contextMenuSelectionText.value || window.getSelection()?.toString() || ''
    if (sel) {
      await copyToClipboard(sel)
    }
  } else if (action === 'paste') {
    try {
      const targetPane = contextMenuPaneId.value || activeTerminalId.value
      if (!targetPane) return
      await pasteFromClipboard(targetPane)
    } catch (e) {
      console.warn('Paste failed:', e)
    }
  } else if (action === 'clear') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${target}`, { detail: 'clear' }))
    }
  } else if (action === 'reset') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${target}`, { detail: 'reset' }))
    }
  } else if (action === 'search') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${target}`, { detail: 'search' }))
    }
  } else if (action === 'select-all') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${target}`, { detail: 'select-all' }))
    }
  } else if (action === 'export') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${target}`, { detail: 'export' }))
    }
  } else if (action === 'command-palette') {
    openPalette()
  } else if (action === 'new-tab') {
    addTerminal()
  } else if (action === 'git-worktrees') {
    await fetchBranches()
    openBranchModal('worktrees')
  } else if (action === 'duplicate') {
    duplicateTerminal(contextMenuPaneId.value || activeTerminalId.value)
  } else if (action === 'rename-tab') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target) {
      const term = terminals.value.find(t => t.id === target)
      const newTitle = await showAppPrompt(
        'Nama baru untuk tab terminal:',
        term?.title || 'Terminal',
        'Nama terminal...',
        'Ganti Nama Terminal'
      )
      if (newTitle && newTitle.trim()) {
        renameTerminal(target, newTitle.trim())
      }
    }
  } else if (action === 'toggle-pin-tab') {
    const target = contextMenuPaneId.value || activeTerminalId.value
    if (target) {
      togglePinTerminal(target)
    }
  } else if (action === 'close-tab') {
    if (contextMenuPaneId.value) {
      removeTerminal(contextMenuPaneId.value)
    }
  } else if (action === 'layout-single') {
    setLayout('single')
  } else if (action === 'layout-split-h') {
    setLayout('split-h')
  } else if (action === 'layout-split-v') {
    setLayout('split-v')
  } else if (action === 'layout-split-3') {
    setLayout('split-3')
  } else if (action === 'layout-grid-2x2') {
    setLayout('grid-2x2')
  } else if (action.startsWith('color-')) {
    const color = action.replace('color-', '')
    const targetPane = contextMenuPaneId.value || activeTerminalId.value
    if (targetPane) {
      const { setTerminalColor } = useWorkspaceStore()
      setTerminalColor(targetPane, color === 'none' ? undefined : color)
    }
  }
}

const openSettings = (tab: typeof settingsInitialTab.value = 'appearance') => {
  settingsInitialTab.value = tab
  isSettingsModalOpen.value = true
}

const openSettingsToKeybindings = () => {
  isShortcutsOpen.value = false
  openSettings('shortcuts')
}

const isTextInputFocused = (el: Element | null): boolean => {
  if (!el || el.closest('.xterm')) return false
  const tag = el.tagName?.toLowerCase()
  return tag === 'input' || tag === 'textarea' || (el as HTMLElement).isContentEditable
}

const hasOpenModal = () => (
  isPresetModalOpen.value ||
  isSettingsModalOpen.value ||
  isQuickPickerOpen.value ||
  isGlobalSearchOpen.value ||
  isShortcutsOpen.value ||
  isUpdateModalOpen.value ||
  showGitBranchModal.value ||
  showGitGraphModal.value ||
  showGitStashModal.value ||
  showBranchCompareModal.value ||
  showGitActionsModal.value ||
  isPortManagerModalOpen.value ||
  isAiPanelOpen.value ||
  isOnboardingOpen.value ||
  isCommandPaletteOpen.value ||
  isHistoryPaletteOpen.value ||
  appDialog.value.isOpen ||
  hasAnyModal()
)

watchEffect(() => {
  appAnyModalOpen.value = hasOpenModal()
})

// Global Keybindings
const handleKeydown = (e: KeyboardEvent) => {
  // Keyboard Shortcuts Cheatsheet: F1 or Ctrl+/ (hanya di luar editor kode & dialog blocking)
  if (e.key === 'F1' || ((e.ctrlKey || e.metaKey) && !e.altKey && e.key === '/')) {
    if (appDialog.value.isOpen) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    if ((e.ctrlKey || e.metaKey) && e.key === '/' && isTextInputFocused(activeEl)) return
    const isDirectlyInEditor = Boolean(
      activeEl?.closest('.monaco-editor') ||
      activeEl?.closest('.monaco-diff-editor') ||
      activeEl?.closest('#code-editor-pane')
    )
    const isEditorActive = isDirectlyInEditor || (isEditorVisible.value && lastFocusedPane.value === 'editor')
    if (isEditorActive && (e.ctrlKey || e.metaKey) && e.key === '/') {
      // Biarkan Monaco Editor menangani Ctrl+/ untuk toggle komentar baris
      return
    }
    e.preventDefault()
    isShortcutsOpen.value = !isShortcutsOpen.value
    return
  }

  // Command Palette tetap bisa dibuka kapan saja
  if (isShortcut(e, 'commandPalette')) {
    e.preventDefault()
    togglePalette()
    return
  }

  // Quick Open File: Ctrl+P / Cmd+P (Hanya di Editor, bukan saat terminal fokus atau modal lain terbuka)
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'p' || e.key === 'P')) {
    if (hasOpenModal() && !isQuickPickerOpen.value) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const isDirectlyInTerminal = Boolean(activeEl?.closest('.xterm') || activeEl?.closest('#terminal-grid-container'))
    if (!isDirectlyInTerminal) {
      e.preventDefault()
      isQuickPickerOpen.value = !isQuickPickerOpen.value
      return
    }
  }

  // Saat modal terbuka, jangan jalankan shortcut non-global workspace
  if (hasOpenModal()) return

  // Global Search in Files: Ctrl+Shift+F / Cmd+Shift+F (Buka tab Search di Sidebar persis VS Code)
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault()
    if (!isSidebarOpen.value) {
      isSidebarOpen.value = true
    }
    sidebarActiveTab.value = 'search'
    nextTick(() => {
      window.dispatchEvent(new CustomEvent('focus-sidebar-search'))
    })
    return
  }

  const focusedEl = typeof document !== 'undefined' ? document.activeElement : null
  const inTextInput = isTextInputFocused(focusedEl)

  // Reopen Closed Editor Tab: default Ctrl+Shift+T ( customizable via keybindings)
  if (isShortcut(e, 'reopenClosedTab')) {
    e.preventDefault()
    reopenClosedTab()
    return
  }

  // New Draft / Scratchpad File: Ctrl+N / Cmd+N (Hanya saat bukan di terminal / input)
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
    if (inTextInput) return
    const isDirectlyInTerminal = Boolean(focusedEl?.closest('.xterm') || focusedEl?.closest('#terminal-grid-container'))
    if (!isDirectlyInTerminal) {
      e.preventDefault()
      createScratchpadFile()
      return
    }
  }

  // Open New Blank Window: Ctrl+Shift+N / Cmd+Shift+N
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
    e.preventDefault()
    if (isTauri.value) {
      invoke('open_new_window', { blank: true }).catch(console.error)
    } else {
      window.open(window.location.origin, '_blank')
    }
    return
  }

  // Close Workstation: Ctrl+Shift+W / Cmd+Shift+W
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 'w' || e.key === 'W')) {
    e.preventDefault()
    if (activeWorkstationId.value) {
      removeWorkstation(activeWorkstationId.value)
    }
    return
  }

  // Save All: Ctrl+Shift+S / Cmd+Shift+S
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    saveAll()
    return
  }

  // Toggle Sidebar (gunakan isShortcut agar Ctrl+Alt+B / Ctrl+Shift+B tidak tertelan)
  if (isShortcut(e, 'toggleSidebar')) {
    e.preventDefault()
    toggleSidebar()
    return
  }

  // Cyclic navigation: Context-aware Ctrl+Tab & Ctrl+Shift+Tab
  if (e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'Tab' || e.code === 'Tab')) {
    e.preventDefault()
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const isDirectlyInTerminal = Boolean(activeEl?.closest('.xterm') || activeEl?.closest('#terminal-grid-container'))
    const isDirectlyInEditor = Boolean(activeEl?.closest('.monaco-editor') || activeEl?.closest('#code-editor-pane') || activeEl?.closest('.monaco-diff-editor'))

    const isEditorActive = isDirectlyInEditor || (!isDirectlyInTerminal && lastFocusedPane.value === 'editor')

    if (isEditorActive && isEditorVisible.value && openFiles.value.length > 0) {
      if (e.shiftKey) {
        prevFileTab()
      } else {
        nextFileTab()
      }
    } else {
      if (e.shiftKey) {
        prevTab()
      } else {
        nextTab()
      }
    }
    return
  }

  // Custom Keybindings
  if (isShortcut(e, 'newTab')) {
    e.preventDefault()
    addTerminal()
    return
  }

  // Deteksi fokus editor vs terminal untuk shortcut kontekstual
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null
  const isDirectlyInTerminal = Boolean(activeEl?.closest('.xterm') || activeEl?.closest('#terminal-grid-container'))
  const isDirectlyInEditor = Boolean(
    activeEl?.closest('.monaco-editor') ||
    activeEl?.closest('.monaco-diff-editor') ||
    activeEl?.closest('#code-editor-pane')
  )
  const isEditorActive = isDirectlyInEditor || (!isDirectlyInTerminal && lastFocusedPane.value === 'editor')

  // Di editor: Ctrl+R memuat ulang file aktif dari disk
  const isCtrlR = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 'r' || e.key === 'R')
  if (isEditorActive && isEditorVisible.value && isCtrlR) {
    e.preventDefault()
    if (activeFileId.value) {
      reloadFile()
    }
    return
  }

  if (isShortcut(e, 'commandHistory')) {
    if (isEditorActive && isEditorVisible.value) {
      // Abaikan histori perintah terminal bila sedang berada di editor
      return
    }
    e.preventDefault()
    const { togglePalette: toggleHistoryPalette } = useCommandHistory()
    toggleHistoryPalette()
    return
  }

  if (isShortcut(e, 'searchBuffer')) {
    if (inTextInput) return
    if (isEditorActive && isEditorVisible.value && openFiles.value.length > 0) {
      // Biarkan Monaco Editor menangani Ctrl+F untuk mencari di file aktif
      return
    }

    e.preventDefault()
    if (activeTerminalId.value && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${activeTerminalId.value}`, { detail: 'search' }))
    }
    return
  }

  if (isShortcut(e, 'closeTab')) {
    if (inTextInput) return
    e.preventDefault()
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const isDirectlyInTerminal = Boolean(activeEl?.closest('.xterm') || activeEl?.closest('#terminal-grid-container'))
    const isDirectlyInEditor = Boolean(
      activeEl?.closest('.monaco-editor') ||
      activeEl?.closest('.monaco-diff-editor') ||
      activeEl?.closest('#code-editor-pane')
    )

    // Tab editor cuma div dengan @click, tidak focusable — jadi activeElement
    // tetap body saat tab diklik dan deteksi ancestor jadi gagal. lastFocusedPane
    // sudah dicatat lewat @focusin, pakai itu sebagai fallback.
    const isEditorActive = isDirectlyInEditor || (!isDirectlyInTerminal && lastFocusedPane.value === 'editor')

    if (isEditorActive && isEditorVisible.value && activeFileId.value) {
      closeActiveFile()
    } else if (activeTerminalId.value) {
      removeTerminal(activeTerminalId.value)
    }
    return
  }

  if (isShortcut(e, 'duplicateTab')) {
    e.preventDefault()
    duplicateTerminal()
    return
  }

  if (isShortcut(e, 'reopenClosedTerminal')) {
    e.preventDefault()
    reopenClosedTerminal()
    return
  }

  if (isShortcut(e, 'toggleBroadcastInput')) {
    e.preventDefault()
    toggleBroadcastInput()
    return
  }

  if (isShortcut(e, 'splitHorizontal')) {
    e.preventDefault()
    setLayout('split-h')
    return
  }

  if (isShortcut(e, 'splitVertical')) {
    e.preventDefault()
    setLayout('split-v')
    return
  }

  if (isShortcut(e, 'grid2x2')) {
    e.preventDefault()
    setLayout('grid-2x2')
    return
  }

  if (isShortcut(e, 'singleView')) {
    e.preventDefault()
    setLayout('single')
    return
  }

  if (isShortcut(e, 'aiPanel')) {
    e.preventDefault()
    isAiPanelOpen.value = true
    return
  }

  // Tab Reorder Shortcuts
  if (e.ctrlKey && e.shiftKey && !e.altKey) {
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault()
      const curIdx = terminals.value.findIndex(t => t.id === activeTerminalId.value)
      if (curIdx > 0) {
        moveTerminalTab(curIdx, curIdx - 1)
      }
      return
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      e.preventDefault()
      const curIdx = terminals.value.findIndex(t => t.id === activeTerminalId.value)
      if (curIdx !== -1 && curIdx < terminals.value.length - 1) {
        moveTerminalTab(curIdx, curIdx + 1)
      }
      return
    } else if (e.key === 'P' || e.key === 'p') {
      e.preventDefault()
      isPresetModalOpen.value = true
    }
  }
}

// Folder project bisa diganti kapan saja; env & config ikut dimuat ulang
// supaya terminal berikutnya langsung memakai nilai yang benar.
watch(
  () => activeWorkstation.value?.folderPath,
  async (folder) => {
    const seq = ++projectConfigLoadSeq
    if (!folder || settings.value.useProjectConfig === false) {
      resetProjectConfig()
      return
    }
    await loadConfig(folder)
    if (seq !== projectConfigLoadSeq) return
    if (envEntriesAreEmpty()) {
      await loadEnvFile(folder)
    }
  }
)

onMounted(async () => {
  // Muat settings & custom presets tanpa syarat agar jendela blank tidak boot
  // dengan default lalu berisiko menimpa localStorage saat user mengubah pengaturan.
  initSettings()
  initLayoutPrefs()
  loadCustomPresets()

  let isBlank = false
  if (isTauri.value) {
    try {
      isBlank = await invoke<boolean>('is_blank_startup')
    } catch (e) {
      console.warn('Check blank startup failed:', e)
    }
  }

  try {
    if (!isBlank) {
      initFromStorage()
      await initEditorSession()

      // Apply startup presets BEFORE sessionReady so initial PTYs spawn with preset cwd/command
      const startupIds = settings.value.startupPresetIds || []
      if (startupIds.length > 0) {
        await applyStartupPreset(settings.value)
      }
    }
  } catch (err) {
    logError('startup', `Gagal memulihkan sesi: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    // Sesi selesai dipulihkan (atau sengaja dikosongkan) — izinkan terminal spawn PTY.
    // Tanpa flag ini PTY bisa spawn duluan dengan state default (tanpa folder project)
    // sehingga Rust fallback ke cwd proses aplikasi (home user).
    sessionReady.value = true
  }

  // Env & config project ikut dimuat sebelum PTY pertama spawn.
  const bootFolder = activeWorkstation.value?.folderPath
  if (!isBlank && bootFolder && settings.value.useProjectConfig !== false) {
    const seq = ++projectConfigLoadSeq
    await loadConfig(bootFolder)
    if (seq === projectConfigLoadSeq && envEntriesAreEmpty()) {
      await loadEnvFile(bootFolder)
    }
  } else {
    resetProjectConfig()
  }

  // Tangani file/folder yang dibuka dari Windows Explorer (double-click / Open with / klik kanan)
  if (isTauri.value) {
    try {
      unlistenOpenPaths = await listen<ExternalOpenTarget[]>('mytermin-open-paths', (event) => {
        if (Array.isArray(event.payload) && event.payload.length > 0) {
          void handleExternalOpenTargets(event.payload)
        }
      })
    } catch (e) {
      console.warn('Failed to listen for open-paths event:', e)
    }
    try {
      const startupTargets = await invoke<ExternalOpenTarget[]>('consume_startup_paths')
      if (Array.isArray(startupTargets) && startupTargets.length > 0) {
        await handleExternalOpenTargets(startupTargets)
      }
    } catch (e) {
      console.warn('Consume startup paths failed:', e)
    }
  }

  // Onboarding hanya sekali per instalasi.
  if (!isBlank && settings.value.firstRunDone !== true) {
    isOnboardingOpen.value = true
  }

  window.addEventListener('keydown', handleKeydown, true)
  requestDesktopNotification()
  setupWindowStatePersistence()
  
  // Background check for update pada startup (jangan potong onboarding)
  if (isTauri.value) {
    fetchCurrentVersion()
    startupUpdateTimer = setTimeout(async () => {
      const hasNew = await checkForUpdates(true)
      if (hasNew && !isOnboardingOpen.value) {
        isUpdateModalOpen.value = true
      }
    }, 2500)
  }

  // Background poller santai untuk hemat CPU/baterai di spek rendah (4GB RAM)
  // Tunda port polling ~1.5s agar tidak berebut sumber daya dengan spawn PTY awal
  startupPortTimer = setTimeout(() => {
    startupPortTimer = null
    startPortPolling(10000, 'app')
  }, 1500)
  startGitPolling(8000)

  // Saat window kembali aktif (alt-tab), sinkronisasi instan dengan cooldown ringan
  onWindowFocus = () => {
    const now = Date.now()
    if (activeWorkstation.value?.folderPath && now - lastFocusGitRefreshAt >= 2500) {
      lastFocusGitRefreshAt = now
      refreshGitStatus()
    }
    if (now - lastFocusPortFetchAt >= 5000) {
      lastFocusPortFetchAt = now
      fetchPorts()
    }
    reloadOpenFilesFromDisk()
  }
  window.addEventListener('focus', onWindowFocus)

  // Background check CI/CD pipeline runs (setiap 45 detik jika repo GitHub/GitLab terdeteksi dan jendela aktif)
  if (isTauri.value) {
    startupCicdTimer = setTimeout(async () => {
      if (activeWorkstation.value?.folderPath && gitBranch.value) {
        const detected = await detectRepo()
        if (detected && detected.provider !== 'unknown') {
          await fetchCiRuns(activeBranchFilter.value, true)
        }
      }
    }, 4000)
    cicdTimer = setInterval(async () => {
      if (typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) return
      if (!activeWorkstation.value?.folderPath || !gitBranch.value) return
      if (!repoInfo.value || repoInfo.value.provider === 'unknown') return
      if (isActionsPollingActive.value) return
      await fetchCiRuns(activeBranchFilter.value, true)
    }, 45000)
  }

  onBeforeUnload = () => {
    saveSession(false, true)
    saveEditorSession(true)
    flushHistorySave()
    flushSettingsSave()
    persistWindowState()
    if (windowStateTimer) { clearTimeout(windowStateTimer); windowStateTimer = null }
    if (startupUpdateTimer) { clearTimeout(startupUpdateTimer); startupUpdateTimer = null }
    if (startupPortTimer) { clearTimeout(startupPortTimer); startupPortTimer = null }
    if (startupCicdTimer) { clearTimeout(startupCicdTimer); startupCicdTimer = null }
    if (cicdTimer) { clearInterval(cicdTimer); cicdTimer = null }
    cleanupSplitDrag()
    stopPortPolling('app')
    stopGitPolling()
    if (onWindowFocus) window.removeEventListener('focus', onWindowFocus)
  }
  window.addEventListener('beforeunload', onBeforeUnload)
  window.addEventListener('error', handleGlobalError)
  window.addEventListener('unhandledrejection', handleUnhandledRejection)
})

onBeforeUnmount(() => {
  saveSession(false, true)
  saveEditorSession(true)
  flushHistorySave()
  flushSettingsSave()
  if (windowStateTimer) { clearTimeout(windowStateTimer); windowStateTimer = null }
  if (startupUpdateTimer) { clearTimeout(startupUpdateTimer); startupUpdateTimer = null }
  if (startupPortTimer) { clearTimeout(startupPortTimer); startupPortTimer = null }
  if (startupCicdTimer) { clearTimeout(startupCicdTimer); startupCicdTimer = null }
  if (cicdTimer) { clearInterval(cicdTimer); cicdTimer = null }
  cleanupSplitDrag()
  unlistenResize?.()
  unlistenResize = null
  unlistenMove?.()
  unlistenMove = null
  unlistenClose?.()
  unlistenClose = null
  unlistenOpenPaths?.()
  unlistenOpenPaths = null
  stopPortPolling('app')
  stopGitPolling()
  window.removeEventListener('keydown', handleKeydown, true)
  if (onWindowFocus) window.removeEventListener('focus', onWindowFocus)
  if (onBeforeUnload) window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('error', handleGlobalError)
  window.removeEventListener('unhandledrejection', handleUnhandledRejection)
})
</script>

<template>
  <div
    class="flex flex-col h-screen w-screen bg-background overflow-hidden font-sans select-none"
    @contextmenu.prevent
  >
    <!-- Custom Draggable TitleBar with Workstation Tabs -->
    <TitleBar
      @open-presets="isPresetModalOpen = true"
      @open-settings="isSettingsModalOpen = true"
      @open-palette="isCommandPaletteOpen = true"
      @open-shortcuts="isShortcutsOpen = true"
      @open-ports="isPortManagerModalOpen = true"
    />

    <!-- Main Workspace Viewport: Sidebar Workstation Kiri + Editor / Terminal Viewport Kanan -->
    <main class="flex-1 w-full h-[calc(100vh-2.5rem-1.5rem)] overflow-hidden flex relative">
      <WorkstationSidebar
        @open-presets="isPresetModalOpen = true"
        @open-palette="isCommandPaletteOpen = true"
        @open-settings="handleOpenSettingsTab"
        @open-git-actions="showGitActionsModal = true"
      />
      <!-- Right Content Area (Editor + Terminal Layout) -->
      <div
        id="editor-terminal-container"
        :data-editor-position="editorPosition"
        :class="[
          'flex-1 h-full overflow-hidden flex relative',
          splitOrientation === 'horizontal'
            ? (editorPosition === 'right' ? 'flex-row-reverse' : 'flex-row')
            : (editorPosition === 'right' ? 'flex-col-reverse' : 'flex-col')
        ]"
      >
        <!-- Code Editor Pane (v-show preserves editor state & avoids remount) -->
        <div
          v-show="isEditorVisible"
          :data-focused="isEditorVisible && isTerminalVisible && lastFocusedPane === 'editor' ? 'true' : undefined"
          :style="{
            width: viewportMode === 'split' && splitOrientation === 'horizontal' ? `${editorSplitPercent}%` : '100%',
            height: viewportMode === 'split' && splitOrientation === 'vertical' ? `${editorSplitPercent}%` : '100%'
          }"
          class="overflow-hidden flex-shrink-0 relative transition-none"
        >
          <div
            v-if="isEditorVisible && isTerminalVisible"
            :class="[
              'pointer-events-none absolute top-0 left-0 right-0 h-[2px] z-30 transition-colors duration-150',
              lastFocusedPane === 'editor' ? 'bg-primary' : 'bg-transparent'
            ]"
          />
          <CodeEditorPane v-if="hasOpenedEditor" />
        </div>

        <!-- Draggable Resizer Bar -->
        <div
          v-show="isEditorVisible && isTerminalVisible"
          :class="[
            'flex-shrink-0 transition-colors z-20 select-none flex items-center justify-center group',
            isDraggingSplit ? 'bg-primary/60' : 'bg-border hover:bg-primary',
            splitOrientation === 'horizontal' ? 'w-1.5 h-full cursor-col-resize' : 'h-1.5 w-full cursor-row-resize'
          ]"
          @mousedown="startSplitDrag"
        >
          <div
            :class="[
              'bg-muted-foreground/30 group-hover:bg-primary-foreground rounded-full',
              splitOrientation === 'horizontal' ? 'w-0.5 h-6' : 'h-0.5 w-6'
            ]"
          />
        </div>

        <!-- Terminal Layout Grid (v-show preserves PTY processes & avoids re-running) -->
        <div
          v-show="isTerminalVisible"
          :data-focused="isEditorVisible && isTerminalVisible && lastFocusedPane === 'terminal' ? 'true' : undefined"
          class="flex-1 h-full overflow-hidden relative min-w-0 min-h-0"
        >
          <div
            v-if="isEditorVisible && isTerminalVisible"
            :class="[
              'pointer-events-none absolute top-0 left-0 right-0 h-[2px] z-30 transition-colors duration-150',
              lastFocusedPane === 'terminal' ? 'bg-primary' : 'bg-transparent'
            ]"
          />
          <LayoutGrid
            @open-presets="isPresetModalOpen = true"
            @contextmenu="handlePaneContextMenu"
          />
        </div>
      </div>
    </main>

    <!-- Global Workspace Status Bar (Always Visible across Terminal & Editor) -->
    <footer
      class="h-6 w-full bg-[#0a0b0f] border-t border-border/60 px-3 flex items-center justify-between text-[11px] font-mono select-none z-30 flex-shrink-0 text-muted-foreground"
      data-tauri-drag-region
    >
      <!-- Left: Git Branch, Folder Path, Workspace Name -->
      <div class="flex items-center gap-3 truncate max-w-[60%]">
        <!-- Git Branch Badge / Selector with Ahead/Behind indicator -->
        <UiTooltip v-if="gitBranch" :text="aheadBehind?.has_upstream ? `Git Branch: ${gitBranch} (vs ${aheadBehind.upstream}: ${aheadBehind.ahead} ahead, ${aheadBehind.behind} behind). Klik untuk beralih/buat branch.` : `Git Branch: ${gitBranch} (Klik untuk beralih atau buat branch)`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1.5 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-primary hover:text-primary/90 transition-colors cursor-pointer font-medium"
            @click="openFooterBranchPicker"
          >
            <GitBranch class="w-3.5 h-3.5 text-primary flex-shrink-0" />
            <span>{{ gitBranch }}</span>
            <span v-if="aheadBehind?.has_upstream && (aheadBehind.ahead > 0 || aheadBehind.behind > 0)" class="flex items-center gap-1 font-mono text-[10px] ml-0.5">
              <span v-if="aheadBehind.ahead > 0" class="text-emerald-400 font-semibold">↑{{ aheadBehind.ahead }}</span>
              <span v-if="aheadBehind.behind > 0" class="text-amber-400 font-semibold">↓{{ aheadBehind.behind }}</span>
            </span>
          </button>
        </UiTooltip>

        <!-- Pull Button / Indicator if behind > 0 -->
        <UiTooltip v-if="gitBranch && aheadBehind?.has_upstream && aheadBehind.behind > 0" :text="`Tarik ${aheadBehind.behind} commit dari ${aheadBehind.upstream} (Git Pull)`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 border border-amber-500/30 hover:bg-amber-500/25 transition-colors cursor-pointer font-medium text-[10px]"
            :disabled="isPullingFooter"
            @click="handleFooterPull"
          >
            <RefreshCw v-if="isPullingFooter" class="w-3 h-3 text-amber-400 animate-spin" />
            <ArrowDown v-else class="w-3 h-3 text-amber-400" />
            <span>Pull {{ aheadBehind.behind }}</span>
          </button>
        </UiTooltip>

        <!-- Push Button / Indicator if ahead > 0 -->
        <UiTooltip v-if="gitBranch && aheadBehind?.has_upstream && aheadBehind.ahead > 0" :text="`Kirim ${aheadBehind.ahead} commit ke ${aheadBehind.upstream} (Git Push)`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500/25 transition-colors cursor-pointer font-medium text-[10px]"
            :disabled="isPushingFooter"
            @click="handleFooterPush"
          >
            <RefreshCw v-if="isPushingFooter" class="w-3 h-3 text-emerald-400 animate-spin" />
            <ArrowUp v-else class="w-3 h-3 text-emerald-400" />
            <span>Push {{ aheadBehind.ahead }}</span>
          </button>
        </UiTooltip>

        <!-- Quick Fetch / Sync Button -->
        <UiTooltip v-if="gitBranch" text="Fetch status dari remote (Git Fetch)" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            :disabled="isFetchingFooter"
            @click="handleFooterFetch"
          >
            <RefreshCw :class="['w-3 h-3', isFetchingFooter ? 'animate-spin text-primary' : '']" />
          </button>
        </UiTooltip>

        <!-- Changes Badge Button (Open Git Sidebar Tab) -->
        <UiTooltip v-if="gitBranch && gitChangesCount > 0" :text="`${gitChangesCount} berkas berubah (${gitOverview.staged.length} staged, ${gitOverview.unstaged.length} unstaged, ${gitOverview.untracked.length} untracked). Klik untuk buka panel Git.`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-400 border border-sky-500/30 hover:bg-sky-500/25 transition-colors cursor-pointer text-[10px] font-medium"
            @click="openGitSidebarTab"
          >
            <FileEdit class="w-3 h-3 text-sky-400" />
            <span>{{ gitChangesCount }} Perubahan</span>
          </button>
        </UiTooltip>

        <!-- Git Graph Visual Button -->
        <UiTooltip v-if="gitBranch" text="Buka Visual Git Commit Graph" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            @click="showGitGraphModal = true"
          >
            <span class="text-[10px] bg-primary/10 text-primary border border-primary/20 px-1 py-0.2 rounded font-mono font-medium">Graph</span>
          </button>
        </UiTooltip>

        <!-- Branch Compare Button -->
        <UiTooltip v-if="gitBranch" text="Buka Branch Compare & Diff" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            @click="showBranchCompareModal = true"
          >
            <span class="text-[10px] bg-indigo-500/10 text-indigo-300 border border-indigo-500/20 px-1 py-0.2 rounded font-mono font-medium">Compare</span>
          </button>
        </UiTooltip>

        <!-- CI/CD Pipelines Button (GitHub & GitLab) -->
        <UiTooltip v-if="gitBranch" :text="`Buka CI/CD Pipelines (GitHub & GitLab)${actionsRunningCount > 0 ? ` (${actionsRunningCount} sedang berjalan)` : ''}`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1.5 px-2 py-0.5 rounded transition-colors cursor-pointer"
            :class="actionsRunningCount > 0 ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40' : 'hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground'"
            @click="showGitActionsModal = true"
          >
            <span v-if="actionsRunningCount > 0" class="relative flex h-2 w-2 shrink-0">
              <span class="absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-50"></span>
              <span class="relative inline-flex rounded-full h-2 w-2 bg-sky-500"></span>
            </span>
            <span class="text-[10px] bg-purple-500/10 text-purple-300 border border-purple-500/20 px-1 py-0.2 rounded font-mono font-medium">CI/CD</span>
            <span v-if="actionsRunningCount > 0" class="text-[10px] font-semibold text-sky-400">{{ actionsRunningCount }} live</span>
          </button>
        </UiTooltip>

        <UiTooltip v-if="activeWorkstation.folderPath" :text="activeWorkstation.folderPath" side="top" class="flex-shrink-0 min-w-0">
          <div class="flex items-center gap-1.5 text-muted-foreground truncate">
            <FolderOpen class="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
            <span class="truncate">{{ activeWorkstation.name }}</span>
          </div>
        </UiTooltip>

        <!-- If active file exists in editor -->
        <UiTooltip v-if="activeFile && isEditorVisible" :text="activeFile.path" side="top" class="flex-shrink-0 truncate hidden sm:inline-flex">
          <span class="truncate text-muted-foreground/70">
            • {{ activeFile.name }}
          </span>
        </UiTooltip>
      </div>

      <!-- Right: Sessions & Layout info -->
      <div class="flex items-center gap-3.5 flex-shrink-0">
        <!-- Listening Ports Indicator -->
        <UiTooltip v-if="activePortsList.length > 0" :text="`Ada ${activePortsList.length} port listening aktif (${activePortsList.slice(0, 3).map(p => p.port).join(', ')}...). Klik untuk kelola proses.`" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 hover:bg-emerald-500/25 transition-colors cursor-pointer"
            @click="isPortManagerModalOpen = true"
          >
            <span class="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            <span class="text-[10px] font-mono font-semibold">{{ activePortsList.length }} Ports</span>
          </button>
        </UiTooltip>

        <!-- Update Available / Downloading Badge -->
        <UiTooltip
          v-if="hasUpdate || isDownloadingUpdate"
          :text="isDownloadingUpdate ? `Mengunduh pembaruan v${newVersion} (${downloadProgress}%). Klik untuk lihat progres.` : `Versi baru v${newVersion} tersedia. Klik untuk memperbarui.`"
          side="top"
          class="flex-shrink-0"
        >
          <button
            type="button"
            class="flex items-center gap-1.5 px-2 py-0.5 rounded bg-blue-500/20 text-blue-400 border border-blue-500/30 hover:bg-blue-500/30 transition-colors cursor-pointer"
            @click="isUpdateModalOpen = true"
          >
            <Sparkles class="w-3 h-3 text-blue-400" :class="{ 'animate-pulse': isDownloadingUpdate }" />
            <span class="text-[10px] font-semibold">
              {{ isDownloadingUpdate ? `Update ${downloadProgress}%` : `Update v${newVersion}` }}
            </span>
          </button>
        </UiTooltip>

        <!-- Split Orientation Toggle Button -->
        <UiTooltip v-if="isEditorVisible" :text="splitOrientation === 'horizontal' ? 'Posisi: Kiri/Kanan (Klik untuk ubah ke Atas/Bawah)' : 'Posisi: Atas/Bawah (Klik untuk ubah ke Kiri/Kanan)'" side="top" class="flex-shrink-0">
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            @click="splitOrientation = splitOrientation === 'horizontal' ? 'vertical' : 'horizontal'; saveLayoutPrefs()"
          >
            <Rows2 v-if="splitOrientation === 'vertical'" class="w-3.5 h-3.5 text-primary" />
            <Columns2 v-else class="w-3.5 h-3.5 text-primary" />
            <span class="text-[10px] hidden sm:inline">{{ splitOrientation === 'horizontal' ? 'Horizontal' : 'Vertikal' }}</span>
          </button>
        </UiTooltip>

        <!-- Swap Terminal / Editor Position Button -->
        <UiTooltip
          v-if="isEditorVisible && isTerminalVisible"
          :text="splitOrientation === 'horizontal'
            ? (editorPosition === 'right' ? 'Terminal di kiri, Editor di kanan (Klik untuk tukar)' : 'Editor di kiri, Terminal di kanan (Klik untuk tukar)')
            : (editorPosition === 'right' ? 'Terminal di atas, Editor di bawah (Klik untuk tukar)' : 'Editor di bawah, Terminal di atas (Klik untuk tukar)')"
          side="top"
          class="flex-shrink-0"
        >
          <button
            type="button"
            aria-label="Tukar posisi terminal dan editor"
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[#1c1d2b] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            @click="swapEditorTerminal"
          >
            <ArrowLeftRight class="w-3.5 h-3.5 text-primary" />
            <span class="text-[10px] hidden sm:inline">Swap</span>
          </button>
        </UiTooltip>

        <!-- Terminal Count -->
        <span class="text-muted-foreground/60 hidden md:inline">
          {{ terminals.length }} Terminal
        </span>

        <!-- App Version Badge -->
        <UiTooltip text="Klik untuk memeriksa pembaruan aplikasi" side="top" class="flex-shrink-0">
          <button
            type="button"
            class="text-muted-foreground/80 hover:text-foreground cursor-pointer transition-colors"
            @click="isUpdateModalOpen = true"
          >
            v{{ currentAppVersion }}
          </button>
        </UiTooltip>

        <!-- Layout Indicator -->
        <span class="text-primary/90 uppercase font-semibold text-[10px]">
          {{ currentLayout }}
        </span>

        <template v-if="isEditorVisible && activeFile">
          <UiTooltip
            v-if="activeLineBlame"
            :text="`${activeLineBlame.commit}: ${activeLineBlame.summary} (${activeLineBlame.author}, ${activeLineBlame.date})`"
            side="top"
            class="contents"
          >
            <span class="hover:text-foreground text-muted-foreground/60 transition-colors hidden lg:inline-flex items-center gap-1 truncate max-w-[220px] cursor-default font-sans text-[10px]">
              <GitCommit class="w-3 h-3 text-primary/70 flex-shrink-0" />
              <span class="truncate">{{ activeLineBlame.author }}, {{ activeLineBlame.date }}</span>
            </span>
          </UiTooltip>
          <span class="hover:text-foreground transition-colors hidden sm:inline">
            Ln {{ editorCursorPos.line }}, Col {{ editorCursorPos.column }}
          </span>
          <UiTooltip text="Klik untuk ubah ukuran tab (2 atau 4 spasi)" side="top" class="contents">
            <button
              class="hover:text-foreground transition-colors hidden md:inline cursor-pointer"
              @click="updateSettings({ editorTabSize: (settings.editorTabSize === 4 ? 2 : 4) })"
            >
              Spaces: {{ settings.editorTabSize || 2 }}
            </button>
          </UiTooltip>
        </template>

        <span>UTF-8</span>
      </div>
    </footer>

    <!-- Custom Native Context Menu -->
    <CustomContextMenu
      :visible="contextMenuVisible"
      :x="contextMenuPos.x"
      :y="contextMenuPos.y"
      :has-selection="contextMenuHasSelection"
      :target-pane-id="contextMenuPaneId"
      @close="contextMenuVisible = false"
      @action="handleContextMenuAction"
    />

    <!-- Modals & Command Palette -->
    <AppGlobalDialog />
    <QuickFilePickerModal
      v-if="isQuickPickerOpen"
      v-model:open="isQuickPickerOpen"
    />
    <GlobalSearchModal
      v-if="isGlobalSearchOpen"
      v-model:open="isGlobalSearchOpen"
    />
    <ShortcutsCheatsheetModal
      v-if="isShortcutsOpen"
      v-model:open="isShortcutsOpen"
      @open-keybindings="openSettingsToKeybindings"
    />
    <CommandPalette
      v-if="isCommandPaletteOpen"
      @open-presets="isPresetModalOpen = true"
      @open-settings="isSettingsModalOpen = true"
      @open-git-actions="showGitActionsModal = true"
      @open-updater="handleOpenUpdater"
    />
    <CommandHistoryPalette v-if="isHistoryPaletteOpen" />
    <PresetModal v-if="isPresetModalOpen" v-model:open="isPresetModalOpen" />
    <SettingsModal v-if="isSettingsModalOpen" v-model:open="isSettingsModalOpen" :initial-tab="settingsInitialTab" />
    <UpdateNotificationModal v-if="isUpdateModalOpen" v-model:open="isUpdateModalOpen" />
    <GitBranchModal
      v-if="showGitBranchModal"
      v-model:open="showGitBranchModal"
      :default-tab="gitBranchModalTab"
    />
    <GitGraphModal
      v-if="showGitGraphModal"
      v-model:open="showGitGraphModal"
    />
    <GitStashModal
      v-if="showGitStashModal"
      v-model:open="showGitStashModal"
    />
    <BranchCompareModal
      v-if="showBranchCompareModal"
      v-model:open="showBranchCompareModal"
    />
    <GitActionsModal
      v-if="showGitActionsModal"
      v-model:open="showGitActionsModal"
      @open-settings="handleOpenSettingsTab"
    />
    <PortManagerModal v-if="isPortManagerModalOpen" v-model:open="isPortManagerModalOpen" />
    <AiPanelModal v-if="isAiPanelOpen" v-model:open="isAiPanelOpen" />
    <OnboardingModal v-if="isOnboardingOpen" v-model:open="isOnboardingOpen" />
  </div>
</template>
