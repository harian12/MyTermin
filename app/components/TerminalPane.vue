<script lang="ts">
import type { PtyStats } from '~/types/terminal'

interface SharedStatsConsumer {
  paneId: string
  isActive: () => boolean
  isReady: () => boolean
  onStats: (stats: PtyStats | undefined, startedAt: number) => void
}

const statsConsumers = new Map<string, SharedStatsConsumer>()
let sharedStatsTimer: ReturnType<typeof setInterval> | null = null
let sharedStatsInFlight = false
let sharedStatsTick = 0
let sharedStatsFetcher: (() => Promise<Record<string, PtyStats>>) | null = null

const runSharedStatsPoll = async () => {
  if (sharedStatsInFlight || !sharedStatsFetcher || statsConsumers.size === 0) return
  if (typeof document !== 'undefined' && document.hidden) return

  sharedStatsTick++
  const pollBackground = sharedStatsTick % 3 === 0 // ~9s for background tabs, ~3s for active tabs
  const readyConsumers: SharedStatsConsumer[] = []
  let hasActiveReady = false

  for (const c of statsConsumers.values()) {
    if (!c.isReady()) continue
    if (c.isActive()) {
      hasActiveReady = true
      readyConsumers.push(c)
    } else if (pollBackground) {
      readyConsumers.push(c)
    }
  }

  if (readyConsumers.length === 0 || (!hasActiveReady && !pollBackground)) return

  sharedStatsInFlight = true
  const startedAt = Date.now()
  try {
    const all = await sharedStatsFetcher()
    for (const c of readyConsumers) {
      c.onStats(all?.[c.paneId], startedAt)
    }
  } catch {
    // Silent
  } finally {
    sharedStatsInFlight = false
  }
}

const registerStatsConsumer = (
  consumer: SharedStatsConsumer,
  fetcher: () => Promise<Record<string, PtyStats>>
) => {
  sharedStatsFetcher = fetcher
  statsConsumers.set(consumer.paneId, consumer)
  if (!sharedStatsTimer) {
    sharedStatsTimer = setInterval(runSharedStatsPoll, 3000)
  }
}

const exitedPaneIds = new Set<string>()
let gitRefreshTimer: ReturnType<typeof setTimeout> | null = null
let lastGitRefreshAt = 0
const GIT_REFRESH_DEBOUNCE_MS = 1000
const GIT_REFRESH_COOLDOWN_MS = 2500

const ANSI_STRIP_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\].*?(?:\x07|\x1B\\))/g
const PS_PROMPT_RE = /(?:^|[\r\n])\s*PS\s+([A-Za-z]:[\\/][^>\r\n]+)>/g
const CMD_PROMPT_RE = /(?:^|[\r\n])\s*([A-Za-z]:[\\/][^>\r\n]+)>/g
const FILE_LINK_RE = /(?:(?:[a-zA-Z]:[\\/]|(?:\.{1,2}[\\/])|[a-zA-Z0-9_.-]+[\\/])[a-zA-Z0-9_.\-\\/]+\.[a-zA-Z0-9]+)(?::(\d+)(?::(\d+))?)?/g

const triggerGitRefresh = (onRefresh: () => void, onReload: () => void) => {
  if (gitRefreshTimer) clearTimeout(gitRefreshTimer)
  const elapsed = Date.now() - lastGitRefreshAt
  const delay = elapsed < GIT_REFRESH_COOLDOWN_MS
    ? Math.max(GIT_REFRESH_DEBOUNCE_MS, GIT_REFRESH_COOLDOWN_MS - elapsed)
    : GIT_REFRESH_DEBOUNCE_MS
  gitRefreshTimer = setTimeout(() => {
    gitRefreshTimer = null
    lastGitRefreshAt = Date.now()
    onRefresh()
    onReload()
  }, delay)
}

const unregisterStatsConsumer = (paneId: string) => {
  statsConsumers.delete(paneId)
  if (statsConsumers.size === 0) {
    if (sharedStatsTimer) {
      clearInterval(sharedStatsTimer)
      sharedStatsTimer = null
    }
    if (gitRefreshTimer) {
      clearTimeout(gitRefreshTimer)
      gitRefreshTimer = null
    }
  }
}
</script>

<script setup lang="ts">
import { shallowRef } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { LigaturesAddon } from '@xterm/addon-ligatures'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import {
  Trash2,
  Play,
  Pencil,
  Check,
  Activity,
  Cpu,
  RotateCcw,
  FolderInput,
  Search,
  ArrowUp,
  ArrowDown,
  Download,
  X,
  CheckCircle2,
  XCircle,
  GitBranch,
  CopyPlus
} from 'lucide-vue-next'
import { TERMINAL_THEMES } from '~/composables/useThemes'
import { winPathToWsl, isCwdInsideProject, stripTitleCommandSuffix } from '~/utils/msysPath'
import { MAX_TEMP_FILE_BYTES } from '~/composables/useTauriPty'
import { sendDesktopNotification, playCompletionChime, getSharedAudioContext } from '~/composables/useSettingsStore'
import { useEditorStore } from '~/composables/useEditorStore'

interface Props {
  paneId: string
  title: string
  isActive: boolean
  shell?: string
  cwd?: string
  /** Folder project milik workstation pemilik pane ini (untuk deteksi selisih cwd). */
  projectFolder?: string
  initialCommand?: string
  lastCommand?: string
  isTabActive?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  isTabActive: true
})

const emit = defineEmits<{
  (e: 'focus', paneId: string): void
  (e: 'close', paneId: string): void
  (e: 'contextmenu', payload: { x: number; y: number; hasSelection: boolean; selectionText?: string; paneId: string }): void
}>()

const terminalContainer = ref<HTMLElement | null>(null)
const {
  isTauri,
  createPty,
  writePty,
  resizePty,
  killPty,
  onPtyData,
  onPtyExit,
  getAllPtyStats,
  getPtyCwd,
  saveTempImage,
  saveTempFile,
  pasteFromClipboard,
  getClipboardFiles,
  copyToClipboard,
  openUrl
} = useTauriPty()
const { settings, isShortcut, updateSettings, hasActiveOutputRules } = useSettingsStore()
const { openFileAtPosition, reloadOpenFilesFromDisk } = useEditorStore()
const {
  terminals,
  renameTerminal,
  duplicateTerminal,
  updateTerminalCwd,
  updateTerminalLastCommand,
  setTerminalAlert,
  clearTerminalAlert,
  setTerminalRunning,
  clearTerminalInitialCommand,
  waitForSessionReady,
  isBroadcastInput,
  backgroundAlerts
} = useWorkspaceStore()
const { togglePalette, openPalette } = useCommandPalette()
const { hasAnyModal } = useModalStack()
const { recordCommand } = useCommandHistory()
const { reportIdle, trackOutput, evaluateRules, parsePayload, clearStatus, formatDuration, statuses } = useShellIntegration()
const { envMap, configPath } = useProjectConfig()
const { error: logError } = useDiagnostics()
const { refreshGitStatus } = useProjectExplorer()

const scheduleGitRefresh = () => {
  triggerGitRefresh(refreshGitStatus, reloadOpenFilesFromDisk)
}

// Env project hanya dipakai terminal yang folder-nya cocok dengan pemilik
// .mytermin/project.json — kalau tidak, env bisa "bocor" ke project lain.
const paneEnv = computed<Record<string, string> | undefined>(() => {
  if (settings.value.useProjectConfig === false) return undefined
  if (!props.projectFolder || !configPath.value) return undefined
  if (!isPathInsideProject(configPath.value, props.projectFolder)) return undefined
  return Object.keys(envMap.value).length > 0 ? envMap.value : undefined
})

let isUnmounted = false
let term: Terminal | null = null
let fitAddon: FitAddon | null = null
let searchAddon: SearchAddon | null = null
let webglAddon: WebglAddon | null = null
let ligaturesAddon: LigaturesAddon | null = null

function ensureNoLocalFontPrompt() {
  if (typeof window === 'undefined') return
  const w = window as any
  if (w.__myterminLocalFontPromptDisabled) return
  w.__myterminLocalFontPromptDisabled = true
  // Hindari popup izin WebView2 "Use the fonts on your computer" dari @xterm/addon-ligatures.
  // Addon tetap aktif menggunakan fontFeatureSettings ("calt" on) dan daftar fallbackLigatures.
  if ('queryLocalFonts' in w) {
    try {
      Object.defineProperty(w, 'queryLocalFonts', {
        value: async () => [],
        configurable: true,
        writable: true,
      })
    } catch {
      w.queryLocalFonts = async () => []
    }
  }
}

function attachLigatures(t: Terminal) {
  ensureNoLocalFontPrompt()
  try {
    ligaturesAddon = new LigaturesAddon()
    t.loadAddon(ligaturesAddon)
  } catch (e) {
    console.warn('Ligatures addon skipped:', e)
    ligaturesAddon = null
  }
}
let unlistenData: (() => void) | null = null
let unlistenExit: (() => void) | null = null
let resizeObserver: ResizeObserver | null = null
let ptyStreamBuffer = ''
let wasProcessBusy = false
let commandStartTime = 0
let lastPromptCwdAt = 0
let cwdDebounceTimer: ReturnType<typeof setTimeout> | null = null
let bellTimer: ReturnType<typeof setTimeout> | null = null
let initialCmdTimer: ReturnType<typeof setTimeout> | null = null
let selectionCopyTimer: ReturnType<typeof setTimeout> | null = null
let searchInputTimer: ReturnType<typeof setTimeout> | null = null
let isRestarting = false
let restartSeq = 0

