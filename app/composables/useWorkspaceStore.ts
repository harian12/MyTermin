import { computed, watch, type ComputedRef, type WritableComputedRef } from 'vue'
import type { TerminalTab, WorkspacePreset, LayoutType, TerminalSettings, Workstation, PresetWorkstationConfig } from '~/types/terminal'
import { isRecordable } from '~/utils/commandHistory'
import { isCwdInsideProject } from '~/utils/msysPath'
import { normalizePath } from '~/utils/pathContainment'

const STORAGE_KEY = 'mytermin_session_v5'
const CUSTOM_PRESETS_KEY = 'mytermin_custom_presets_v1'
let saveSessionTimer: ReturnType<typeof setTimeout> | null = null
let saveNotificationTimer: ReturnType<typeof setTimeout> | null = null

let sessionReadyPromise: Promise<void> | null = null
let resolveSessionReady: (() => void) | null = null
let sessionReadyWatcherStop: (() => void) | null = null

interface WorkspaceComputedSingletons {
  activeWorkstation: ComputedRef<Workstation>
  terminals: WritableComputedRef<TerminalTab[]>
  activeTerminalId: WritableComputedRef<string>
  currentLayout: WritableComputedRef<LayoutType>
  terminalSplitPercent: WritableComputedRef<number>
  allPresets: ComputedRef<WorkspacePreset[]>
  activeTerminal: ComputedRef<TerminalTab | undefined>
}
let singletonComputeds: WorkspaceComputedSingletons | null = null

const generateUid = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const defaultBuiltInPresets: WorkspacePreset[] = [
  {
    id: 'vibe-coding-cli',
    name: 'Vibe Coding (AI CLI + Dev)',
    description: 'Layout terminal-first: AI Agent CLI dominan (62%) berdampingan dengan Dev Server & Git (38%).',
    layout: 'split-h',
    terminalSplitPercent: 62,
    editorPosition: 'right',
    editorSplitPercent: 38,
    icon: 'bot',
    terminals: [
      { title: 'AI Agent CLI' },
      { title: 'Dev Server / Git' }
    ]
  },
  {
    id: 'vibe-coding-solo',
    name: 'AI Agent Focus (Solo CLI)',
    description: 'Satu terminal penuh untuk fokus vibe coding dengan AI Agent CLI.',
    layout: 'single',
    editorPosition: 'right',
    editorSplitPercent: 38,
    icon: 'sparkles',
    terminals: [
      { title: 'AI Agent CLI' }
    ]
  }
]

const createDefaultWorkstation = (id = 'ws-1', name = 'Workstation 1', termId = 'term-1'): Workstation => ({
  id,
  name,
  layout: 'grid-2x2',
  activeTerminalId: termId,
  terminals: [{ id: termId, title: 'Terminal 1' }]
})