const TERMINAL_QUERY_RESPONSE_RE = /^(?:\x1B\[I|\x1B\[O|\x1B\[\?[0-9;]*\$?[a-zA-Z]|\x1B\[\d+;\d+R)$/

const cleanupPtyListeners = () => {
  if (unlistenData) {
    try { unlistenData() } catch {}
    unlistenData = null
  }
  if (unlistenExit) {
    try { unlistenExit() } catch {}
    unlistenExit = null
  }
}

const attachWebgl = () => {
  if (webglAddon || !term || !props.isTabActive || settings.value.enableWebgl === false) return
  try {
    const addon = new WebglAddon()
    addon.onContextLoss(() => {
      try { addon.dispose() } catch {}
      if (webglAddon === addon) webglAddon = null
    })
    term.loadAddon(addon)
    webglAddon = addon
  } catch (e) {
    console.warn('WebGL addon skipped, using DOM renderer:', e)
    webglAddon = null
  }
}

const formatCdCommand = (target: string, shell?: string): string => {
  const s = (shell || '').toLowerCase()
  if (s.includes('cmd')) {
    const escaped = target.replace(/"/g, '""')
    return `cd /d "${escaped}"\r`
  }
  if (/wsl(\.exe)?/i.test(s)) {
    const wslPath = winPathToWsl(target)
    const path = wslPath || target
    const escaped = path.replace(/'/g, `'\\''`)
    return `cd '${escaped}'\r`
  }
  if (s.includes('bash') || s.includes('zsh') || /(?:^|[\\/])sh(?:\.exe)?$/.test(s)) {
    let posix = target.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\//.test(posix)) {
      posix = `/${posix[0]!.toLowerCase()}${posix.slice(2)}`
    }
    const escaped = posix.replace(/'/g, `'\\''`)
    return `cd '${escaped}'\r`
  }
  const escaped = target.replace(/'/g, "''")
  return `Set-Location -LiteralPath '${escaped}'\r`
}

const isPtyReady = ref(false)
const isPtyExited = ref(false)
const showQuickCommands = ref(false)
const isEditingTitle = ref(false)
const newPaneTitle = ref(props.title)
const paneStats = shallowRef<PtyStats | null>(null)
let lastStatsSig = ''
const isFileDraggingOver = ref(false)
const isBellRinging = ref(false)

const agentPaneState = computed<'waiting' | 'exited' | 'completed' | 'running' | 'idle'>(() => {
  if (isBellRinging.value) return 'waiting'
  if (isPtyExited.value) return 'exited'
  const alert = backgroundAlerts.value[props.paneId]
  if (alert === 'completed') return 'completed'
  if (alert === 'running') return 'running'
  return 'idle'
})

const shellStatus = computed(() => statuses.value[props.paneId] || null)

const shellStatusTitle = computed(() => {
  const s = shellStatus.value
  if (!s) return ''
  const code = s.exitCode === 0 ? 'berhasil' : `gagal (exit ${s.exitCode})`
  return `Command terakhir ${code} dalam ${formatDuration(s.durationMs)}`
})

// Sysinfo cwd tidak dipercaya saat ada child process (loop Rust menimpa cwd
// shell dengan cwd child -> false positive badge). Selama child berjalan,
// props.cwd dari parse prompt dianggap authoritative.
const effectiveCwd = computed(() => {
  if ((paneStats.value?.child_count ?? 0) > 0) return props.cwd || ''
  return paneStats.value?.cwd || props.cwd || ''
})

const isCwdMismatch = computed(() => {
  if (!normalizePath(props.projectFolder)) return false
  if (!normalizePath(effectiveCwd.value)) return false
  return !isCwdInsideProject(effectiveCwd.value, props.projectFolder)
})

const getSafeSpawnCwd = (candidate?: string) => {
  if (!props.projectFolder) return candidate || ''
  return isCwdInsideProject(candidate, props.projectFolder) ? candidate : props.projectFolder
}

// Verifikasi cwd aktual setelah createPty: guard string containment bisa lolos
// padahal Rust menolak path (tidak ada) dan fallback ke cwd proses = home.
const verifySpawnCwd = async () => {
  if (!isTauri.value || !props.projectFolder || isUnmounted) return
  try {
    const actual = await getPtyCwd(props.paneId)
    if (isUnmounted) return
    if (actual && !isCwdInsideProject(actual, props.projectFolder)) {
      await writePty(props.paneId, formatCdCommand(props.projectFolder, props.shell || settings.value.defaultShell))
    }
  } catch (e) {
    console.warn('Verifikasi cwd pasca-spawn gagal:', e)
  }
}

const canGoToProject = computed(() =>
  isPtyReady.value && !isPtyExited.value && (paneStats.value?.child_count ?? 0) === 0
)

const goToProjectFolder = async () => {
  const target = props.projectFolder
  if (!target || !isTauri.value || !canGoToProject.value) return
  try {
    await writePty(props.paneId, formatCdCommand(target, props.shell || settings.value.defaultShell))
  } catch (e) {
    console.error('cd project gagal:', e)
    return
  }
  term?.focus()
}

// Search bar state
const isSearchOpen = ref(false)
const searchQuery = ref('')
const searchMatchCase = ref(false)
const searchWholeWord = ref(false)
const searchRegex = ref(false)
const searchFound = ref<boolean | null>(null)

const currentTheme = computed(() => {
  // Theme "custom" memakai palet buatan sendiri di Pengaturan > Tampilan.
  if (settings.value.theme === 'custom' && settings.value.customTheme) {
    return settings.value.customTheme.theme
  }
  return TERMINAL_THEMES[settings.value.theme]?.theme || TERMINAL_THEMES['tokyoNight']?.theme || {}
})

let lastCols = 0
let lastRows = 0
let fitRafId: number | null = null

interface ScrollSnapshot {
  viewportY: number
  isAtBottom: boolean
  bufferType: 'normal' | 'alternate'
}

let lastScrollState: ScrollSnapshot | null = null
let hiddenScrollState: ScrollSnapshot | null = null
let userScrolledAfterReveal = false
let isRevealGuardActive = false
let revealRafId: number | null = null
let restoreScrollRafId: number | null = null
let restoreScrollTimer: ReturnType<typeof setTimeout> | null = null

let viewportEl: HTMLElement | null = null

const getViewportElement = (): HTMLElement | null => {
  return viewportEl
}

const isViewportVisible = (): boolean => {
  const vp = getViewportElement()
  return Boolean(vp && vp.offsetParent !== null)
}

const captureScrollState = (): ScrollSnapshot | null => {
  if (!term) return null
  const buf = term.buffer.active
  return {
    viewportY: buf.viewportY,
    isAtBottom: buf.viewportY >= buf.baseY,
    bufferType: buf.type
  }
}

const updateLastScrollState = () => {
  if (isUnmounted || !props.isTabActive || isRevealGuardActive || !term) return
  lastScrollState = captureScrollState()
}

const syncViewportScroll = () => {
  if (!term) return
  try {
    const core = (term as any)._core
    core?.viewport?.syncScrollArea?.(true)
  } catch {
    // Ignore internal xterm sync errors
  }
}

const applyScrollSnapshot = (snapshot: ScrollSnapshot | null) => {
  if (!term) return
  if (snapshot && snapshot.bufferType === 'normal' && term.buffer.active.type === 'normal') {
    if (snapshot.isAtBottom) {
      term.scrollToBottom()
    } else {
      const targetLine = Math.min(Math.max(0, snapshot.viewportY), term.buffer.active.baseY)
      term.scrollToLine(targetLine)
    }
  }
  syncViewportScroll()
}

const cancelRevealTimers = () => {
  if (revealRafId !== null) {
    cancelAnimationFrame(revealRafId)
    revealRafId = null
  }
  if (restoreScrollRafId !== null) {
    cancelAnimationFrame(restoreScrollRafId)
    restoreScrollRafId = null
  }
  if (restoreScrollTimer) {
    clearTimeout(restoreScrollTimer)
    restoreScrollTimer = null
  }
  isRevealGuardActive = false
}

const onUserScrollIntent = () => {
  userScrolledAfterReveal = true
  hiddenScrollState = null
  cancelRevealTimers()
  if (props.isTabActive && term && !isUnmounted) {
    lastScrollState = captureScrollState()
  }
}

const performFit = (restoreSnapshot?: ScrollSnapshot | null) => {
  if (!props.isTabActive || !fitAddon || !term || !terminalContainer.value) return
  const el = terminalContainer.value
  if (el.clientWidth > 40 && el.clientHeight > 40) {
    try {
      const snapshot = restoreSnapshot ?? (isRevealGuardActive ? hiddenScrollState : null) ?? captureScrollState()
      fitAddon.fit()
      const cols = term.cols
      const rows = term.rows
      if (cols && rows && cols > 10 && rows > 2) {
        if (cols !== lastCols || rows !== lastRows) {
          lastCols = cols
          lastRows = rows
          if (!isPtyExited.value) {
            resizePty(props.paneId, cols, rows)
          }
        }
      }
      applyScrollSnapshot(snapshot)
      if (!isRevealGuardActive) {
        lastScrollState = captureScrollState()
      }
    } catch (e) {
      console.warn('safeFit skipped:', e)
    }
  }
}

const safeFit = (immediate = false) => {
  if (immediate) {
    if (fitRafId !== null) {
      cancelAnimationFrame(fitRafId)
      fitRafId = null
    }
    performFit()
    return
  }
  if (fitRafId !== null) return
  fitRafId = requestAnimationFrame(() => {
    fitRafId = null
    performFit()
  })
}

const startRename = () => {
  isEditingTitle.value = true
  newPaneTitle.value = props.title
  nextTick(() => {
    const input = document.getElementById(`pane-title-input-${props.paneId}`)
    input?.focus()
  })
}

const cancelRename = () => {
  isEditingTitle.value = false
}

const finishRename = () => {
  if (!isEditingTitle.value) return
  const nextTitle = newPaneTitle.value.trim()
  isEditingTitle.value = false
  if (nextTitle) {
    renameTerminal(props.paneId, nextTitle)
  }
}

const dynamicQuickActions = computed(() => {
  return settings.value.quickCommands && settings.value.quickCommands.length > 0
    ? settings.value.quickCommands
    : DEFAULT_QUICK_COMMANDS
})

const executeCommand = (cmd: string) => {
  const formattedCmd = cmd.endsWith('\r') || cmd.endsWith('\n') ? cmd : cmd + '\r'
  if (commandStartTime === 0) commandStartTime = Date.now()
  if (isTauri.value) {
    writePty(props.paneId, formattedCmd)
    updateTerminalLastCommand(props.paneId, cmd)
    recordCommand(cmd.trim(), props.cwd || props.projectFolder, props.shell)
  } else if (term) {
    term.writeln(`\r\n$ ${cmd.trim()}`)
  }
  showQuickCommands.value = false
}

// Search and Export Logic
const openSearch = () => {
  isSearchOpen.value = true
  nextTick(() => {
    const el = document.getElementById(`search-input-${props.paneId}`) as HTMLInputElement | null
    el?.focus()
    el?.select()
  })
}

const closeSearch = () => {
  if (searchInputTimer) {
    clearTimeout(searchInputTimer)
    searchInputTimer = null
  }
  isSearchOpen.value = false
  searchQuery.value = ''
  searchFound.value = null
  searchAddon?.clearDecorations()
  term?.focus()
}

const searchNext = () => {
  if (!searchAddon || !searchQuery.value) return
  try {
    searchFound.value = searchAddon.findNext(searchQuery.value, {
      caseSensitive: searchMatchCase.value,
      regex: searchRegex.value,
      wholeWord: searchWholeWord.value,
      incremental: false
    })
  } catch {
    searchFound.value = false
  }
}

const searchPrev = () => {
  if (!searchAddon || !searchQuery.value) return
  try {
    searchFound.value = searchAddon.findPrevious(searchQuery.value, {
      caseSensitive: searchMatchCase.value,
      regex: searchRegex.value,
      wholeWord: searchWholeWord.value
    })
  } catch {
    searchFound.value = false
  }
}

const runSearchNow = () => {
  if (searchInputTimer) {
    clearTimeout(searchInputTimer)
    searchInputTimer = null
  }
  if (!searchAddon) return
  if (!searchQuery.value) {
    searchFound.value = null
    searchAddon.clearDecorations()
    return
  }
  try {
    searchFound.value = searchAddon.findNext(searchQuery.value, {
      caseSensitive: searchMatchCase.value,
      regex: searchRegex.value,
      wholeWord: searchWholeWord.value,
      incremental: true
    })
  } catch {
    searchFound.value = false
  }
}

const onSearchInput = () => {
  if (!searchAddon) return
  if (!searchQuery.value) {
    if (searchInputTimer) {
      clearTimeout(searchInputTimer)
      searchInputTimer = null
    }
    searchFound.value = null
    searchAddon.clearDecorations()
    return
  }
  if (searchInputTimer) clearTimeout(searchInputTimer)
  searchInputTimer = setTimeout(() => {
    searchInputTimer = null
    runSearchNow()
  }, 150)
}

const exportBufferToFile = () => {
  if (!term) return
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i)
    if (line) {
      lines.push(line.translateToString(true))
    }
  }
  while (lines.length > 0 && lines[lines.length - 1]?.trim() === '') {
    lines.pop()
  }
  const content = lines.join('\r\n')
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${props.title.replace(/[^a-zA-Z0-9_-]/g, '_')}_log_${Date.now()}.txt`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const applyMsysCwd = (msysPath: string | null) => {
  const winPath = msysToWinPath(msysPath)
  if (!winPath) return
  updateTerminalCwd(props.paneId, winPath)
  lastPromptCwdAt = Date.now()
  if (paneStats.value && paneStats.value.cwd !== '') {
    lastStatsSig = ''
    paneStats.value = { ...paneStats.value, cwd: '' }
  }
}

const handleCommandCompletion = (exactDurationMs?: number) => {
  if (commandStartTime === 0 && !exactDurationMs) return

  const duration = exactDurationMs ?? (Date.now() - commandStartTime)
  if (duration >= 5000) {
    const isBackground = !props.isTabActive || (typeof document !== 'undefined' && (document.hidden || !document.hasFocus()))
    if (isBackground && settings.value.enableNotifications !== false) {
      sendDesktopNotification(`Terminal: ${props.title}`, `Perintah selesai dalam ${(duration / 1000).toFixed(1)}s`)
      playCompletionChime()
    }
  }
  commandStartTime = 0
}

// Satu pintu masuk untuk semua data dari PTY: tulis ke xterm, kumpulkan output
// untuk notification rule, lalu tangkap metadata shell integration & cwd.
const handleIncomingData = (data: string) => {
  term?.write(data)
  if (hasActiveOutputRules.value) {
    trackOutput(props.paneId, data)
  }

  const payload = parsePayload(data, props.paneId)
  if (payload) {
    reportIdle(props.paneId, payload)
    if (payload.ms !== undefined) {
      handleCommandCompletion(payload.ms)
    }
    if (payload.cwd) {
      updateTerminalCwd(props.paneId, payload.cwd)
      lastPromptCwdAt = Date.now()
    }
    scheduleGitRefresh()
    const status = statuses.value[props.paneId]
    if (status) {
      const reason = evaluateRules(
        props.paneId,
        props.title,
        status,
        settings.value.notificationRules || [],
        settings.value.enableNotifications !== false
      )
      if (reason) {
        sendDesktopNotification('MyTermin', reason)
      }
    }
  }

  parseStreamForCwd(data)
}

const findLastMatchGroup = (re: RegExp, text: string): string | null => {
  re.lastIndex = 0
  let last: string | null = null
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    if (match[1]) last = match[1]
  }
  return last
}

const performPromptCwdParse = () => {
  if (!ptyStreamBuffer) return
  const clean = ptyStreamBuffer.replace(ANSI_STRIP_RE, '')

  const lastPsMatch = findLastMatchGroup(PS_PROMPT_RE, clean)
  if (lastPsMatch) {
    const matched = lastPsMatch.trim()
    if (matched.length >= 2) {
      updateTerminalCwd(props.paneId, matched)
      lastPromptCwdAt = Date.now()
      ptyStreamBuffer = ''
      return
    }
  }

  const lastCmdMatch = findLastMatchGroup(CMD_PROMPT_RE, clean)
  if (lastCmdMatch) {
    const matched = lastCmdMatch.trim()
    if (matched.length >= 2) {
      updateTerminalCwd(props.paneId, matched)
      lastPromptCwdAt = Date.now()
      ptyStreamBuffer = ''
    }
    return
  }

  const msysPrompt = matchMsysPrompt(clean)
  if (msysPrompt) {
    applyMsysCwd(msysPrompt)
    ptyStreamBuffer = ''
    return
  }

  ptyStreamBuffer = clean.length > 1024 ? clean.slice(-1024) : clean
}

const parseStreamForCwd = (rawChunk: string) => {
  // OSC 9;9 (Windows Terminal / ConEmu)
  if (rawChunk.includes('\x1B]9;9;')) {
    const osc9Match = rawChunk.match(/\x1B\]9;9;"?([^"\x07\x1B]+)"?(?:\x07|\x1B\\)/)
    if (osc9Match && osc9Match[1]) {
      const p = osc9Match[1].trim()
      if (p.length >= 2) {
        updateTerminalCwd(props.paneId, p)
        lastPromptCwdAt = Date.now()
        ptyStreamBuffer = ''
        return
      }
    }
  }

  // OSC 7 (file://hostname/path)
  if (rawChunk.includes('\x1B]7;')) {
    const osc7Match = rawChunk.match(/\x1B\]7;file:\/\/[^/]*(\/[^\x07\x1B]+)(?:\x07|\x1B\\)/)
    if (osc7Match && osc7Match[1]) {
      let decoded = ''
      try {
        decoded = decodeURIComponent(osc7Match[1])
      } catch {
        decoded = osc7Match[1]
      }
      let p = decoded.trim()
      if (/^\/[a-zA-Z]:/.test(p)) {
        p = p.slice(1).replace(/\//g, '\\').trim()
      }
      if (p.length >= 2) {
        updateTerminalCwd(props.paneId, p)
        lastPromptCwdAt = Date.now()
        ptyStreamBuffer = ''
        return
      }
    }
  }

  // Lewati parsing prompt jika chunk tidak mengandung tanda prompt (>, $, atau #)
  if (!rawChunk.includes('>') && !rawChunk.includes('$') && !rawChunk.includes('#')) {
    return
  }

  // Append raw 4,096-char tail; ANSI strip runs lazily inside the debounced parse
  const tail = rawChunk.length > 4096 ? rawChunk.slice(-4096) : rawChunk
  const combined = ptyStreamBuffer + tail
  ptyStreamBuffer = combined.length > 4096 ? combined.slice(-4096) : combined

  if (cwdDebounceTimer) clearTimeout(cwdDebounceTimer)
  cwdDebounceTimer = setTimeout(performPromptCwdParse, 120)
}

const initTerminal = async () => {
  if (!terminalContainer.value || isUnmounted) return
  const restored = await waitForSessionReady()
  if (!restored) {
    console.warn('[MyTermin] sessionReady belum siap dalam 3000ms — spawn bisa jatuh ke cwd proses (home). Lihat smoke degraded pada Verification Contract.')
  }
  if (isUnmounted || !terminalContainer.value || term) return

  term = new Terminal({
    fontSize: settings.value.fontSize,
    fontFamily: settings.value.fontFamily,
    cursorStyle: settings.value.cursorStyle,
    cursorBlink: settings.value.cursorBlink,
    theme: currentTheme.value,
    scrollback: settings.value.scrollback || 5000,
    allowProposedApi: true,
    smoothScrollDuration: 0,
    convertEol: false,
    windowsMode: false
  })

  // Polyfill _store pada xterm _core untuk mencegah bug disposal pada @xterm/addon-webgl
  if ((term as any)._core && !(term as any)._core._store) {
    ;(term as any)._core._store = {
      get _isDisposed() {
        return Boolean((term as any)._core?._isDisposed)
      }
    }
  }

  fitAddon = new FitAddon()
  searchAddon = new SearchAddon()
  const webLinksAddon = new WebLinksAddon((event, uri) => {
    openUrl(uri)
  })
  const unicode11Addon = new Unicode11Addon()

  term.loadAddon(fitAddon)
  term.loadAddon(searchAddon)
  term.loadAddon(webLinksAddon)
  term.loadAddon(unicode11Addon)
  term.unicode.activeVersion = '11'

  term.registerLinkProvider({
    provideLinks: (bufferLineNumber: number, callback: (links: any[]) => void) => {
      const line = term?.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true)
      if (!line || line.length > 2000) return callback([])

      const links: any[] = []
      FILE_LINK_RE.lastIndex = 0
      let match
      while ((match = FILE_LINK_RE.exec(line)) !== null) {
        const text = match[0]
        if (text.startsWith('http://') || text.startsWith('https://')) continue
        // Skip path segments belonging to URLs (scan back to whitespace start instead of fixed 8 chars)
        let tokenStart = match.index
        while (tokenStart > 0 && !/\s/.test(line.charAt(tokenStart - 1))) {
          tokenStart--
        }
        if (line.slice(tokenStart, match.index).includes('://')) continue

        const lineNum = match[1] ? parseInt(match[1], 10) : 1
        const colNum = match[2] ? parseInt(match[2], 10) : 1
        
        let extractedPath = text
        if (match[1]) {
          const suffix = match[2] ? `:${match[1]}:${match[2]}` : `:${match[1]}`
          if (extractedPath.endsWith(suffix)) {
            extractedPath = extractedPath.slice(0, -suffix.length)
          }
        }

        links.push({
          range: {
            start: { x: match.index + 1, y: bufferLineNumber },
            end: { x: match.index + text.length, y: bufferLineNumber }
          },
          text,
          activate: () => {
            const base = props.cwd || props.projectFolder || ''
            let resolved = extractedPath
            if (!/^[a-zA-Z]:[\\/]/.test(resolved) && !resolved.startsWith('/')) {
              const sep = base.includes('\\') ? '\\' : '/'
              resolved = base ? (base.endsWith(sep) ? base + resolved : base + sep + resolved) : resolved
            }
            openFileAtPosition(resolved, lineNum, colNum)
          }
        })
      }
      callback(links)
    }
  })

  // Forward critical shortcuts (Ctrl+C selection copy, Ctrl+Tab, Custom Keybindings, etc.)
  term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
    // Fast-exit on keyup and plain typing keys without modifiers or function keys
    if (event.type === 'keyup') return true
    const hasModifier = event.ctrlKey || event.altKey || event.metaKey
    const isFuncKey = event.key.length >= 2 && event.key.charCodeAt(0) === 70 && /^F\d{1,2}$/.test(event.key)
    if (!hasModifier && !isFuncKey) return true

    // Search Buffer
    if (isShortcut(event, 'searchBuffer')) {
      event.preventDefault()
      event.stopPropagation()
      openSearch()
      return false
    }

    // Ctrl+C / Ctrl+Shift+C: If text is selected in xterm, copy to clipboard. Otherwise let xterm send SIGINT (\x03)
    const isCopyKey = event.ctrlKey && (event.key === 'c' || event.key === 'C' || event.code === 'KeyC')
    if (isCopyKey) {
      const selection = term?.getSelection()
      if (selection && selection.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        copySelection()
        return false
      }
      if (event.shiftKey) {
        return false
      }
    }

    // Ctrl+V or Ctrl+Shift+V: Paste text / image / file path from native OS clipboard directly to PTY session
    if (event.ctrlKey && (event.key === 'v' || event.key === 'V' || event.code === 'KeyV')) {
      event.preventDefault()
      event.stopPropagation()
      pasteClipboard()
      return false
    }

    // Terminal Font Zoom: Ctrl + = / Ctrl + + / Ctrl + - / Ctrl + 0 (also Numpad)
    if (event.ctrlKey && !event.altKey && (event.key === '=' || event.key === '+' || event.code === 'NumpadAdd')) {
      event.preventDefault()
      event.stopPropagation()
      zoomIn()
      return false
    }

    if (event.ctrlKey && !event.altKey && (event.key === '-' || event.code === 'NumpadSubtract')) {
      event.preventDefault()
      event.stopPropagation()
      zoomOut()
      return false
    }

    if (event.ctrlKey && !event.altKey && (event.key === '0' || event.code === 'Numpad0')) {
      event.preventDefault()
      event.stopPropagation()
      zoomReset()
      return false
    }

    // Command Palette
    if (isShortcut(event, 'commandPalette')) {
      event.preventDefault()
      event.stopPropagation()
      openPalette()
      return false
    }

    if (event.ctrlKey && event.key === 'Tab') {
      return false // Allow window to handle cyclic tab switch
    }

    // Custom Keybindings to bubble to window handler
    if (
      isShortcut(event, 'newTab') ||
      isShortcut(event, 'closeTab') ||
      isShortcut(event, 'duplicateTab') ||
      isShortcut(event, 'toggleSidebar') ||
      isShortcut(event, 'commandHistory') ||
      isShortcut(event, 'reopenClosedTerminal') ||
      isShortcut(event, 'toggleBroadcastInput') ||
      isShortcut(event, 'splitHorizontal') ||
      isShortcut(event, 'splitVertical') ||
      isShortcut(event, 'grid2x2') ||
      isShortcut(event, 'singleView')
    ) {
      return false
    }

    if (event.ctrlKey && event.shiftKey) {
      return false // Allow layout, duplicate & tab reorder shortcuts
    }
    return true
  })

  term.onKey(({ domEvent }) => {
    if (isShortcut(domEvent, 'searchBuffer')) {
      domEvent.preventDefault()
      domEvent.stopPropagation()
      openSearch()
    }
    if (isShortcut(domEvent, 'commandPalette')) {
      domEvent.preventDefault()
      domEvent.stopPropagation()
      openPalette()
    }
  })

  term.onSelectionChange(() => {
    if (settings.value.copyOnSelect) {
      if (selectionCopyTimer) clearTimeout(selectionCopyTimer)
      selectionCopyTimer = setTimeout(() => {
        selectionCopyTimer = null
        const selection = term?.getSelection()
        if (selection) {
          copyToClipboard(selection)
        }
      }, 150)
    }
  })

  term.onBell(() => {
    isBellRinging.value = true
    if (bellTimer) clearTimeout(bellTimer)
    bellTimer = setTimeout(() => {
      isBellRinging.value = false
    }, 250)
    if (settings.value.audioBell) {
      playAudioBell()
    }
  })

  term.open(terminalContainer.value)
  viewportEl = (term.element?.querySelector('.xterm-viewport') as HTMLElement | null) ?? null

  term.onScroll(() => {
    updateLastScrollState()
  })
  term.onWriteParsed(() => {
    updateLastScrollState()
  })

  // Muat addon renderer (ligatures & WebGL) setelah term.open agar konteks canvas/DOM sudah siap
  if (props.isTabActive && settings.value.fontLigatures !== false) {
    attachLigatures(term)
  }
  attachWebgl()
  safeFit(true)

  // Setup PTY in Tauri
  const cols = term.cols && term.cols > 10 ? term.cols : 80
  const rows = term.rows && term.rows > 2 ? term.rows : 24

  try {
    exitedPaneIds.delete(props.paneId)
    // Daftarkan listener SEBELUM createPty agar output awal tidak terlewat
    unlistenData = await onPtyData(props.paneId, (data) => {
      handleIncomingData(data)
    })
    if (isUnmounted) {
      cleanupPtyListeners()
      return
    }

    unlistenExit = await onPtyExit(props.paneId, () => {
      isPtyExited.value = true
      exitedPaneIds.add(props.paneId)
      setTerminalRunning(props.paneId, false)
      clearTerminalAlert(props.paneId)
      // Tidak auto-restart secara agresif untuk mencegah memory exhaustion / infinite process spawn loop
    })
    if (isUnmounted) {
      cleanupPtyListeners()
      return
    }

    const spawnCwd = getSafeSpawnCwd(props.cwd)
    await createPty(
      props.paneId,
      props.shell || settings.value.defaultShell,
      spawnCwd,
      cols,
      rows,
      paneEnv.value,
      settings.value.shellIntegration !== false
    )
    // Guard: bila pane sudah unmount selama await (tab ditutup cepat), matikan PTY yatim
    if (isUnmounted || !terminalContainer.value || !term) {
      cleanupPtyListeners()
      killPty(props.paneId).catch(() => {})
      return
    }
    isPtyReady.value = true

    // Listen to terminal title changes (Windows PowerShell often emits directory in title)
    term.onTitleChange((newTitle) => {
      // Preserve folder names such as "My Project - 2026" while stripping shell/command suffixes
      const cleanedTitle = stripTitleCommandSuffix(newTitle)
      const match = cleanedTitle.match(/([A-Za-z]:\\[^\r\n]*)/)
      if (match && match[1]) {
        updateTerminalCwd(props.paneId, match[1].trim())
        lastPromptCwdAt = Date.now()
        return
      }

      applyMsysCwd(parseMsysTitle(cleanedTitle))
    })

    let inputLineBuffer = ''

    // Listen to user input keystrokes & track executed commands
    term.onData((data) => {
      if (!isPtyExited.value) {
        writePty(props.paneId, data)
      }
      if (isBroadcastInput.value && props.isActive && !TERMINAL_QUERY_RESPONSE_RE.test(data)) {
        for (const other of terminals.value) {
          if (other.id !== props.paneId && !exitedPaneIds.has(other.id)) {
            writePty(other.id, data)
          }
        }
      }
      if (data === '\r' || data === '\n') {
        if (commandStartTime === 0) commandStartTime = Date.now()
        const cmd = inputLineBuffer.trim()
        if (cmd) {
          updateTerminalLastCommand(props.paneId, cmd)
          recordCommand(cmd, props.cwd || props.projectFolder, props.shell)
        }
        inputLineBuffer = ''
      } else if (data === '\x03' || data === '\x15') {
        inputLineBuffer = ''
      } else if (data === '\u007F' || data === '\b') {
        inputLineBuffer = inputLineBuffer.slice(0, -1)
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        inputLineBuffer += data
      }
    })

    await verifySpawnCwd()
    if (isUnmounted) {
      cleanupPtyListeners()
      killPty(props.paneId).catch(() => {})
      return
    }

    // Auto-run hanya initialCommand (preset). Perintah terakhir tidak dijalankan ulang;
    // hanya direktori terakhir yang dipulihkan via props.cwd.
    if (props.initialCommand) {
      const initialCommand = props.initialCommand
      if (initialCmdTimer) clearTimeout(initialCmdTimer)
      initialCmdTimer = setTimeout(() => {
        initialCmdTimer = null
        if (isUnmounted) return
        const formattedCmd = initialCommand.endsWith('\r') || initialCommand.endsWith('\n') ? initialCommand : `${initialCommand}\r`
        if (commandStartTime === 0) commandStartTime = Date.now()
        writePty(props.paneId, formattedCmd)
        clearTerminalInitialCommand(props.paneId)
        const cleanCmd = initialCommand.replace(/[\r\n]+$/, '').trim()
        if (cleanCmd) {
          recordCommand(cleanCmd, props.cwd || props.projectFolder, props.shell)
        }
      }, 700)
    }
  } catch (err) {
    cleanupPtyListeners()
    console.error('Failed to start PTY:', err)
    if (!isTauri.value && term) {
      term.writeln('\x1b[33m[MyTermin Web Mode: Simulasi Terminal Siap]\x1b[0m')
      term.writeln('\x1b[36mKetik atau pilih preset opencode / codex di toolbar atas.\x1b[0m\r\n$ ')
      term.onData((data) => {
        if (data === '\r') {
          term?.writeln('\r\n$ ')
        } else if (data === '\u007F') {
          term?.write('\b \b')
        } else {
          term?.write(data)
        }
      })
    }
  }

  if (isUnmounted || !terminalContainer.value || !term) return

  // Handle Resize
  resizeObserver = new ResizeObserver(() => {
    safeFit()
  })
  resizeObserver.observe(terminalContainer.value)

  if (props.isActive) {
    term.focus()
  }
}

const restartTerminalSession = async (silent = false) => {
  if (!isTauri.value || isUnmounted || isRestarting) return
  isRestarting = true
  const seq = ++restartSeq
  isPtyReady.value = false
  isPtyExited.value = false
  exitedPaneIds.delete(props.paneId)
  paneStats.value = null
  lastStatsSig = ''
  commandStartTime = 0
  wasProcessBusy = false
  ptyStreamBuffer = ''
  lastPromptCwdAt = 0
  if (cwdDebounceTimer) {
    clearTimeout(cwdDebounceTimer)
    cwdDebounceTimer = null
  }
  cleanupPtyListeners()
  clearStatus(props.paneId)
  clearTerminalAlert(props.paneId)
  setTerminalRunning(props.paneId, false)

  try {
    await killPty(props.paneId)
    if (isUnmounted || seq !== restartSeq) return

    if (term && !silent) {
      term.reset()
    }

    const cols = term?.cols && term.cols > 10 ? term.cols : 80
    const rows = term?.rows && term.rows > 2 ? term.rows : 24
    const candidateCwd = terminals.value.find(t => t.id === props.paneId)?.cwd || props.cwd
    const latestCwd = getSafeSpawnCwd(candidateCwd)

    cleanupPtyListeners()
    unlistenData = await onPtyData(props.paneId, (data) => {
      handleIncomingData(data)
    })
    if (isUnmounted || seq !== restartSeq) {
      cleanupPtyListeners()
      return
    }

    unlistenExit = await onPtyExit(props.paneId, () => {
      isPtyExited.value = true
      exitedPaneIds.add(props.paneId)
      setTerminalRunning(props.paneId, false)
      clearTerminalAlert(props.paneId)
    })
    if (isUnmounted || seq !== restartSeq) {
      cleanupPtyListeners()
      return
    }

    await createPty(
      props.paneId,
      props.shell || settings.value.defaultShell,
      latestCwd,
      cols,
      rows,
      paneEnv.value,
      settings.value.shellIntegration !== false
    )
    if (isUnmounted || seq !== restartSeq) {
      cleanupPtyListeners()
      killPty(props.paneId).catch(() => {})
      return
    }
    isPtyReady.value = true
    safeFit(true)
    if (term?.cols && term?.rows && term.cols > 10 && term.rows > 2) {
      resizePty(props.paneId, term.cols, term.rows)
    }

    await verifySpawnCwd()
    if (isUnmounted || seq !== restartSeq) {
      cleanupPtyListeners()
      killPty(props.paneId).catch(() => {})
      return
    }

    term?.focus()
  } catch (err) {
    cleanupPtyListeners()
    console.error('Failed to restart PTY:', err)
  } finally {
    if (seq === restartSeq) {
      isRestarting = false
    }
  }
}

const clearTerminal = () => {
  term?.clear()
}

const resetTerminal = () => {
  term?.reset()
}

const playAudioBell = () => {
  const ctx = getSharedAudioContext()
  if (!ctx) return
  try {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(440, ctx.currentTime)
    gain.gain.setValueAtTime(0.08, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.12)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.12)
  } catch {
    // Ignore audio policy restriction
  }
}

const copySelection = async () => {
  const selection = term?.getSelection()
  if (selection && selection.length > 0) {
    await copyToClipboard(selection)
    term?.clearSelection()
  }
}

const pasteClipboard = async () => {
  try {
    // Backend mengirim bracketed paste agar OpenCode memproses text/file/image sebagai attachment.
    if (isTauri.value) {
      await pasteFromClipboard(props.paneId)
    } else {
      const text = await navigator.clipboard?.readText()
      if (text) {
        writePty(props.paneId, text)
      }
    }
  } catch (e) {
    console.error('Clipboard paste failed:', e)
  }
}

// Drag & Drop file lokal dari File Explorer langsung ke dalam terminal
const handleContainerDragOver = (e: DragEvent) => {
  e.preventDefault()
  if (e.dataTransfer && e.dataTransfer.types.includes('Files')) {
    e.dataTransfer.dropEffect = 'copy'
    isFileDraggingOver.value = true
  }
}

const handleContainerDragLeave = (e: DragEvent) => {
  const currentTarget = e.currentTarget as HTMLElement
  const relatedTarget = e.relatedTarget as HTMLElement
  if (!currentTarget || !currentTarget.contains(relatedTarget)) {
    isFileDraggingOver.value = false
  }
}

const handleContainerDrop = async (e: DragEvent) => {
  e.preventDefault()
  isFileDraggingOver.value = false
  emit('focus', props.paneId)

  if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return

  const paths: string[] = []
  for (let i = 0; i < e.dataTransfer.files.length; i++) {
    const file = e.dataTransfer.files[i] as File & { path?: string }
    // Di Electron / Tauri Webview2, object File membawa properti path absolut asli
    if (file.path) {
      paths.push(`"${file.path}"`)
    } else {
      // Check file size BEFORE reading arrayBuffer to prevent OOM freeze
      if (file.size > MAX_TEMP_FILE_BYTES) {
        logError('drop', `File "${file.name}" melebihi batas 50MB (${file.size} bytes)`)
        continue
      }
      // Fallback simpan data file ke temp directory via raw binary IPC
      try {
        const arrayBuffer = await file.arrayBuffer()
        const savedPath = await saveTempFile(new Uint8Array(arrayBuffer), file.name)
        if (savedPath) {
          paths.push(`"${savedPath}"`)
        }
      } catch (err) {
        console.error('Drop file save failed:', err)
      }
    }
  }

  if (paths.length > 0) {
    // Terminal WSL tidak paham path Windows — konversi ke /mnt/<drive> dulu.
    const isWslShell = /wsl(\.exe)?/i.test(props.shell || '')
    const finalPaths = isWslShell
      ? paths.map(p => {
          const quoted = p.replace(/^"|"$/g, '')
          const converted = winPathToWsl(quoted)
          return converted ? `"${converted}"` : p
        })
      : paths
    writePty(props.paneId, finalPaths.join(' ') + ' ')
    term?.focus()
  }
}

const handleContextMenu = (e: MouseEvent) => {
  e.preventDefault()
  e.stopPropagation()
  emit('focus', props.paneId)
  const selection = term?.getSelection() || ''
  const hasSel = Boolean(selection.length > 0)
  emit('contextmenu', {
    x: e.clientX,
    y: e.clientY,
    hasSelection: hasSel,
    selectionText: selection,
    paneId: props.paneId
  })
}

// Pencarian lintas buffer (dipakai Unified Search): batasi baris & waktu agar
// scrollback besar (50.000 baris) tidak membuat UI macet.
const searchInBuffer = (query: string, caseSensitive = false, limit = 50) => {
  if (!term || !query.trim()) return []
  const buffer = term.buffer.active
  const needle = caseSensitive ? query : query.toLowerCase()
  const results: { line: number; text: string }[] = []
  const MAX_SCAN_LINES = 5000
  const MAX_SCAN_MS = 25
  const startLine = Math.max(0, buffer.length - MAX_SCAN_LINES)
  const deadline = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + MAX_SCAN_MS

  for (let i = buffer.length - 1; i >= startLine && results.length < limit; i--) {
    if ((i & 255) === 0) {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (now > deadline) break
    }
    const line = buffer.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    const haystack = caseSensitive ? text : text.toLowerCase()
    if (haystack.includes(needle)) {
      results.push({ line: i, text })
    }
  }
  results.reverse()
  return results
}

const scrollToBufferLine = (line: number) => {
  if (!term) return
  const buffer = term.buffer.active
  const target = buffer.getLine(line)
  if (!target) return
  term.scrollToLine(line)
  term.select(0, line, target.length)
  term.focus()
}

defineExpose({
  copySelection,
  pasteClipboard,
  clearTerminal,
  resetTerminal,
  openSearch,
  exportBufferToFile,
  searchInBuffer,
  scrollToBufferLine,
  selectAll: () => term?.selectAll(),
  focus: () => term?.focus()
})

const handlePaneClick = () => {
  showQuickCommands.value = false
  if (backgroundAlerts.value[props.paneId] === 'completed') {
    clearTerminalAlert(props.paneId)
  }
  emit('focus', props.paneId)
  term?.focus()
}

const handleQuickCommandsOutsideClick = () => {
  showQuickCommands.value = false
}

const handleQuickCommandsEscape = (e: KeyboardEvent) => {
  if (hasAnyModal()) return
  if (e.key === 'Escape') {
    showQuickCommands.value = false
  }
}

const detachQuickCommandsListeners = () => {
  if (typeof window === 'undefined') return
  window.removeEventListener('click', handleQuickCommandsOutsideClick)
  window.removeEventListener('keydown', handleQuickCommandsEscape)
}

watch(showQuickCommands, (open) => {
  if (typeof window === 'undefined') return
  if (open) {
    window.addEventListener('click', handleQuickCommandsOutsideClick)
    window.addEventListener('keydown', handleQuickCommandsEscape)
  } else {
    detachQuickCommandsListeners()
  }
})

watch(
  () => props.isActive,
  (active) => {
    if (active) {
      clearTerminalAlert(props.paneId)
      nextTick(() => {
        term?.focus()
      })
    }
  }
)

const runRevealRestore = (snapshot: ScrollSnapshot | null) => {
  if (isUnmounted || !props.isTabActive || !term) {
    isRevealGuardActive = false
    return
  }
  // Attach renderers only after v-show has removed display:none and container is laid out
  if (settings.value.fontLigatures !== false && !ligaturesAddon) {
    attachLigatures(term)
  }
  attachWebgl()
  if (fitRafId !== null) {
    cancelAnimationFrame(fitRafId)
    fitRafId = null
  }
  performFit(snapshot)
  if (props.isActive) {
    term.focus()
  }

  // Guard against delayed Chromium scrollTop=0 events emitted right after display:none is lifted
  const reassert = () => {
    if (isUnmounted || !props.isTabActive || !term || userScrolledAfterReveal) {
      isRevealGuardActive = false
      return
    }
    if (snapshot && snapshot.bufferType === 'normal' && term.buffer.active.type === 'normal') {
      const buf = term.buffer.active
      const driftedFromBottom = snapshot.isAtBottom && buf.viewportY < buf.baseY
      const driftedToTop = !snapshot.isAtBottom && snapshot.viewportY > 0 && buf.viewportY !== Math.min(snapshot.viewportY, buf.baseY)
      const vp = getViewportElement()
      const domAtZeroWhileScrolled = vp !== null && vp.scrollTop === 0 && (snapshot.isAtBottom ? buf.baseY > 0 : snapshot.viewportY > 0)
      if (driftedFromBottom || driftedToTop || domAtZeroWhileScrolled) {
        applyScrollSnapshot(snapshot)
      }
    }
  }

  restoreScrollRafId = requestAnimationFrame(() => {
    restoreScrollRafId = null
    reassert()
  })
  restoreScrollTimer = setTimeout(() => {
    restoreScrollTimer = null
    reassert()
    isRevealGuardActive = false
    hiddenScrollState = null
    if (!userScrolledAfterReveal) {
      lastScrollState = captureScrollState()
    }
  }, 80)
}

watch(
  () => props.isTabActive,
  (isActive) => {
    if (isActive) {
      clearTerminalAlert(props.paneId)
      cancelRevealTimers()
      userScrolledAfterReveal = false
      isRevealGuardActive = true
      const snapshot = hiddenScrollState ?? lastScrollState
      nextTick(() => {
        if (isUnmounted || !props.isTabActive || !term) {
          isRevealGuardActive = false
          return
        }
        if (isViewportVisible()) {
          runRevealRestore(snapshot)
        } else {
          revealRafId = requestAnimationFrame(() => {
            revealRafId = null
            runRevealRestore(snapshot)
          })
        }
      })
    } else {
      cancelRevealTimers()
      if (term) {
        // Watch default flush:'pre' runs before display:none wipes scrollTop
        hiddenScrollState = isViewportVisible() ? captureScrollState() : lastScrollState
      }
      // Lepas WebGL & Ligatures saat tab tersembunyi agar hemat memori/GPU di spek rendah
      if (webglAddon) {
        try { webglAddon.dispose() } catch {}
        webglAddon = null
      }
      if (ligaturesAddon) {
        try { ligaturesAddon.dispose() } catch {}
        ligaturesAddon = null
      }
    }
  }
)

watch(
  currentTheme,
  (nextTheme) => {
    if (term) {
      term.options.theme = nextTheme
    }
  }
)

watch(
  () => settings.value.fontSize,
  (newSize) => {
    if (term && term.options.fontSize !== newSize) {
      term.options.fontSize = newSize
      safeFit()
    }
  }
)

watch(
  () => settings.value.fontFamily,
  (newFamily) => {
    if (term && newFamily) {
      term.options.fontFamily = newFamily
      safeFit()
    }
  }
)

watch(
  () => settings.value.fontLigatures,
  (enabled) => {
    if (enabled !== false && props.isTabActive) {
      if (!ligaturesAddon && term) {
        attachLigatures(term)
      }
    } else if (ligaturesAddon) {
      try { ligaturesAddon.dispose() } catch {}
      ligaturesAddon = null
    }
  }
)

watch(
  () => settings.value.scrollback,
  (newScrollback) => {
    if (term && newScrollback) {
      term.options.scrollback = newScrollback
    }
  }
)

watch(
  () => settings.value.enableWebgl,
  (enabled) => {
    if (enabled !== false && props.isTabActive) {
      attachWebgl()
      nextTick(() => safeFit())
    } else if (webglAddon) {
      try {
        webglAddon.dispose()
      } catch {}
      webglAddon = null
    }
  }
)

const handleStatsUpdate = (stats: PtyStats | undefined, startedAt: number) => {
  if (!stats || isUnmounted) return
  // Snapshot yang dimulai sebelum prompt terakhir terdeteksi sudah basi —
  // jangan timpa cwd yang baru saja dibaca dari prompt.
  const promptCwdIsNewer = lastPromptCwdAt > startedAt
  const nextCwd = promptCwdIsNewer ? (paneStats.value?.cwd ?? '') : (stats.cwd ?? '')
  const nextSig = `${stats.process_name}|${nextCwd}|${stats.child_count}|${Math.round(stats.cpu_usage)}`
  if (nextSig !== lastStatsSig) {
    lastStatsSig = nextSig
    paneStats.value = promptCwdIsNewer
      ? { ...stats, cwd: nextCwd }
      : stats
  }
  const isBusy = stats.child_count > 0 || stats.cpu_usage > 5.0

  setTerminalRunning(props.paneId, isBusy)

  if (isBusy) {
    wasProcessBusy = true
    if (!props.isTabActive) {
      setTerminalAlert(props.paneId, 'running')
    }
  } else if (wasProcessBusy) {
    wasProcessBusy = false
    scheduleGitRefresh()
    if (!props.isTabActive) {
      setTerminalAlert(props.paneId, 'completed')
    }
    // Panggil handleCommandCompletion untuk cek durasi & notifikasi (fallback shell integration)
    handleCommandCompletion()
  }

  // Jika Rust sysinfo mendeteksi CWD proses aktif (misal opencode, node, dsb),
  // update direktori tab — hanya saat tidak ada child dan tidak lebih lama dari prompt.
  if (stats.cwd && stats.child_count === 0 && !promptCwdIsNewer) {
    updateTerminalCwd(props.paneId, stats.cwd)
  }
  // Jika mendeteksi subproses aktif (misal opencode, codex, vite, cargo), simpan ke lastCommand
  if (
    stats.child_count > 0 &&
    stats.process_name &&
    !['powershell.exe', 'cmd.exe', 'bash.exe', 'zsh', 'conhost.exe'].includes(stats.process_name.toLowerCase()) && ['bun', 'node', 'deno', 'python', 'python3', 'go', 'cargo', 'npm', 'pnpm', 'yarn', 'bunx', 'npx', 'pip', 'pip3', 'uv', 'java', 'dotnet', 'rustc'].indexOf(stats.process_name.toLowerCase().replace(/\.exe$/i, '')) === -1
  ) {
    const procClean = stats.process_name.replace(/\.exe$/i, '')
    updateTerminalLastCommand(props.paneId, procClean)
  }
}

const handleTerminalAction = (e: any) => {
  const act = e?.detail
  if (act === 'search') openSearch()
  else if (act === 'export') exportBufferToFile()
  else if (act === 'clear') clearTerminal()
  else if (act === 'reset') resetTerminal()
  else if (act === 'select-all') term?.selectAll()
  else if (act === 'focus') term?.focus()
}

// Terminal Font Zoom (Ctrl + Wheel / Ctrl + = / Ctrl + - / Ctrl + 0)
const MIN_FONT_SIZE = 8
const MAX_FONT_SIZE = 32
let pendingZoomSize: number | null = null
let zoomRafId: number | null = null
let zoomSaveTimer: ReturnType<typeof setTimeout> | null = null

const applyFontSize = (size: number) => {
  const clamped = Math.min(Math.max(Math.round(size), MIN_FONT_SIZE), MAX_FONT_SIZE)
  if (clamped === settings.value.fontSize) return
  updateSettings({ fontSize: clamped })
}

const zoomIn = () => applyFontSize((settings.value.fontSize || 14) + 1)
const zoomOut = () => applyFontSize((settings.value.fontSize || 14) - 1)
const zoomReset = () => applyFontSize(14)

const handleWheelZoom = (e: WheelEvent) => {
  if (!e.ctrlKey) return
  e.preventDefault()
  e.stopPropagation()
  const base = pendingZoomSize ?? settings.value.fontSize ?? 14
  const delta = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0
  if (delta === 0) return
  const next = Math.min(Math.max(Math.round(base + delta), MIN_FONT_SIZE), MAX_FONT_SIZE)
  if (next === pendingZoomSize) return
  pendingZoomSize = next

  if (zoomRafId === null) {
    zoomRafId = requestAnimationFrame(() => {
      zoomRafId = null
      if (term && pendingZoomSize !== null && term.options.fontSize !== pendingZoomSize) {
        term.options.fontSize = pendingZoomSize
        safeFit()
      }
    })
  }

  if (zoomSaveTimer) clearTimeout(zoomSaveTimer)
  zoomSaveTimer = setTimeout(() => {
    zoomSaveTimer = null
    const finalSize = pendingZoomSize
    pendingZoomSize = null
    if (finalSize !== null && finalSize !== settings.value.fontSize) {
      updateSettings({ fontSize: finalSize })
    }
  }, 150)
}

onMounted(() => {
  nextTick(() => {
    initTerminal()
  })
  if (isTauri.value) {
    registerStatsConsumer(
      {
        paneId: props.paneId,
        isActive: () => Boolean(props.isTabActive),
        isReady: () => isPtyReady.value && !isPtyExited.value,
        onStats: handleStatsUpdate
      },
      getAllPtyStats
    )
  }
  if (typeof window !== 'undefined') {
    window.addEventListener(`terminal-action-${props.paneId}`, handleTerminalAction)
  }
  nextTick(() => {
    if (isUnmounted) return
    const el = terminalContainer.value
    el?.addEventListener('wheel', handleWheelZoom, { passive: false })
    el?.addEventListener('wheel', onUserScrollIntent, { passive: true })
    el?.addEventListener('pointerdown', onUserScrollIntent, { passive: true })
    el?.addEventListener('touchstart', onUserScrollIntent, { passive: true })
  })
})

onBeforeUnmount(() => {
  isUnmounted = true
  restartSeq++
  isRestarting = false
  cancelRevealTimers()
  if (cwdDebounceTimer) { clearTimeout(cwdDebounceTimer); cwdDebounceTimer = null }
  if (bellTimer) { clearTimeout(bellTimer); bellTimer = null }
  if (initialCmdTimer) { clearTimeout(initialCmdTimer); initialCmdTimer = null }
  if (selectionCopyTimer) { clearTimeout(selectionCopyTimer); selectionCopyTimer = null }
  if (searchInputTimer) { clearTimeout(searchInputTimer); searchInputTimer = null }
  if (fitRafId !== null) {
    cancelAnimationFrame(fitRafId)
    fitRafId = null
  }
  if (zoomRafId !== null) {
    cancelAnimationFrame(zoomRafId)
    zoomRafId = null
  }
  if (zoomSaveTimer) {
    clearTimeout(zoomSaveTimer)
    zoomSaveTimer = null
  }
  pendingZoomSize = null
  detachQuickCommandsListeners()
  if (typeof window !== 'undefined') {
    window.removeEventListener(`terminal-action-${props.paneId}`, handleTerminalAction)
  }
  const el = terminalContainer.value
  el?.removeEventListener('wheel', handleWheelZoom)
  el?.removeEventListener('wheel', onUserScrollIntent)
  el?.removeEventListener('pointerdown', onUserScrollIntent)
  el?.removeEventListener('touchstart', onUserScrollIntent)
  exitedPaneIds.delete(props.paneId)
  unregisterStatsConsumer(props.paneId)
  resizeObserver?.disconnect()
  resizeObserver = null
  cleanupPtyListeners()
  clearStatus(props.paneId)
  clearTerminalAlert(props.paneId)
  setTerminalRunning(props.paneId, false)
  try { ligaturesAddon?.dispose() } catch {}
  ligaturesAddon = null
  try { webglAddon?.dispose() } catch {}
  webglAddon = null
  viewportEl = null
  try { term?.dispose() } catch {}
  term = null
  killPty(props.paneId).catch(() => {})
})
</script>

<template>
  <div
    :class="[
      'flex flex-col h-full w-full bg-[#12131a] rounded-lg border overflow-hidden transition-all duration-200 relative group',
      agentPaneState === 'waiting'
        ? 'ring-2 ring-amber-400 border-amber-400 shadow-lg shadow-amber-500/30'
        : agentPaneState === 'completed'
        ? 'border-emerald-500/70 ring-1 ring-emerald-500/40'
        : agentPaneState === 'running'
        ? 'border-sky-500/60 ring-1 ring-sky-500/30'
        : isActive
        ? 'border-primary ring-1 ring-primary/40'
        : 'border-border/60 hover:border-border'
    ]"
    @click="handlePaneClick"
    @contextmenu="handleContextMenu"
  >
    <!-- Pane Sub-Header -->
    <div class="flex items-center justify-between px-3 py-1.5 bg-[#171822] border-b border-border/40 select-none text-xs flex-shrink-0">
      <div class="flex items-center gap-2">
        <AppLogo :size="14" class="flex-shrink-0" />

        <!-- Editable Title or Text -->
        <div v-if="isEditingTitle" class="flex items-center gap-1" @click.stop>
          <input
            :id="`pane-title-input-${props.paneId}`"
            v-model="newPaneTitle"
            type="text"
            class="px-1.5 py-0.5 text-xs bg-background border border-primary rounded text-foreground outline-none w-32"
            @keydown.enter.prevent="finishRename"
            @keydown.esc.stop.prevent="cancelRename"
            @blur="finishRename"
          />
          <button class="text-emerald-400 hover:text-emerald-300" @click.stop="finishRename">
            <Check class="w-3 h-3" />
          </button>
        </div>
        <div v-else class="flex items-center gap-1 flex-shrink-0">
          <UiTooltip text="Double-click to rename" side="bottom" class="flex-shrink-0">
            <span
              class="font-medium text-foreground/90 tracking-wide cursor-pointer"
              @dblclick.stop="startRename"
            >
              {{ title }}
            </span>
          </UiTooltip>
          <UiTooltip text="Rename Pane" side="bottom" class="flex-shrink-0">
            <button
              class="opacity-0 group-hover:opacity-100 hover:text-foreground text-muted-foreground p-0.5 rounded transition-opacity"
              @click.stop="startRename"
            >
              <Pencil class="w-2.5 h-2.5" />
            </button>
          </UiTooltip>
        </div>

        <!-- Process Status Badge -->
        <div v-if="isTauri && paneStats" class="flex items-center gap-1.5 pl-1">
          <!-- Status Dot: hanya menyorot saat proses selesai/mati.
               Indikator "sedang berjalan" dihapus karena process interaktif
               seperti opencode selalu aktif sehingga dot berdenyut terus. -->
          <UiTooltip :text="isPtyExited ? 'Process Completed' : 'Running'" side="bottom" class="flex-shrink-0">
            <div
              :class="[
                'w-2 h-2 rounded-full transition-all duration-300',
                isPtyExited
                  ? 'bg-rose-500 shadow-sm shadow-rose-500/50'
                  : 'bg-slate-500/60'
              ]"
            />
          </UiTooltip>

          <!-- Process Name -->
          <div
            v-if="!isPtyExited"
            class="flex items-center gap-1.5 text-[10px] font-mono text-muted-foreground bg-background/40 px-1.5 py-0.5 rounded border border-border/30"
          >
            <UiTooltip :text="paneStats.process_name" side="bottom" class="contents">
              <span class="text-foreground/80 font-medium truncate max-w-[100px]">
                {{ paneStats.process_name }}
              </span>
            </UiTooltip>
          </div>
          <UiTooltip v-else text="Klik untuk memulai ulang sesi terminal" side="bottom" class="flex-shrink-0">
            <button
              class="flex items-center gap-1 text-[10px] text-rose-300 font-mono bg-rose-950/60 hover:bg-rose-900/80 px-2 py-0.5 rounded border border-rose-800/60 transition-colors cursor-pointer"
              @click.stop="restartTerminalSession()"
            >
              <RotateCcw class="w-2.5 h-2.5" />
              <span>Restart</span>
            </button>
          </UiTooltip>
        </div>

        <!-- Agent / Background Status Pill (non-noisy: only shown on waiting/completed/running alert) -->
        <span
          v-if="agentPaneState === 'waiting'"
          class="flex items-center gap-1 rounded border border-amber-500/50 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300 flex-shrink-0"
        >
          <span class="w-1.5 h-1.5 rounded-full bg-amber-400" />
          <span>Perlu Input</span>
        </span>
        <span
          v-else-if="agentPaneState === 'completed'"
          class="flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-emerald-300 flex-shrink-0"
        >
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400" />
          <span>Selesai</span>
        </span>
        <span
          v-else-if="agentPaneState === 'running'"
          class="flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-sky-300 flex-shrink-0"
        >
          <span class="w-1.5 h-1.5 rounded-full bg-sky-400" />
          <span>Berjalan</span>
        </span>

        <!-- Shell Integration Badge: exit code + durasi command terakhir.
             Status "sedang berjalan" sengaja tidak ada: program TTY interaktif
             (opencode, codex, vim) tidak pernah mengembalikan prompt shell,
             sehingga indikator itu akan nyangkut selamanya. -->
        <UiTooltip v-if="settings.shellIntegration !== false && shellStatus" :text="shellStatusTitle" side="bottom" class="flex-shrink-0">
          <span
            :class="[
              'flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
              shellStatus.exitCode === 0
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/40 bg-rose-500/10 text-rose-300'
            ]"
          >
            <CheckCircle2 v-if="shellStatus.exitCode === 0" class="h-2.5 w-2.5" />
            <XCircle v-else class="h-2.5 w-2.5" />
            <span>{{ formatDuration(shellStatus.durationMs) }}</span>
          </span>
        </UiTooltip>

        <!-- Git branch dari shell integration -->
        <UiTooltip v-if="settings.shellIntegration !== false && shellStatus?.branch" :text="`Git branch: ${shellStatus.branch}`" side="bottom" class="flex-shrink-0">
          <span
            class="flex items-center gap-1 rounded border border-border/30 bg-background/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            <GitBranch class="h-2.5 w-2.5" />
            {{ shellStatus.branch }}
          </span>
        </UiTooltip>

        <!-- Selisih cwd: terminal tidak berada di folder project -->
        <UiTooltip
          v-if="isTauri && !isPtyExited && isCwdMismatch"
          :text="canGoToProject ? `Terminal di ${effectiveCwd} — klik untuk masuk ke folder project (${projectFolder})` : 'Menunggu shell siap atau program berjalan selesai'"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="flex items-center gap-1 text-[10px] font-mono text-amber-300 bg-amber-950/60 hover:bg-amber-900/80 px-2 py-0.5 rounded border border-amber-800/70 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            :disabled="!canGoToProject"
            @click.stop="goToProjectFolder()"
          >
            <FolderInput class="w-2.5 h-2.5" />
            <span class="max-w-[110px] truncate">cd project</span>
          </button>
        </UiTooltip>
      </div>

      <!-- Pane Controls -->
      <div class="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
        <!-- Quick Action Dropdown -->
        <div class="relative">
          <UiTooltip text="Quick Action" side="bottom" class="flex-shrink-0">
            <UiButton
              variant="ghost"
              size="icon"
              class="h-6 w-6 text-muted-foreground hover:text-foreground"
              @click.stop="showQuickCommands = !showQuickCommands"
            >
              <Play class="w-3 h-3 text-emerald-400" />
            </UiButton>
          </UiTooltip>

          <div
            v-if="showQuickCommands"
            class="absolute right-0 top-7 z-30 w-48 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-xl animate-in fade-in zoom-in-95"
            @click.stop
          >
            <div class="text-[10px] font-semibold px-2 py-1 text-muted-foreground border-b border-border/40 flex items-center justify-between">
              <span>Quick Run CLI</span>
              <span class="text-[9px] opacity-70 font-mono">Customizable</span>
            </div>
            <div class="max-h-56 overflow-y-auto py-1">
              <button
                v-for="action in dynamicQuickActions"
                :key="action.id"
                class="w-full text-left px-2 py-1.5 text-xs rounded-sm hover:bg-accent hover:text-accent-foreground flex items-center justify-between transition-colors cursor-pointer group/btn"
                @click="executeCommand(action.command)"
              >
                <span class="font-medium truncate">{{ action.label }}</span>
                <span class="text-[9px] text-muted-foreground font-mono opacity-0 group-hover/btn:opacity-80 truncate max-w-[70px] ml-1">{{ action.command }}</span>
              </button>
            </div>
          </div>
        </div>

        <UiTooltip text="Cari di Buffer (Ctrl+F)" side="bottom" class="flex-shrink-0">
          <UiButton
            variant="ghost"
            size="icon"
            class="h-6 w-6 text-muted-foreground hover:text-foreground"
            @click.stop="openSearch"
          >
            <Search class="w-3 h-3 text-sky-400" />
          </UiButton>
        </UiTooltip>

        <UiTooltip text="Export Log ke File (.txt)" side="bottom" class="flex-shrink-0">
          <UiButton
            variant="ghost"
            size="icon"
            class="h-6 w-6 text-muted-foreground hover:text-foreground"
            @click.stop="exportBufferToFile"
          >
            <Download class="w-3 h-3 text-teal-400" />
          </UiButton>
        </UiTooltip>

        <UiTooltip text="Duplikat Terminal (Ctrl+Shift+D)" side="bottom" class="flex-shrink-0">
          <UiButton
            variant="ghost"
            size="icon"
            class="h-6 w-6 text-muted-foreground hover:text-foreground"
            @click.stop="duplicateTerminal(props.paneId)"
          >
            <CopyPlus class="w-3 h-3 text-purple-400" />
          </UiButton>
        </UiTooltip>

        <UiTooltip text="Clear Buffer" side="bottom" class="flex-shrink-0">
          <UiButton
            variant="ghost"
            size="icon"
            class="h-6 w-6 text-muted-foreground hover:text-foreground"
            @click.stop="clearTerminal"
          >
            <Trash2 class="w-3 h-3" />
          </UiButton>
        </UiTooltip>
      </div>
    </div>

    <!-- Terminal Container with File Drag-and-Drop Support -->
    <div
      ref="terminalContainer"
      class="flex-1 w-full min-h-0 overflow-hidden bg-[#1a1b26] relative"
      :style="{ opacity: settings.opacity }"
      @dragover="handleContainerDragOver"
      @dragleave="handleContainerDragLeave"
      @drop="handleContainerDrop"
    >
      <!-- Floating Search Bar (Ctrl+F) -->
      <div
        v-if="isSearchOpen"
        class="absolute top-2 right-4 z-40 flex items-center gap-1.5 bg-[#151622]/95 backdrop-blur-md border border-border/80 rounded-lg px-2.5 py-1.5 shadow-2xl animate-in fade-in zoom-in-95 text-xs select-none"
        @click.stop
      >
        <Search class="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
        <input
          :id="`search-input-${props.paneId}`"
          v-model="searchQuery"
          type="text"
          placeholder="Cari... (Enter / Shift+Enter)"
          :class="[
            'bg-background border rounded px-2 py-0.5 text-xs text-foreground outline-none w-48 font-mono transition-colors',
            searchFound === false ? 'border-rose-500 text-rose-300' : 'border-border focus:border-primary'
          ]"
          @input="onSearchInput"
          @keydown.enter.exact.prevent="searchNext"
          @keydown.shift.enter.exact.prevent="searchPrev"
          @keydown.esc.prevent="closeSearch"
        />

        <UiTooltip text="Match Sebelumnya (Shift+Enter)" side="bottom" class="flex-shrink-0">
          <button
            class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors"
            @click.stop="searchPrev"
          >
            <ArrowUp class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <UiTooltip text="Match Berikutnya (Enter)" side="bottom" class="flex-shrink-0">
          <button
            class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors"
            @click.stop="searchNext"
          >
            <ArrowDown class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <UiTooltip text="Match Case (Aa)" side="bottom" class="flex-shrink-0">
          <button
            :class="[
              'px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors',
              searchMatchCase ? 'bg-primary text-primary-foreground font-semibold' : 'hover:bg-accent text-muted-foreground hover:text-foreground'
            ]"
            @click.stop="searchMatchCase = !searchMatchCase; runSearchNow()"
          >
            Aa
          </button>
        </UiTooltip>

        <UiTooltip text="Match Whole Word (\b)" side="bottom" class="flex-shrink-0">
          <button
            :class="[
              'px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors',
              searchWholeWord ? 'bg-primary text-primary-foreground font-semibold' : 'hover:bg-accent text-muted-foreground hover:text-foreground'
            ]"
            @click.stop="searchWholeWord = !searchWholeWord; runSearchNow()"
          >
            \b
          </button>
        </UiTooltip>

        <UiTooltip text="Use Regular Expression (.*)" side="bottom" class="flex-shrink-0">
          <button
            :class="[
              'px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors',
              searchRegex ? 'bg-primary text-primary-foreground font-semibold' : 'hover:bg-accent text-muted-foreground hover:text-foreground'
            ]"
            @click.stop="searchRegex = !searchRegex; runSearchNow()"
          >
            .*
          </button>
        </UiTooltip>

        <UiTooltip text="Tutup Pencarian (Esc)" side="bottom" class="flex-shrink-0 ml-1">
          <button
            class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors"
            @click.stop="closeSearch"
          >
            <X class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>

      <!-- Drop File Visual Overlay -->
      <div
        v-if="isFileDraggingOver"
        class="absolute inset-0 bg-primary/20 backdrop-blur-[2px] border-2 border-dashed border-primary flex flex-col items-center justify-center gap-2 z-30 pointer-events-none"
      >
        <div class="p-3 bg-[#12131a] rounded-full border border-primary/50 shadow-xl">
          <AppLogo :size="24" />
        </div>
        <span class="text-xs font-semibold text-white tracking-wide bg-[#12131a]/90 px-3 py-1 rounded-full border border-border">
          Lepaskan file untuk menyisipkan path ke terminal
        </span>
      </div>
        </div>
  </div>
</template>