export const useWorkspaceStore = () => {
  const workstations = useState<Workstation[]>('workspace-workstations', () => [
    createDefaultWorkstation()
  ])
  const activeWorkstationId = useState<string>('active-workstation-id', () => 'ws-1')
  const isSidebarOpen = useState<boolean>('workspace-sidebar-open', () => true)
  // True setelah sesi pulih dari storage (atau dipastikan tidak ada sesi untuk dipulihkan).
  // TerminalPane menunggu flag ini sebelum spawn PTY agar cwd spawn tidak kosong.
  const sessionReady = useState<boolean>('workspace-session-ready', () => false)

  const backgroundAlerts = useState<Record<string, 'running' | 'completed'>>('workspace-alerts', () => ({}))
  // Track running processes independently of tab visibility so active tabs also trigger close confirmation
  const runningPanes = useState<Record<string, boolean>>('workspace-running-panes', () => ({}))
  const customPresets = useState<WorkspacePreset[]>('workspace-custom-presets', () => [])
  const hiddenBuiltinPresets = useState<string[]>('workspace-hidden-builtin-presets', () => [])
  const saveNotification = useState<string | null>('save-notification', () => null)
  const closedTerminalsHistory = useState<{ terminal: TerminalTab; wsId: string }[]>('workspace-closed-terminals', () => [])
  const isBroadcastInput = useState<boolean>('workspace-broadcast-input', () => false)
  const { settings, initSettings } = useSettingsStore()

  const showSaveNotification = (message: string, durationMs = 2500) => {
    if (saveNotificationTimer) {
      clearTimeout(saveNotificationTimer)
      saveNotificationTimer = null
    }
    saveNotification.value = message
    saveNotificationTimer = setTimeout(() => {
      saveNotificationTimer = null
      saveNotification.value = null
    }, durationMs)
  }

  const createWorkspaceComputeds = (): WorkspaceComputedSingletons => {
    const activeWorkstation = computed<Workstation>(() => {
      return workstations.value.find(w => w.id === activeWorkstationId.value) || workstations.value[0] || createDefaultWorkstation()
    })

    const terminals = computed<TerminalTab[]>({
      get: () => activeWorkstation.value.terminals,
      set: (val) => {
        const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
        if (ws) {
          ws.terminals = val
        }
      }
    })

    const activeTerminalId = computed<string>({
      get: () => activeWorkstation.value.activeTerminalId,
      set: (val) => {
        const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
        if (ws) {
          ws.activeTerminalId = val
        }
      }
    })

    const currentLayout = computed<LayoutType>({
      get: () => activeWorkstation.value.layout,
      set: (val) => {
        const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
        if (ws) {
          ws.layout = val
        }
      }
    })

    // Posisi garis split (split-h/split-v) per-workstation; session lama tanpa field ini tetap default 50
    const terminalSplitPercent = computed<number>({
      get: () => activeWorkstation.value.terminalSplitPercent ?? 50,
      set: (val) => {
        const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
        if (ws) {
          ws.terminalSplitPercent = val
        }
      }
    })

    const allPresets = computed<WorkspacePreset[]>(() => {
      const builtins = defaultBuiltInPresets.filter(p => !hiddenBuiltinPresets.value.includes(p.id))
      return [...customPresets.value, ...builtins]
    })

    const activeTerminal = computed(() => {
      return terminals.value.find(t => t.id === activeTerminalId.value) || terminals.value[0]
    })

    return {
      activeWorkstation,
      terminals,
      activeTerminalId,
      currentLayout,
      terminalSplitPercent,
      allPresets,
      activeTerminal
    }
  }

  const {
    activeWorkstation,
    terminals,
    activeTerminalId,
    currentLayout,
    terminalSplitPercent,
    allPresets,
    activeTerminal
  } = typeof window !== 'undefined'
    ? (singletonComputeds ||= createWorkspaceComputeds())
    : createWorkspaceComputeds()

  const waitForSessionReady = async (timeoutMs = 3000): Promise<boolean> => {
    if (sessionReady.value) return true
    if (!sessionReadyPromise || !resolveSessionReady) {
      sessionReadyWatcherStop?.()
      sessionReadyWatcherStop = null
      sessionReadyPromise = new Promise<void>((resolve) => {
        resolveSessionReady = resolve
      })
      sessionReadyWatcherStop = watch(
        sessionReady,
        (ready) => {
          if (ready) {
            resolveSessionReady?.()
            resolveSessionReady = null
            sessionReadyWatcherStop?.()
            sessionReadyWatcherStop = null
          }
        },
        { immediate: true }
      )
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        sessionReadyPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
        })
      ])
    } finally {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    return sessionReady.value
  }

  // Save session (debounced secara global agar UI tidak lag saat switch workstation)

  const doSaveSession = (showNotification = false) => {
    if (typeof window === 'undefined') return
    try {
      // Omit initialCommand so preset scripts never re-run on restart
      const sanitizedWorkstations = workstations.value.map(ws => ({
        ...ws,
        terminals: ws.terminals.map(({ initialCommand: _initialCommand, ...rest }) => rest)
      }))
      const data = {
        workstations: sanitizedWorkstations,
        activeWorkstationId: activeWorkstationId.value,
        isSidebarOpen: isSidebarOpen.value,
        savedAt: new Date().toISOString()
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
      if (showNotification) {
        showSaveNotification('Sesi workstation berhasil disimpan!')
      }
    } catch (e) {
      console.error('Failed to save session:', e)
      if (showNotification) {
        showSaveNotification('Gagal menyimpan sesi.')
      }
    }
  }

  // Save session (debounced untuk auto-save rutin agar UI tidak lag saat switch workstation)
  const saveSession = (showNotification = false, immediate = false) => {
    if (showNotification || immediate) {
      if (saveSessionTimer) {
        clearTimeout(saveSessionTimer)
        saveSessionTimer = null
      }
      doSaveSession(showNotification)
      return
    }

    if (saveSessionTimer) clearTimeout(saveSessionTimer)
    saveSessionTimer = setTimeout(() => {
      saveSessionTimer = null
      doSaveSession(false)
    }, 400)
  }

  // Load custom presets
  const loadCustomPresets = () => {
    if (typeof window === 'undefined') return
    try {
      const raw = localStorage.getItem(CUSTOM_PRESETS_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          customPresets.value = parsed
        }
      }
      const hiddenRaw = localStorage.getItem('mytermin_hidden_builtin_presets_v1')
      if (hiddenRaw) {
        const parsedHidden = JSON.parse(hiddenRaw)
        if (Array.isArray(parsedHidden)) {
          hiddenBuiltinPresets.value = parsedHidden
        }
      }
    } catch (e) {
      console.error('Failed to load custom presets:', e)
    }
  }

  // Workstation management
  const addWorkstation = (name?: string, layout: LayoutType = 'grid-2x2', initialTerminals?: TerminalTab[]) => {
    const num = workstations.value.length + 1
    const newWsId = generateUid('ws')
    const termList = initialTerminals && initialTerminals.length > 0
      ? initialTerminals.map((t, idx) => ({
          ...t,
          id: t.id ? t.id : generateUid(`term-${idx + 1}`)
        }))
      : []

    const newWs: Workstation = {
      id: newWsId,
      name: name?.trim() || `Workstation ${num}`,
      layout,
      activeTerminalId: termList[0]?.id || '',
      terminals: termList
    }

    workstations.value.push(newWs)
    activeWorkstationId.value = newWsId
    saveSession(false)
    return newWs
  }

  const switchWorkstation = (wsId: string) => {
    if (activeWorkstationId.value === wsId) return
    if (workstations.value.some(w => w.id === wsId)) {
      activeWorkstationId.value = wsId
      saveSession(false)
    }
  }

  const renameWorkstation = (wsId: string, newName: string) => {
    const ws = workstations.value.find(w => w.id === wsId)
    if (ws && newName.trim()) {
      ws.name = newName.trim()
      saveSession(false)
    }
  }

  const removeWorkstation = async (wsId: string) => {
    const idx = workstations.value.findIndex(w => w.id === wsId)
    if (idx === -1) return

    // Konfirmasi bila ada proses terminal yang masih berjalan di workstation ini
    const targetWs = workstations.value[idx]
    if (!targetWs) return
    const hasRunning = targetWs.terminals.some(
      t => Boolean(runningPanes.value[t.id]) || backgroundAlerts.value[t.id] === 'running'
    )
    if (hasRunning) {
      const { showAppConfirm } = useAppDialog()
      const ok = await showAppConfirm(
        `Workstation "${targetWs.name}" masih memiliki proses terminal yang berjalan. Tutup tetap?`,
        'Konfirmasi Tutup Workstation',
        'warning',
        'Tutup'
      )
      if (!ok) return
    }

    // Re-lookup index setelah await agar tidak menghapus workstation yang salah
    const currentIdx = workstations.value.findIndex(w => w.id === wsId)
    if (currentIdx === -1) return
    const currentWs = workstations.value[currentIdx]
    if (!currentWs) return

    // Matikan seluruh proses PTY di workstation ini agar port (bun/node/vite) langsung lepas
    const { killPty } = useTauriPty()
    const { clearStatus } = useShellIntegration()
    for (const t of currentWs.terminals) {
      killPty(t.id).catch(() => {})
      clearStatus(t.id)
      clearTerminalAlert(t.id)
      setTerminalRunning(t.id, false)
    }

    const { removeWorkstationEditor } = useEditorStore()
    removeWorkstationEditor(wsId)

    workstations.value.splice(currentIdx, 1)
    if (workstations.value.length === 0) {
      // Always assign fresh unique IDs so Vue never reuses a dying TerminalPane instance
      const fresh = createDefaultWorkstation(generateUid('ws'), 'Workstation 1', generateUid('term'))
      workstations.value = [fresh]
      activeWorkstationId.value = fresh.id
    } else if (activeWorkstationId.value === wsId) {
      activeWorkstationId.value = workstations.value[Math.max(0, currentIdx - 1)]?.id ?? activeWorkstationId.value
    }
    saveSession(false)
  }

  const moveWorkstationTab = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex < 0 ||
      fromIndex >= workstations.value.length ||
      toIndex < 0 ||
      toIndex >= workstations.value.length ||
      fromIndex === toIndex
    ) {
      return
    }
    const [moved] = workstations.value.splice(fromIndex, 1)
    if (!moved) return
    workstations.value.splice(toIndex, 0, moved)
    saveSession(false)
  }

  const nextWorkstation = () => {
    if (workstations.value.length <= 1) return
    const curIdx = workstations.value.findIndex((w) => w.id === activeWorkstationId.value)
    const nextIdx = (curIdx + 1) % workstations.value.length
    const nextWs = workstations.value[nextIdx]
    if (!nextWs) return
    activeWorkstationId.value = nextWs.id
    saveSession(false)
  }

  const prevWorkstation = () => {
    if (workstations.value.length <= 1) return
    const curIdx = workstations.value.findIndex((w) => w.id === activeWorkstationId.value)
    const prevIdx = (curIdx - 1 + workstations.value.length) % workstations.value.length
    const prevWs = workstations.value[prevIdx]
    if (!prevWs) return
    activeWorkstationId.value = prevWs.id
    saveSession(false)
  }

  const toggleSidebar = () => {
    isSidebarOpen.value = !isSidebarOpen.value
    saveSession(false)
  }

  // Save custom preset with one or more dynamic workstation cards
  const saveCustomPreset = (
    name: string,
    description: string,
    icon = 'sparkles',
    workstationsList: {
      name: string
      folderPath?: string
      layout: LayoutType
      terminals: { title: string; command?: string; shell?: string; cwd?: string }[]
    }[]
  ): WorkspacePreset => {
    const wsConfigs: PresetWorkstationConfig[] = workstationsList.map((w, idx) => ({
      id: `preset-ws-${Date.now()}-${idx + 1}`,
      name: w.name.trim() || `Workstation ${idx + 1}`,
      folderPath: w.folderPath,
      layout: w.layout || 'grid-2x2',
      terminals: w.terminals.map((t, tIdx) => ({
        title: t.title.trim() || `Terminal ${tIdx + 1}`,
        command: t.command?.trim(),
        shell: t.shell,
        cwd: t.cwd || w.folderPath
      }))
    }))

    const firstWs = wsConfigs[0]
    const totalTerms = wsConfigs.reduce((acc, w) => acc + w.terminals.length, 0)
    const newPreset: WorkspacePreset = {
      id: `custom-preset-${Date.now()}`,
      name: name.trim() || (wsConfigs.length > 1 ? `Workspace (${wsConfigs.length} Workstation)` : `${firstWs?.name || 'Workstation'} Preset`),
      description: description.trim() || `${wsConfigs.length} Workstation, total ${totalTerms} Terminal`,
      layout: firstWs?.layout || 'grid-2x2',
      icon,
      folderPath: firstWs?.folderPath,
      isCustom: true,
      workstations: wsConfigs,
      terminals: firstWs?.terminals || []
    }

    customPresets.value = [newPreset, ...customPresets.value]
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(customPresets.value))
      } catch (e) {
        console.error('Failed to save custom preset:', e)
      }
    }

    showSaveNotification(`Preset "${newPreset.name}" berhasil dibuat!`)

    return newPreset
  }

  const updatePreset = (updated: WorkspacePreset) => {
    const isBuiltin = defaultBuiltInPresets.some(p => p.id === updated.id)
    if (isBuiltin) {
      if (!hiddenBuiltinPresets.value.includes(updated.id)) {
        hiddenBuiltinPresets.value = [...hiddenBuiltinPresets.value, updated.id]
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem('mytermin_hidden_builtin_presets_v1', JSON.stringify(hiddenBuiltinPresets.value))
          } catch (e) {
            console.error('Failed to hide builtin preset:', e)
          }
        }
      }
      const newCustom: WorkspacePreset = {
        ...updated,
        id: `custom-preset-${Date.now()}`,
        isCustom: true
      }
      customPresets.value = [newCustom, ...customPresets.value]
    } else {
      const idx = customPresets.value.findIndex(p => p.id === updated.id)
      if (idx !== -1) {
        customPresets.value[idx] = { ...updated, isCustom: true }
        customPresets.value = [...customPresets.value]
      }
    }

    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(customPresets.value))
      } catch (e) {
        console.error('Failed to save updated presets:', e)
      }
    }

    showSaveNotification(`Preset "${updated.name}" berhasil diperbarui!`)
  }

  const deleteCustomPreset = (presetId: string) => {
    customPresets.value = customPresets.value.filter(p => p.id !== presetId)
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(customPresets.value))
      } catch (e) {
        console.error('Failed to delete custom preset:', e)
      }
    }
  }

  const deletePreset = (presetId: string) => {
    const isBuiltin = defaultBuiltInPresets.some(p => p.id === presetId)
    if (isBuiltin) {
      if (!hiddenBuiltinPresets.value.includes(presetId)) {
        hiddenBuiltinPresets.value = [...hiddenBuiltinPresets.value, presetId]
      }
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem('mytermin_hidden_builtin_presets_v1', JSON.stringify(hiddenBuiltinPresets.value))
        } catch (e) {
          console.error('Failed to save hidden presets:', e)
        }
      }
    } else {
      deleteCustomPreset(presetId)
    }
  }

  // Load session from storage on startup
  const initFromStorage = () => {
    if (typeof window === 'undefined') return
    initSettings()
    loadCustomPresets()
    try {
      if (!settings.value.autoRestoreSession) {
        return
      }

      // Check new storage first
      const rawV5 = localStorage.getItem(STORAGE_KEY)
      if (rawV5) {
        const parsed = JSON.parse(rawV5)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.workstations) && parsed.workstations.length > 0) {
          let needsSave = false
          // Self-healing: Deduplicate workstation IDs if they were duplicated
          const seenWsIds = new Set<string>()
          const validWorkstations: Workstation[] = []
          parsed.workstations.forEach((ws: any, i: number) => {
            if (!ws || typeof ws !== 'object' || Array.isArray(ws)) {
              needsSave = true
              return
            }
            if (!ws.id || seenWsIds.has(ws.id)) {
              ws.id = generateUid(`ws-${i + 1}`)
              needsSave = true
            }
            seenWsIds.add(ws.id)

            // Deduplicate terminal IDs
            const seenTermIds = new Set<string>()
            if (Array.isArray(ws.terminals)) {
              ws.terminals = ws.terminals.filter((t: any) => {
                if (!t || typeof t !== 'object' || Array.isArray(t)) {
                  needsSave = true
                  return false
                }
                return true
              })
              ws.terminals.forEach((t: TerminalTab, tIdx: number) => {
                if (!t.id || seenTermIds.has(t.id)) {
                  t.id = generateUid(`term-${tIdx + 1}`)
                  needsSave = true
                }
                seenTermIds.add(t.id)
                if ('initialCommand' in t) {
                  delete t.initialCommand
                  needsSave = true
                }
                // Self-healing: terminal tanpa cwd dipulihkan ke folder project
                // agar spawn PTY tidak jatuh ke cwd proses aplikasi (home user).
                if (ws.folderPath && (!t.cwd || !isCwdInsideProject(t.cwd, ws.folderPath))) {
                  t.cwd = ws.folderPath
                  needsSave = true
                }
              })
            } else {
              ws.terminals = []
              needsSave = true
            }
            if (!ws.terminals.some((t: TerminalTab) => t.id === ws.activeTerminalId)) {
              ws.activeTerminalId = ws.terminals[0]?.id || ''
              needsSave = true
            }
            validWorkstations.push(ws as Workstation)
          })

          if (validWorkstations.length > 0) {
            workstations.value = validWorkstations
            const resolvedActiveWsId = validWorkstations.some((w: Workstation) => w.id === parsed.activeWorkstationId)
              ? parsed.activeWorkstationId
              : validWorkstations[0]!.id
            if (resolvedActiveWsId !== parsed.activeWorkstationId) {
              needsSave = true
            }
            activeWorkstationId.value = resolvedActiveWsId

            if (typeof parsed.isSidebarOpen === 'boolean') {
              isSidebarOpen.value = parsed.isSidebarOpen
            }
            if (needsSave) {
              saveSession(false)
            }
            return
          }
        }
      }

      // Fallback migration from older v4 session
      const rawV4 = localStorage.getItem('mytermin_session_v4')
      if (rawV4) {
        const parsed = JSON.parse(rawV4)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.terminals) && parsed.terminals.length > 0) {
          const seenTermIds = new Set<string>()
          const migratedTerminals: TerminalTab[] = parsed.terminals.map((t: TerminalTab, tIdx: number) => {
            const id = !t.id || seenTermIds.has(t.id) ? generateUid(`term-${tIdx + 1}`) : t.id
            seenTermIds.add(id)
            return { ...t, id }
          })
          const activeId = migratedTerminals.some(t => t.id === parsed.activeTerminalId)
            ? parsed.activeTerminalId
            : migratedTerminals[0]!.id
          workstations.value = [{
            id: 'ws-1',
            name: 'Workstation 1',
            layout: parsed.currentLayout || 'grid-2x2',
            activeTerminalId: activeId,
            terminals: migratedTerminals
          }]
          activeWorkstationId.value = 'ws-1'
          saveSession(false, true)
        }
      }
    } catch (e) {
      console.error('Failed to load session:', e)
    }
  }

  const clearSavedSession = () => {
    if (typeof window !== 'undefined') {
      localStorage.removeItem(STORAGE_KEY)
      localStorage.removeItem('mytermin_session_v4')
      showSaveNotification('Sesi tersimpan telah dibersihkan.')
    }
  }

  // Cyclic navigation: Ctrl+Tab inside active workstation
  const nextTab = () => {
    if (terminals.value.length === 0) return
    const idx = terminals.value.findIndex(t => t.id === activeTerminalId.value)
    const nextIdx = (idx + 1) % terminals.value.length
    const nextTerm = terminals.value[nextIdx]
    if (nextTerm) activeTerminalId.value = nextTerm.id
  }

  const prevTab = () => {
    if (terminals.value.length === 0) return
    const idx = terminals.value.findIndex(t => t.id === activeTerminalId.value)
    const prevIdx = (idx - 1 + terminals.value.length) % terminals.value.length
    const prevTerm = terminals.value[prevIdx]
    if (prevTerm) activeTerminalId.value = prevTerm.id
  }

  const addTerminal = (presetTerminal?: { title?: string; command?: string; shell?: string; cwd?: string }) => {
    const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
    if (!ws) return
    const termNum = ws.terminals.length + 1
    const newId = generateUid('term')
    const targetCwd = presetTerminal?.cwd || ws.folderPath
    ws.terminals.push({
      id: newId,
      title: presetTerminal?.title || `Terminal ${termNum}`,
      initialCommand: presetTerminal?.command,
      shell: presetTerminal?.shell,
      cwd: targetCwd
    })
    ws.activeTerminalId = newId
    saveSession(false)
  }

  const findWorkstationByTerminalId = (termId: string): { ws: Workstation; term: TerminalTab; idx: number } | null => {
    for (const ws of workstations.value) {
      const idx = ws.terminals.findIndex(t => t.id === termId)
      if (idx !== -1) {
        const term = ws.terminals[idx]
        if (term) return { ws, term, idx }
      }
    }
    return null
  }

  const duplicateTerminal = async (targetTermId?: string) => {
    const activeWs = workstations.value.find(w => w.id === activeWorkstationId.value)
    const sourceId = targetTermId || activeWs?.activeTerminalId
    if (!sourceId) return
    const found = findWorkstationByTerminalId(sourceId)
    if (!found) return
    const targetWsId = found.ws.id
    let currentCwd = found.term.cwd

    const { getPtyCwd } = useTauriPty()
    try {
      const liveCwd = await getPtyCwd(sourceId)
      if (liveCwd) {
        currentCwd = liveCwd
      }
    } catch {
      // Fallback
    }

    // Re-lookup workstation & terminal setelah await agar tetap konsisten bila berubah
    const ws = workstations.value.find(w => w.id === targetWsId)
    if (!ws) return
    const sourceIdx = ws.terminals.findIndex(t => t.id === sourceId)
    const sourceTerm = sourceIdx !== -1 ? ws.terminals[sourceIdx] : undefined
    if (!sourceTerm) return
    if (currentCwd && currentCwd !== sourceTerm.cwd) {
      sourceTerm.cwd = currentCwd
    }

    const newId = generateUid('term')
    const copyTitle = `${sourceTerm.title} (Copy)`
    const newTerm: TerminalTab = {
      id: newId,
      title: copyTitle,
      shell: sourceTerm.shell,
      cwd: currentCwd || ws.folderPath
    }

    ws.terminals.splice(sourceIdx + 1, 0, newTerm)
    ws.activeTerminalId = newId
    saveSession(false)
  }

  const toggleBroadcastInput = () => {
    isBroadcastInput.value = !isBroadcastInput.value
  }

  const reopenClosedTerminal = () => {
    if (closedTerminalsHistory.value.length === 0) return null
    const item = closedTerminalsHistory.value.pop()
    if (!item) return null
    let ws = workstations.value.find(w => w.id === item.wsId)
    if (!ws) {
      ws = workstations.value.find(w => w.id === activeWorkstationId.value)
    }
    if (!ws) return null
    const restoredTerm: TerminalTab = {
      ...item.terminal,
      id: generateUid('term')
    }
    ws.terminals.push(restoredTerm)
    ws.activeTerminalId = restoredTerm.id
    saveSession(false)
    return restoredTerm
  }

  const togglePinTerminal = (termId: string) => {
    const found = findWorkstationByTerminalId(termId)
    if (found) {
      found.term.isPinned = !found.term.isPinned
      saveSession(false)
    }
  }

  const removeTerminal = (termId: string, force = false) => {
    const found = findWorkstationByTerminalId(termId)
    if (!found) return
    const { ws, term, idx } = found
    if (!force && term.isPinned) return

    const { initialCommand: _initialCommand, ...termWithoutInitial } = term
    closedTerminalsHistory.value.push({
      terminal: termWithoutInitial,
      wsId: ws.id
    })
    if (closedTerminalsHistory.value.length > 20) {
      closedTerminalsHistory.value.shift()
    }

    const { killPty } = useTauriPty()
    const { clearStatus } = useShellIntegration()
    killPty(termId).catch(() => {})
    clearStatus(termId)
    clearTerminalAlert(termId)
    setTerminalRunning(termId, false)

    ws.terminals.splice(idx, 1)
    if (ws.terminals.length === 0) {
      ws.activeTerminalId = ''
    } else if (ws.activeTerminalId === termId) {
      const fallbackTerm = ws.terminals[Math.max(0, idx - 1)]
      if (fallbackTerm) ws.activeTerminalId = fallbackTerm.id
    }
    saveSession(false)
  }

  const moveTerminalTab = (fromIndex: number, toIndex: number, wsId?: string) => {
    const targetWsId = wsId || activeWorkstationId.value
    const ws = workstations.value.find(w => w.id === targetWsId)
    if (!ws) return
    if (
      fromIndex < 0 ||
      fromIndex >= ws.terminals.length ||
      toIndex < 0 ||
      toIndex >= ws.terminals.length ||
      fromIndex === toIndex
    ) {
      return
    }
    const [movedTab] = ws.terminals.splice(fromIndex, 1)
    if (!movedTab) return
    ws.terminals.splice(toIndex, 0, movedTab)
    saveSession(false)
  }

  const renameTerminal = (termId: string, newTitle: string) => {
    const found = findWorkstationByTerminalId(termId)
    if (found && newTitle.trim()) {
      found.term.title = newTitle.trim()
      saveSession(false)
    }
  }

  const updateTerminalCwd = (termId: string, cwd: string) => {
    const normNext = normalizePath(cwd)
    if (!normNext) return
    // Semua terminal semua workstation ikut dirender (dan di-poll), jadi cari lintas
    // workstation — bukan hanya yang aktif, agar cwd terminal background tetap tersimpan.
    const found = findWorkstationByTerminalId(termId)
    if (found && normNext !== normalizePath(found.term.cwd)) {
      const cleanCwd = cwd.trim()
      found.term.cwd = cleanCwd
      saveSession(false)
      const { setPtyCwd } = useTauriPty()
      setPtyCwd(termId, cleanCwd)
    }
  }

  const updateTerminalLastCommand = (termId: string, cmd: string) => {
    const found = findWorkstationByTerminalId(termId)
    const cleanCmd = cmd.trim()
    if (found && isRecordable(cleanCmd)) {
      if (found.term.lastCommand !== cleanCmd) {
        found.term.lastCommand = cleanCmd
        saveSession(false)
      }
    }
  }

  const setLayout = (layout: LayoutType) => {
    const ws = workstations.value.find(w => w.id === activeWorkstationId.value)
    if (ws) {
      ws.layout = layout
      saveSession(false)
    }
  }

  const applyPreset = async (preset: WorkspacePreset, asNewWorkstation = false) => {
    const { killPty } = useTauriPty()
    const { clearStatus } = useShellIntegration()

    // Jika 'Terapkan' (menggantikan seluruh workspace saat ini), matikan semua PTY lama terlebih dahulu
    if (!asNewWorkstation) {
      for (const ws of workstations.value) {
        for (const t of ws.terminals) {
          killPty(t.id).catch(() => {})
          clearStatus(t.id)
          clearTerminalAlert(t.id)
          setTerminalRunning(t.id, false)
        }
      }
    }

    if (preset.workstations && preset.workstations.length > 0) {
      const createdWorkstations: Workstation[] = preset.workstations.map((wsConfig, wsIdx) => {
        const rawTerms = Array.isArray(wsConfig.terminals) ? wsConfig.terminals : []
        const termList: TerminalTab[] = rawTerms.map((t, idx) => ({
          id: generateUid(`term-${idx + 1}`),
          title: t.title,
          initialCommand: t.command,
          shell: t.shell,
          cwd: t.cwd || wsConfig.folderPath
        }))
        return {
          id: generateUid(`ws-${wsIdx + 1}`),
          name: wsConfig.name || `Workstation ${wsIdx + 1}`,
          layout: wsConfig.layout || 'grid-2x2',
          terminalSplitPercent: wsConfig.terminalSplitPercent ?? preset.terminalSplitPercent,
          folderPath: wsConfig.folderPath,
          activeTerminalId: termList[0]?.id || '',
          terminals: termList
        }
      })

      if (asNewWorkstation) {
        workstations.value.push(...createdWorkstations)
      } else {
        workstations.value = createdWorkstations
      }
      const firstWsCreated = createdWorkstations[0]
      if (firstWsCreated) activeWorkstationId.value = firstWsCreated.id
      if (preset.editorPosition || typeof preset.editorSplitPercent === 'number') {
        const { editorPosition, editorSplitPercent, saveLayoutPrefs } = useEditorStore()
        if (preset.editorPosition) editorPosition.value = preset.editorPosition
        if (typeof preset.editorSplitPercent === 'number') {
          editorSplitPercent.value = Math.min(Math.max(Math.round(preset.editorSplitPercent), 15), 85)
        }
        saveLayoutPrefs()
      }
      saveSession(false)
      return
    }

    // Fallback untuk single preset
    const termList: TerminalTab[] = (preset.terminals || []).map((t, idx) => ({
      id: generateUid(`term-${idx + 1}`),
      title: t.title,
      initialCommand: t.command,
      shell: t.shell,
      cwd: t.cwd || preset.folderPath
    }))

    const singleWs: Workstation = {
      id: generateUid('ws'),
      name: preset.name,
      layout: preset.layout,
      terminalSplitPercent: preset.terminalSplitPercent,
      folderPath: preset.folderPath,
      activeTerminalId: termList[0]?.id || '',
      terminals: termList
    }

    if (asNewWorkstation) {
      workstations.value.push(singleWs)
    } else {
      workstations.value = [singleWs]
    }
    activeWorkstationId.value = singleWs.id
    if (preset.editorPosition || typeof preset.editorSplitPercent === 'number') {
      const { editorPosition, editorSplitPercent, saveLayoutPrefs } = useEditorStore()
      if (preset.editorPosition) editorPosition.value = preset.editorPosition
      if (typeof preset.editorSplitPercent === 'number') {
        editorSplitPercent.value = Math.min(Math.max(Math.round(preset.editorSplitPercent), 15), 85)
      }
      saveLayoutPrefs()
    }
    saveSession(false)
  }

  const applyStartupPreset = (settings: TerminalSettings) => {
    const ids = settings.startupPresetIds || []
    if (ids.length === 0) return
    const all = [...customPresets.value, ...defaultBuiltInPresets]
    const selected = all.filter(p => ids.includes(p.id))
    if (selected.length === 0) return
    const first = selected[0]
    if (!first) return

    const hasMultiWorkstation = selected.some(p => Array.isArray(p.workstations) && p.workstations.length > 0)
    if (hasMultiWorkstation) {
      const mergedWorkstations: PresetWorkstationConfig[] = selected.flatMap((p, pIdx) => {
        if (Array.isArray(p.workstations) && p.workstations.length > 0) {
          return p.workstations
        }
        return [{
          id: `startup-ws-${pIdx + 1}-${Date.now()}`,
          name: p.name,
          folderPath: p.folderPath,
          layout: p.layout,
          terminals: (Array.isArray(p.terminals) ? p.terminals : []).map(t => ({
            title: t.title,
            command: t.command,
            shell: t.shell,
            cwd: t.cwd || p.folderPath
          }))
        }]
      })
      return applyPreset({
        ...first,
        id: `startup-${Date.now()}`,
        workstations: mergedWorkstations,
        terminals: mergedWorkstations[0]?.terminals || []
      })
    }

    const { workstations: _ignored, ...baseWithoutWorkstations } = first
    const merged: WorkspacePreset = {
      ...baseWithoutWorkstations,
      id: `startup-${Date.now()}`,
      layout: first.layout,
      terminals: selected.flatMap(p => (Array.isArray(p.terminals) ? p.terminals : []).map(t => ({
        title: t.title,
        command: t.command,
        shell: t.shell,
        cwd: t.cwd || p.folderPath
      })))
    }
    return applyPreset(merged)
  }

  const setTerminalAlert = (termId: string, status: 'running' | 'completed' | null) => {
    if (!status) {
      if (backgroundAlerts.value[termId]) {
        const copy = { ...backgroundAlerts.value }
        delete copy[termId]
        backgroundAlerts.value = copy
      }
    } else if (backgroundAlerts.value[termId] !== status) {
      backgroundAlerts.value = { ...backgroundAlerts.value, [termId]: status }
    }
  }

  const clearTerminalAlert = (termId: string) => {
    setTerminalAlert(termId, null)
  }

  const setTerminalRunning = (termId: string, running: boolean) => {
    if (!running) {
      if (runningPanes.value[termId]) {
        const copy = { ...runningPanes.value }
        delete copy[termId]
        runningPanes.value = copy
      }
    } else if (!runningPanes.value[termId]) {
      runningPanes.value = { ...runningPanes.value, [termId]: true }
    }
  }

  const clearTerminalInitialCommand = (termId: string) => {
    const found = findWorkstationByTerminalId(termId)
    if (found && found.term.initialCommand !== undefined) {
      delete found.term.initialCommand
      saveSession(false)
    }
  }

  const setTerminalColor = (termId: string, color?: string) => {
    const ws = workstations.value.find(w => w.terminals.some(t => t.id === termId))
    if (!ws) return
    const term = ws.terminals.find(t => t.id === termId)
    if (term) {
      term.color = color
      saveSession(false)
    }
  }

  return {
    workstations,
    activeWorkstationId,
    activeWorkstation,
    isSidebarOpen,
    toggleSidebar,
    addWorkstation,
    switchWorkstation,
    nextWorkstation,
    prevWorkstation,
    renameWorkstation,
    removeWorkstation,
    moveWorkstationTab,
    terminals,
    activeTerminalId,
    activeTerminal,
    currentLayout,
    terminalSplitPercent,
    presets: allPresets,
    customPresets,
    saveNotification,
    showSaveNotification,
    sessionReady,
    waitForSessionReady,
    initFromStorage,
    loadCustomPresets,
    saveSession,
    clearSavedSession,
    saveCustomPreset,
    updatePreset,
    deleteCustomPreset,
    deletePreset,
    nextTab,
    prevTab,
    addTerminal,
    duplicateTerminal,
    removeTerminal,
    moveTerminalTab,
    renameTerminal,
    updateTerminalCwd,
    updateTerminalLastCommand,
    setLayout,
    applyPreset,
    applyStartupPreset,
    backgroundAlerts,
    runningPanes,
    setTerminalAlert,
    clearTerminalAlert,
    setTerminalRunning,
    clearTerminalInitialCommand,
    setTerminalColor,
    togglePinTerminal,
    isBroadcastInput,
    toggleBroadcastInput,
    reopenClosedTerminal,
    closedTerminalsHistory
  }
}
