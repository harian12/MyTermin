import { invoke } from '@tauri-apps/api/core'
import { enqueueWorkspaceConfigUpdate, readWorkspaceConfigCached } from '~/composables/useProjectExplorer'

// Lazy helpers so useEditorStore does not pull monaco-editor into the main startup bundle
let cachedModelMgr: typeof import('~/utils/monacoModelManager') | null = null
const runWithModelManager = (fn: (m: typeof import('~/utils/monacoModelManager')) => void) => {
  if (typeof window === 'undefined') return
  if (cachedModelMgr) {
    fn(cachedModelMgr)
    return
  }
  if (!(window as any).__MYTERMIN_MONACO_READY__) return
  void import('~/utils/monacoModelManager')
    .then((m) => {
      cachedModelMgr = m
      fn(m)
    })
    .catch(() => {})
}
const lazyDisposeMonacoModel = (filePath: string) => {
  runWithModelManager((m) => m.disposeMonacoModel(filePath))
}
const lazyUnmarkPeekedModel = (filePath: string) => {
  runWithModelManager((m) => m.unmarkPeekedModel(filePath))
}
const lazyUpdateMonacoModelContent = (filePath: string, content: string) => {
  runWithModelManager((m) => m.updateMonacoModelContent(filePath, content))
}

export interface OpenFileItem {
  id: string
  name: string
  path: string
  content: string
  originalContent: string
  isDirty: boolean
  isDiff?: boolean
  diffOriginalContent?: string
  diffRelPath?: string
  isScratchpad?: boolean
  needsLoad?: boolean
}

export type ViewportMode = 'split' | 'editor-full' | 'terminal-full'

export interface WorkstationEditorState {
  openFiles: OpenFileItem[]
  activeFileId: string | null
  secondaryFileId: string | null
  isEditorPaneSplit: boolean
  splitRatio: number
  closedTabsHistory: string[]
}

const EDITOR_SESSION_KEY = 'mytermin_editor_session_v2'

let saveSessionTimer: ReturnType<typeof setTimeout> | null = null
const saveProjectEditorSessionTimers = new Map<string, ReturnType<typeof setTimeout>>()
let notificationTimer: ReturnType<typeof setTimeout> | null = null
let scratchpadCounter = 1
let lastReloadTime = 0
const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
const fileSaveSeq = new Map<string, number>()
const inFlightOpenFiles = new Map<string, Promise<boolean>>()
const inFlightLazyLoads = new Map<string, Promise<boolean>>()
let blameTimer: ReturnType<typeof setTimeout> | null = null
let blameRequestSeq = 0
let lastBlameKey = ''
let isBlameWatcherRegistered = false
let isWsLoadWatcherRegistered = false

const normalizeWinPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')
const normalizeWinPathLower = (p: string): string => normalizeWinPath(p).toLowerCase()
const pathsEqual = (a?: string | null, b?: string | null): boolean => {
  if (!a || !b) return false
  return normalizeWinPathLower(a) === normalizeWinPathLower(b)
}
const isSameOrSubpath = (target: string, prefix: string): boolean => {
  const normT = normalizeWinPathLower(target)
  const normP = normalizeWinPathLower(prefix)
  if (!normP) return false
  return normT === normP || normT.startsWith(`${normP}/`)
}

const clearFileTimers = (fileId: string) => {
  const pending = autoSaveTimers.get(fileId)
  if (pending) {
    clearTimeout(pending)
    autoSaveTimers.delete(fileId)
  }
  fileSaveSeq.delete(fileId)
}

const LAYOUT_PREFS_STORAGE_KEY = 'mytermin_layout_prefs_v1'
let layoutPrefsInitialized = false

const normalizePrefixForRel = (p: string) =>
  p.replace(/\\/g, '/').replace(/\/+$/, '')

const formatAgentContextRef = (
  filePath: string,
  projectRoot: string,
  selection?: { startLine: number; endLine: number }
): string => {
  const normFile = filePath.replace(/\\/g, '/')
  const normRoot = normalizePrefixForRel(projectRoot || '')
  let displayPath = normFile
  if (normRoot) {
    const lowerFile = normFile.toLowerCase()
    const lowerRoot = normRoot.toLowerCase()
    if (lowerFile === lowerRoot) {
      displayPath = normFile.split('/').pop() || normFile
    } else if (lowerFile.startsWith(`${lowerRoot}/`)) {
      displayPath = normFile.slice(normRoot.length + 1)
    }
  }
  const hasSpaces = /\s/.test(displayPath)
  const quoted = hasSpaces ? `"${displayPath}"` : displayPath
  if (selection && selection.startLine > 0) {
    const start = Math.min(selection.startLine, selection.endLine)
    const end = Math.max(selection.startLine, selection.endLine)
    if (end > start) return `@${quoted}:${start}-${end} `
    return `@${quoted}:${start} `
  }
  return `@${quoted} `
}

export const useEditorStore = () => {
  const { workstations, activeWorkstationId, activeWorkstation, activeTerminalId } = useWorkspaceStore()
  const { settings, updateSettings } = useSettingsStore()
  const workstationEditors = useState<Record<string, WorkstationEditorState>>(
    'editor-workstations-map',
    () => ({})
  )

  const viewportMode = useState<ViewportMode>('workspace-viewport-mode', () => 'split')
  const splitOrientation = useState<'horizontal' | 'vertical'>('workspace-split-orientation', () => 'horizontal')
  const editorPosition = useState<'left' | 'right'>('workspace-editor-position', () => 'right')
  const editorSplitPercent = useState<number>('workspace-editor-split-percent', () => 38)
  const isWordWrap = useState<boolean>('editor-word-wrap-mode', () => true)
  const lastFocusedPane = useState<'editor' | 'terminal'>('app-last-focused-pane', () => 'terminal')
  const editorNotification = useState<string | null>('editor-notification', () => null)
  const unsavedConfirmFile = useState<OpenFileItem | null>('editor-unsaved-confirm-file', () => null)
  const targetNavigatePosition = useState<{ line: number; col: number; filePath?: string; timestamp: number } | null>(
    'editor-navigate-pos',
    () => null
  )
  const { isTauri, writePty } = useTauriPty()

  const saveLayoutPrefs = () => {
    if (typeof window === 'undefined') return
    try {
      localStorage.setItem(LAYOUT_PREFS_STORAGE_KEY, JSON.stringify({
        editorPosition: editorPosition.value,
        editorSplitPercent: editorSplitPercent.value,
        splitOrientation: splitOrientation.value
      }))
    } catch {
      // Silent
    }
  }

  const initLayoutPrefs = () => {
    if (typeof window === 'undefined' || layoutPrefsInitialized) return
    layoutPrefsInitialized = true
    try {
      const raw = localStorage.getItem(LAYOUT_PREFS_STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (parsed.editorPosition === 'left' || parsed.editorPosition === 'right') {
        editorPosition.value = parsed.editorPosition
      }
      if (typeof parsed.editorSplitPercent === 'number' && Number.isFinite(parsed.editorSplitPercent)) {
        editorSplitPercent.value = Math.min(Math.max(Math.round(parsed.editorSplitPercent), 15), 85)
      }
      if (parsed.splitOrientation === 'horizontal' || parsed.splitOrientation === 'vertical') {
        splitOrientation.value = parsed.splitOrientation
      }
    } catch {
      // Silent
    }
  }

  const swapEditorTerminal = () => {
    editorPosition.value = editorPosition.value === 'left' ? 'right' : 'left'
    saveLayoutPrefs()
  }

  const sendContextToActiveTerminal = async (
    filePath: string,
    selection?: { startLine: number; endLine: number }
  ): Promise<boolean> => {
    if (!filePath || /^scratchpad:\/\//i.test(filePath)) {
      showNotification('File draf belum memiliki path di disk', 2000)
      return false
    }
    const termId = activeTerminalId.value
    if (!termId) {
      showNotification('Tidak ada terminal aktif', 2000)
      return false
    }
    const refText = formatAgentContextRef(filePath, activeWorkstation.value?.folderPath || '', selection)
    if (viewportMode.value === 'editor-full') {
      viewportMode.value = 'split'
    }
    lastFocusedPane.value = 'terminal'
    await writePty(termId, refText)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(`terminal-action-${termId}`, { detail: 'focus' }))
    }
    showNotification(`Dikirim ke terminal: ${refText.trim()}`, 1800)
    return true
  }

  // Unified with settings.value.editorAutoSave so toolbar toggle switches 'off' <-> 'afterDelay'
  const isAutoSave = computed<boolean>({
    get: () => Boolean(settings.value.editorAutoSave && settings.value.editorAutoSave !== 'off'),
    set: (val: boolean) => {
      updateSettings({ editorAutoSave: val ? 'afterDelay' : 'off' })
      if (!val) {
        for (const t of autoSaveTimers.values()) {
          clearTimeout(t)
        }
        autoSaveTimers.clear()
      }
    }
  })

  const ensureWorkstationState = (wsId: string): WorkstationEditorState => {
    if (!workstationEditors.value[wsId]) {
      workstationEditors.value[wsId] = {
        openFiles: [],
        activeFileId: null,
        secondaryFileId: null,
        isEditorPaneSplit: false,
        splitRatio: 50,
        closedTabsHistory: []
      }
    }
    return workstationEditors.value[wsId]!
  }

  const getWorkstationRoot = (wsId: string): string => {
    return workstations.value.find(w => w.id === wsId)?.folderPath || ''
  }

  const isPathDirtyInAnyWorkstation = (filePath: string): boolean => {
    if (!filePath) return false
    for (const state of Object.values(workstationEditors.value)) {
      if (state?.openFiles?.some(f => !f.isDiff && f.isDirty && pathsEqual(f.path, filePath))) {
        return true
      }
    }
    return false
  }

  const showNotification = (message: string, durationMs = 2200) => {
    editorNotification.value = message
    if (notificationTimer) {
      clearTimeout(notificationTimer)
      notificationTimer = null
    }
    notificationTimer = setTimeout(() => {
      editorNotification.value = null
      notificationTimer = null
    }, durationMs)
  }

  const disposeModelsIfUnused = (paths: string[]) => {
    const uniquePaths = Array.from(new Set(paths.filter(Boolean)))
    if (uniquePaths.length === 0) return
    setTimeout(() => {
      for (const path of uniquePaths) {
        let stillOpen = false
        for (const wsId of Object.keys(workstationEditors.value)) {
          const ws = workstationEditors.value[wsId]
          if (ws?.openFiles?.some(f => pathsEqual(f.path, path))) {
            stillOpen = true
            break
          }
        }
        if (!stillOpen) {
          lazyDisposeMonacoModel(path)
        }
      }
    }, 50)
  }

  const ensureFileLoaded = async (file: OpenFileItem, wsId?: string): Promise<boolean> => {
    if (!file.needsLoad) return true
    const key = `${wsId || activeWorkstationId.value || 'ws-default'}|${file.id}`
    const existing = inFlightLazyLoads.get(key)
    if (existing) return existing

    const task = (async (): Promise<boolean> => {
      const filename = file.name || file.path.split(/[\\/]/).pop() || file.path
      if (!isTauri.value) {
        file.content = `// Restored file: ${filename}\n`
        file.originalContent = file.content
        file.isDirty = false
        file.needsLoad = false
        return true
      }
      try {
        const content = await invoke<string>('read_file_content', { path: file.path })
        if (!file.isDirty) {
          file.content = content
          file.originalContent = content
          file.isDirty = false
          file.needsLoad = false
          lazyUnmarkPeekedModel(file.path)
          lazyUpdateMonacoModelContent(file.path, content)
        } else {
          file.needsLoad = false
        }
        return true
      } catch (e: any) {
        showNotification(`Gagal memuat file ${filename}: ${e?.message || e}`, 2500)
        return false
      }
    })().finally(() => {
      inFlightLazyLoads.delete(key)
    })

    inFlightLazyLoads.set(key, task)
    return task
  }

  // Simpan state berkas editor ke .mytermin/workspace.json pada folder project (serialized queue)
  const saveProjectEditorSession = async (rootPath?: string, targetWsId?: string) => {
    const wsId = targetWsId || activeWorkstationId.value || 'ws-default'
    const root = rootPath || getWorkstationRoot(wsId) || activeWorkstation.value?.folderPath
    if (!root || !isTauri.value || typeof window === 'undefined') return
    if (settings.value.restoreProjectEditorSession === false) return

    const state = workstationEditors.value[wsId]
    if (!state) return

    const normRoot = normalizeWinPath(root)
    const normRootLower = normRoot.toLowerCase()

    const filesToSave = state.openFiles
      .filter((f) => !f.isDiff && !f.isScratchpad && f.path)
      .map((f) => {
        const norm = f.path.replace(/\\/g, '/')
        if (norm.toLowerCase().startsWith(`${normRootLower}/`)) {
          return norm.slice(normRoot.length + 1)
        }
        return f.path
      })

    const activeItem = state.openFiles.find((f) => f.id === state.activeFileId)
    let activePath: string | null = null
    if (activeItem && !activeItem.isScratchpad && activeItem.path) {
      const norm = activeItem.path.replace(/\\/g, '/')
      activePath = norm.toLowerCase().startsWith(`${normRootLower}/`) ? norm.slice(normRoot.length + 1) : activeItem.path
    }

    const secondaryItem = state.openFiles.find((f) => f.id === state.secondaryFileId)
    let secondaryPath: string | null = null
    if (secondaryItem && !secondaryItem.isScratchpad && secondaryItem.path) {
      const norm = secondaryItem.path.replace(/\\/g, '/')
      secondaryPath = norm.toLowerCase().startsWith(`${normRootLower}/`) ? norm.slice(normRoot.length + 1) : secondaryItem.path
    }

    const editorPayload = {
      openFiles: filesToSave,
      activePath,
      secondaryPath,
      isEditorPaneSplit: state.isEditorPaneSplit,
      splitRatio: state.splitRatio
    }

    await enqueueWorkspaceConfigUpdate(root, (existing) => ({
      ...existing,
      editor: editorPayload
    }))
  }

  // Pulihkan state berkas editor dari .mytermin/workspace.json
  const restoreProjectEditorSession = async (rootPath?: string, targetWsId?: string): Promise<boolean> => {
    const wsId = targetWsId || activeWorkstationId.value || 'ws-default'
    const root = rootPath || getWorkstationRoot(wsId) || activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) return false
    if (settings.value.restoreProjectEditorSession === false) return false

    try {
      const sep = root.includes('\\') ? '\\' : '/'
      const parsed = await readWorkspaceConfigCached(root)
      const editorData = parsed?.editor
      if (!editorData || !Array.isArray(editorData.openFiles) || editorData.openFiles.length === 0) {
        return false
      }

      const candidates = (editorData.openFiles as string[]).filter(Boolean)
      const loaded = await Promise.all(
        candidates.map(async (relOrAbs): Promise<OpenFileItem | null> => {
          const fullPath = (relOrAbs.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(relOrAbs))
            ? relOrAbs
            : `${root.replace(/[\\/]+$/, '')}${sep}${relOrAbs.replace(/^[\\/]+/, '')}`
          const filename = fullPath.split(/[\\/]/).pop() || fullPath
          try {
            const content = await invoke<string>('read_file_content', { path: fullPath })
            lazyUnmarkPeekedModel(fullPath)
            return {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: filename,
              path: fullPath,
              content,
              originalContent: content,
              isDirty: false
            }
          } catch {
            return null
          }
        })
      )
      const restoredFiles = loaded.filter((item): item is OpenFileItem => item !== null)
      if (restoredFiles.length === 0) return false

      const resolveToFull = (p: string | null) => {
        if (!p) return null
        return (p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p))
          ? p
          : `${root.replace(/[\\/]+$/, '')}${sep}${p.replace(/^[\\/]+/, '')}`
      }

      const activeFullPath = resolveToFull(editorData.activePath)
      const secondaryFullPath = resolveToFull(editorData.secondaryPath)

      const activeFound = restoredFiles.find((f) => pathsEqual(f.path, activeFullPath))
      const secondaryFound = restoredFiles.find((f) => pathsEqual(f.path, secondaryFullPath))

      // Bersihkan timer & model lama sebelum mengganti state workstation
      const prevState = workstationEditors.value[wsId]
      const oldPaths: string[] = []
      if (prevState?.openFiles) {
        for (const f of prevState.openFiles) {
          clearFileTimers(f.id)
          if (f.path) oldPaths.push(f.path)
        }
      }

      workstationEditors.value[wsId] = {
        openFiles: restoredFiles,
        activeFileId: activeFound ? activeFound.id : (restoredFiles[0]?.id || null),
        secondaryFileId: secondaryFound ? secondaryFound.id : null,
        isEditorPaneSplit: Boolean(editorData.isEditorPaneSplit),
        splitRatio: editorData.splitRatio || 50,
        closedTabsHistory: []
      }

      if (oldPaths.length > 0) {
        disposeModelsIfUnused(oldPaths)
      }

      return true
    } catch {
      return false
    }
  }

  // Save editor state to localStorage & .mytermin/workspace.json (debounced per workstation)
  const saveEditorSession = (immediate = false) => {
    if (typeof window === 'undefined') return

    const doSave = () => {
      try {
        const dataToSave: Record<string, {
          filePaths: string[]
          activePath: string | null
          secondaryPath: string | null
          isEditorPaneSplit: boolean
          splitRatio: number
        }> = {}

        for (const wsId of Object.keys(workstationEditors.value)) {
          const state = workstationEditors.value[wsId]
          if (state) {
            const activeItem = state.openFiles.find(f => f.id === state.activeFileId)
            const secondaryItem = state.openFiles.find(f => f.id === state.secondaryFileId)
            dataToSave[wsId] = {
              filePaths: state.openFiles.filter(f => !f.isDiff && !f.isScratchpad).map(f => f.path),
              activePath: (activeItem && !activeItem.isScratchpad && !activeItem.isDiff) ? activeItem.path : null,
              secondaryPath: (secondaryItem && !secondaryItem.isScratchpad && !secondaryItem.isDiff) ? secondaryItem.path : null,
              isEditorPaneSplit: state.isEditorPaneSplit,
              splitRatio: state.splitRatio
            }
          }
        }

        localStorage.setItem(EDITOR_SESSION_KEY, JSON.stringify(dataToSave))
      } catch (e) {
        console.warn('Failed to save editor session:', e)
      }
    }

    if (immediate) {
      if (saveSessionTimer) {
        clearTimeout(saveSessionTimer)
        saveSessionTimer = null
      }
      doSave()
    } else {
      if (saveSessionTimer) clearTimeout(saveSessionTimer)
      saveSessionTimer = setTimeout(doSave, 250)
    }

    // Capture wsId & rootPath BEFORE debounce so switching workstations never saves to the wrong repo
    const capturedWsId = activeWorkstationId.value || 'ws-default'
    const capturedRootPath = activeWorkstation.value?.folderPath
    if (capturedRootPath && isTauri.value) {
      const prevTimer = saveProjectEditorSessionTimers.get(capturedWsId)
      if (prevTimer) {
        clearTimeout(prevTimer)
        saveProjectEditorSessionTimers.delete(capturedWsId)
      }
      if (immediate) {
        saveProjectEditorSession(capturedRootPath, capturedWsId)
      } else {
        const timer = setTimeout(() => {
          saveProjectEditorSessionTimers.delete(capturedWsId)
          saveProjectEditorSession(capturedRootPath, capturedWsId)
        }, 500)
        saveProjectEditorSessionTimers.set(capturedWsId, timer)
      }
    }
  }

  // Restore active workstation eagerly; keep inactive workstations as lazy metadata until switched
  const initEditorSession = async () => {
    if (typeof window === 'undefined') return
    const activeWsId = activeWorkstationId.value || 'ws-default'
    const activeRoot = activeWorkstation.value?.folderPath
    let activeRestored = false

    // 1. Coba pulihkan workstation aktif dari .mytermin/workspace.json terlebih dahulu
    if (isTauri.value && settings.value.restoreProjectEditorSession !== false && activeRoot) {
      activeRestored = await restoreProjectEditorSession(activeRoot, activeWsId)
    }

    // 2. Pulihkan dari localStorage (workstation aktif jika belum ada workspace.json; lainnya lazy metadata)
    try {
      const raw = localStorage.getItem(EDITOR_SESSION_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (typeof parsed !== 'object' || !parsed) return

      for (const wsId of Object.keys(parsed)) {
        if (wsId === activeWsId && activeRestored) continue
        const entry = parsed[wsId]
        if (!entry || !Array.isArray(entry.filePaths)) continue

        const isCurrentActive = wsId === activeWsId
        let restoredFiles: OpenFileItem[]

        if (isCurrentActive) {
          restoredFiles = (
            await Promise.all(
              (entry.filePaths as string[]).filter(Boolean).map(async (filePath): Promise<OpenFileItem | null> => {
                const filename = filePath.split(/[\\/]/).pop() || filePath
                let content = ''
                if (isTauri.value) {
                  try {
                    content = await invoke<string>('read_file_content', { path: filePath })
                  } catch {
                    return null
                  }
                } else {
                  content = `// Restored file: ${filename}\n`
                }

                return {
                  id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                  name: filename,
                  path: filePath,
                  content,
                  originalContent: content,
                  isDirty: false
                }
              })
            )
          ).filter((item): item is OpenFileItem => item !== null)
        } else {
          // Lazy metadata only — content is read when the user switches to this workstation
          restoredFiles = (entry.filePaths as string[]).filter(Boolean).map((filePath): OpenFileItem => {
            const filename = filePath.split(/[\\/]/).pop() || filePath
            return {
              id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              name: filename,
              path: filePath,
              content: '',
              originalContent: '',
              isDirty: false,
              needsLoad: true
            }
          })
        }

        const activeFound = restoredFiles.find(f => pathsEqual(f.path, entry.activePath))
        const secondaryFound = restoredFiles.find(f => pathsEqual(f.path, entry.secondaryPath))

        workstationEditors.value[wsId] = {
          openFiles: restoredFiles,
          activeFileId: activeFound ? activeFound.id : (restoredFiles[0]?.id || null),
          secondaryFileId: secondaryFound ? secondaryFound.id : null,
          isEditorPaneSplit: Boolean(entry.isEditorPaneSplit),
          splitRatio: entry.splitRatio || 50,
          closedTabsHistory: []
        }
      }
    } catch (e) {
      console.warn('Failed to restore editor session:', e)
    }
  }

  const removeWorkstationEditor = (wsId: string) => {
    const pendingProjectSave = saveProjectEditorSessionTimers.get(wsId)
    if (pendingProjectSave) {
      clearTimeout(pendingProjectSave)
      saveProjectEditorSessionTimers.delete(wsId)
    }
    const state = workstationEditors.value[wsId]
    const pathsToCheck: string[] = []
    if (state?.openFiles) {
      for (const f of state.openFiles) {
        clearFileTimers(f.id)
        if (f.path) pathsToCheck.push(f.path)
      }
    }
    delete workstationEditors.value[wsId]
    if (pathsToCheck.length > 0) {
      disposeModelsIfUnused(pathsToCheck)
    }
    saveEditorSession(true)
  }

  const currentEditorState = computed<WorkstationEditorState>(() => {
    const wsId = activeWorkstationId.value || 'ws-default'
    return ensureWorkstationState(wsId)
  })

  const openFiles = computed({
    get: () => currentEditorState.value.openFiles,
    set: (val: OpenFileItem[]) => {
      currentEditorState.value.openFiles = val
      saveEditorSession()
    }
  })

  const activeFileId = computed({
    get: () => currentEditorState.value.activeFileId,
    set: (val: string | null) => {
      currentEditorState.value.activeFileId = val
      saveEditorSession()
    }
  })

  const secondaryFileId = computed({
    get: () => currentEditorState.value.secondaryFileId,
    set: (val: string | null) => {
      currentEditorState.value.secondaryFileId = val
      saveEditorSession()
    }
  })

  const isEditorPaneSplit = computed({
    get: () => currentEditorState.value.isEditorPaneSplit,
    set: (val: boolean) => {
      currentEditorState.value.isEditorPaneSplit = val
      saveEditorSession()
    }
  })

  const splitEditorRatio = computed({
    get: () => currentEditorState.value.splitRatio ?? 50,
    set: (val: number) => {
      currentEditorState.value.splitRatio = val
      saveEditorSession()
    }
  })

  const isEditorVisible = computed(() => {
    return openFiles.value.length > 0 && viewportMode.value !== 'terminal-full'
  })

  const isTerminalVisible = computed(() => {
    return openFiles.value.length === 0 || viewportMode.value !== 'editor-full'
  })

  const activeFile = computed(() => {
    return openFiles.value.find((f) => f.id === activeFileId.value) || null
  })

  const secondaryFile = computed(() => {
    if (!secondaryFileId.value) return null
    return openFiles.value.find((f) => f.id === secondaryFileId.value) || null
  })

  if (!isWsLoadWatcherRegistered) {
    isWsLoadWatcherRegistered = true
    watch(
      [activeWorkstationId, () => activeFile.value?.id, () => secondaryFile.value?.id],
      () => {
        const wsId = activeWorkstationId.value || 'ws-default'
        if (activeFile.value?.needsLoad) {
          ensureFileLoaded(activeFile.value, wsId)
        }
        if (secondaryFile.value?.needsLoad) {
          ensureFileLoaded(secondaryFile.value, wsId)
        }
      },
      { immediate: false }
    )
  }

  const toggleEditorPaneSplit = () => {
    isEditorPaneSplit.value = !isEditorPaneSplit.value
    if (isEditorPaneSplit.value) {
      const currentSecondary = openFiles.value.find(f => f.id === secondaryFileId.value)
      if (!currentSecondary || currentSecondary.isDiff) {
        const other = openFiles.value.find((f) => !f.isDiff && f.id !== activeFileId.value)
        const fallback = openFiles.value.find((f) => !f.isDiff)
        secondaryFileId.value = other ? other.id : (fallback ? fallback.id : null)
        if (!secondaryFileId.value) {
          isEditorPaneSplit.value = false
        }
      }
    }
    saveEditorSession()
  }

  const openGitDiffTab = async (filePath: string, relPath: string, headContent: string) => {
    if (!filePath) return
    const wsId = activeWorkstationId.value || 'ws-default'
    const state = ensureWorkstationState(wsId)
    const filename = filePath.split(/[\\/]/).pop() || filePath
    const diffTabId = `diff-${normalizeWinPathLower(filePath)}`

    lastFocusedPane.value = 'editor'

    const openRegular = state.openFiles.find(f => pathsEqual(f.path, filePath) && !f.isDiff)
    if (openRegular?.needsLoad) {
      await ensureFileLoaded(openRegular, wsId)
    }

    let currentContent = openRegular ? openRegular.content : ''
    if (!openRegular && isTauri.value) {
      try {
        currentContent = await invoke<string>('read_file_content', { path: filePath })
      } catch {
        currentContent = ''
      }
    }

    if (viewportMode.value === 'terminal-full') {
      viewportMode.value = 'split'
    }

    const latestState = ensureWorkstationState(wsId)
    const existing = latestState.openFiles.find(
      (f) => f.id === diffTabId || (f.isDiff && pathsEqual(f.path, filePath))
    )
    if (existing) {
      existing.diffOriginalContent = headContent
      existing.diffRelPath = relPath
      // Jangan timpa edit lokal yang belum disimpan pada tab diff
      if (!existing.isDirty) {
        existing.content = currentContent
        existing.originalContent = currentContent
      }
      if (activeWorkstationId.value === wsId) {
        latestState.activeFileId = existing.id
      }
      saveEditorSession()
      return
    }

    const newItem: OpenFileItem = {
      id: diffTabId,
      name: `${filename} (Diff)`,
      path: filePath,
      content: currentContent,
      originalContent: currentContent,
      isDirty: false,
      isDiff: true,
      diffOriginalContent: headContent,
      diffRelPath: relPath
    }

    latestState.openFiles.push(newItem)
    if (activeWorkstationId.value === wsId) {
      latestState.activeFileId = newItem.id
    }
    saveEditorSession()
  }

  const openFile = async (filePath: string): Promise<boolean> => {
    if (!filePath) return false
    const wsId = activeWorkstationId.value || 'ws-default'
    const dedupeKey = `${wsId}|${normalizeWinPathLower(filePath)}`

    const inflight = inFlightOpenFiles.get(dedupeKey)
    if (inflight) return inflight

    const task = (async (): Promise<boolean> => {
      const state = ensureWorkstationState(wsId)
      const filename = filePath.split(/[\\/]/).pop() || filePath
      const existing = state.openFiles.find((f) => !f.isDiff && pathsEqual(f.path, filePath))

      if (activeWorkstationId.value === wsId) {
        lastFocusedPane.value = 'editor'
        if (viewportMode.value === 'terminal-full') {
          viewportMode.value = 'split'
        }
      }

      if (existing) {
        if (existing.needsLoad) {
          await ensureFileLoaded(existing, wsId)
        }
        if (activeWorkstationId.value === wsId) {
          state.activeFileId = existing.id
        }
        saveEditorSession()
        return true
      }

      let content = ''
      if (isTauri.value) {
        try {
          content = await invoke<string>('read_file_content', { path: filePath })
        } catch (e: any) {
          console.error('Failed to read file:', e)
          showNotification(`Gagal membaca file: ${e}`, 3000)
          return false
        }
      } else {
        content = `// Preview file: ${filename}\n// Path: ${filePath}\n\nconsole.log('Hello from MyTermin Editor!')\n`
      }

      // Re-check after async read in case tab was opened concurrently
      const latestState = ensureWorkstationState(wsId)
      const existingAfter = latestState.openFiles.find((f) => !f.isDiff && pathsEqual(f.path, filePath))
      if (existingAfter) {
        if (activeWorkstationId.value === wsId) {
          latestState.activeFileId = existingAfter.id
        }
        saveEditorSession()
        return true
      }

      const newItem: OpenFileItem = {
        id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: filename,
        path: filePath,
        content,
        originalContent: content,
        isDirty: false
      }

      lazyUnmarkPeekedModel(filePath)
      latestState.openFiles.push(newItem)
      if (activeWorkstationId.value === wsId) {
        latestState.activeFileId = newItem.id
      }
      if (latestState.isEditorPaneSplit && !latestState.secondaryFileId) {
        latestState.secondaryFileId = newItem.id
      }

      saveEditorSession()
      return true
    })().finally(() => {
      inFlightOpenFiles.delete(dedupeKey)
    })

    inFlightOpenFiles.set(dedupeKey, task)
    return task
  }

  const openFileAtPosition = async (filePath: string, line: number, col = 1) => {
    const opened = await openFile(filePath)
    if (opened) {
      targetNavigatePosition.value = { line, col, filePath, timestamp: Date.now() }
    }
  }

  const createScratchpadFile = (initialContent = '', defaultName?: string): OpenFileItem => {
    lastFocusedPane.value = 'editor'
    if (viewportMode.value === 'terminal-full') {
      viewportMode.value = 'split'
    }

    const name = defaultName || `Draft-${scratchpadCounter++}.txt`
    const id = `scratchpad-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const newItem: OpenFileItem = {
      id,
      name,
      path: `scratchpad:///${name}`,
      content: initialContent,
      originalContent: '',
      isDirty: initialContent.length > 0,
      isScratchpad: true
    }

    openFiles.value.push(newItem)
    activeFileId.value = newItem.id

    if (isEditorPaneSplit.value && !secondaryFileId.value) {
      secondaryFileId.value = newItem.id
    }

    showNotification(`File draf ${name} dibuat (tanpa disimpan)`, 2000)

    return newItem
  }

  // Auto-reload non-dirty files from disk if modified externally
  const reloadOpenFilesFromDisk = async (force = false) => {
    if (!isTauri.value || openFiles.value.length === 0) return
    const now = Date.now()
    if (!force && now - lastReloadTime < 800) return
    lastReloadTime = now

    try {
      const candidates = openFiles.value.filter(
        f => !f.isDirty && !f.isDiff && !f.isScratchpad && !f.needsLoad && f.path
      )
      if (candidates.length === 0) return

      let anyUpdated = false
      await Promise.all(
        candidates.map(async (file) => {
          const prevContent = file.content
          try {
            const diskContent = await invoke<string>('read_file_content', { path: file.path })
            if (!file.isDirty && file.content === prevContent && diskContent !== file.content) {
              file.content = diskContent
              file.originalContent = diskContent
              lazyUpdateMonacoModelContent(file.path, diskContent)
              anyUpdated = true
            }
          } catch {
            // File might have been deleted or inaccessible
          }
        })
      )
      if (anyUpdated) {
        showNotification('File disinkronkan dengan disk', 1800)
      }
    } catch {
      // Silent
    }
  }

  // Reload single file from disk hanya jika tab sedang terbuka dan bersih (tidak dirty)
  const reloadFileIfClean = async (filePath: string): Promise<boolean> => {
    if (!isTauri.value || !filePath) return false
    const matching = openFiles.value.filter(
      f => !f.isDirty && !f.isDiff && !f.isScratchpad && !f.needsLoad && pathsEqual(f.path, filePath)
    )
    if (matching.length === 0) return false
    try {
      const diskContent = await invoke<string>('read_file_content', { path: filePath })
      let updated = false
      for (const file of matching) {
        if (!file.isDirty && diskContent !== file.content) {
          file.content = diskContent
          file.originalContent = diskContent
          lazyUpdateMonacoModelContent(file.path, diskContent)
          updated = true
        }
      }
      return updated
    } catch {
      return false
    }
  }

  // Reload hanya file yang sedang aktif jika bersih (dipakai saat pindah tab)
  const reloadActiveFileFromDisk = async (): Promise<boolean> => {
    const file = activeFile.value
    if (!file || file.isDirty || file.isDiff || file.isScratchpad || file.needsLoad || !file.path) {
      return false
    }
    return reloadFileIfClean(file.path)
  }

  // Muat ulang file tertentu dari disk (dengan opsi konfirmasi jika isDirty)
  const reloadFile = async (fileId?: string, force = false) => {
    const targetId = fileId || activeFileId.value
    const file = openFiles.value.find((f) => f.id === targetId)
    if (!file || !file.path || file.isDiff || file.isScratchpad) return

    if (file.needsLoad) {
      await ensureFileLoaded(file, activeWorkstationId.value || 'ws-default')
      return
    }

    if (file.isDirty && !force) {
      const { showAppConfirm } = useAppDialog()
      const ok = await showAppConfirm(
        `File "${file.name}" memiliki perubahan lokal yang belum disimpan. Muat ulang dari disk dan buang perubahan lokal?`,
        'Muat Ulang dari Disk',
        'warning',
        'Muat Ulang'
      )
      if (!ok) return
    }

    const contentBeforeRead = file.content
    try {
      const diskContent = await invoke<string>('read_file_content', { path: file.path })
      if (!force && file.isDirty && file.content !== contentBeforeRead) {
        return
      }
      file.content = diskContent
      file.originalContent = diskContent
      file.isDirty = false
      lazyUpdateMonacoModelContent(file.path, diskContent)
      showNotification(`${file.name} dimuat ulang dari disk`, 2000)
    } catch (e: any) {
      showNotification(`Gagal memuat ulang: ${e?.message || e}`, 2500)
    }
  }

  const syncCompanionTabsAfterSave = (state: WorkstationEditorState, savedFile: OpenFileItem, savedContent: string) => {
    for (const other of state.openFiles) {
      if (other.id === savedFile.id || other.isScratchpad || !pathsEqual(other.path, savedFile.path)) continue
      if (savedFile.isDiff && !other.isDiff) {
        if (!other.isDirty || other.content === savedContent) {
          other.content = savedContent
          other.originalContent = savedContent
          other.isDirty = false
          lazyUpdateMonacoModelContent(other.path, savedContent)
        }
      } else if (!savedFile.isDiff && other.isDiff) {
        if (!other.isDirty || other.content === savedContent) {
          other.content = savedContent
          other.originalContent = savedContent
          other.isDirty = false
        }
      }
    }
  }

  const saveFile = async (fileId?: string, wsId?: string, skipGitRefresh = false): Promise<boolean> => {
    const resolvedWsId = wsId || activeWorkstationId.value || 'ws-default'
    const state = workstationEditors.value[resolvedWsId]
    if (!state) return false

    const targetId = fileId || state.activeFileId
    const file = state.openFiles.find((f) => f.id === targetId)
    if (!file || file.needsLoad) return false

    const pendingTimer = autoSaveTimers.get(file.id)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      autoSaveTimers.delete(file.id)
    }

    if (file.isScratchpad) {
      const { showAppPrompt } = useAppDialog()
      const root = getWorkstationRoot(resolvedWsId) || activeWorkstation.value?.folderPath || ''
      const promptName = await showAppPrompt(
        'Simpan draf sebagai file permanen (nama file):',
        file.name,
        'nama-file.ts',
        'Simpan Draf ke Berkas',
        'Simpan'
      )
      if (!promptName || !promptName.trim()) return false
      const trimmedName = promptName.trim()
      const isAbs = trimmedName.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmedName)
      const sep = root.includes('/') ? '/' : '\\'
      const targetPath = isAbs
        ? trimmedName
        : (root ? `${root.replace(/[\\/]+$/, '')}${sep}${trimmedName.replace(/^[\\/]+/, '')}` : trimmedName)
      const baseName = targetPath.split(/[\\/]/).pop() || targetPath
      const savedContent = file.content
      if (isTauri.value) {
        try {
          await invoke('save_file_content', { path: targetPath, content: savedContent })
        } catch (e: any) {
          showNotification(`Gagal menyimpan: ${e}`, 3000)
          return false
        }
      }
      const oldScratchPath = file.path
      file.path = targetPath
      file.name = baseName
      file.isScratchpad = false
      file.originalContent = savedContent
      file.isDirty = file.content !== savedContent
      lazyUnmarkPeekedModel(targetPath)
      if (oldScratchPath && oldScratchPath !== targetPath) {
        lazyDisposeMonacoModel(oldScratchPath)
      }
      showNotification(`${file.name} disimpan ke disk!`, 2000)
      saveEditorSession()
      return true
    }

    const savedContent = file.content
    const seq = (fileSaveSeq.get(file.id) || 0) + 1
    fileSaveSeq.set(file.id, seq)

    if (isTauri.value) {
      try {
        await invoke('save_file_content', { path: file.path, content: savedContent })
        if (fileSaveSeq.get(file.id) === seq) {
          file.originalContent = savedContent
          file.isDirty = file.content !== savedContent
          syncCompanionTabsAfterSave(state, file, savedContent)
        }
        if (!skipGitRefresh) {
          showNotification(`${file.name} disimpan!`, 2000)
          const { refreshGitStatus } = useProjectExplorer()
          await refreshGitStatus()
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mytermin-file-saved', { detail: { path: file.path, gitRefreshed: true } }))
          }
        }
        saveEditorSession()
        return true
      } catch (e: any) {
        console.error('Failed to save file:', e)
        showNotification(`Gagal menyimpan file: ${e}`, 3000)
        return false
      }
    } else {
      if (fileSaveSeq.get(file.id) === seq) {
        file.originalContent = savedContent
        file.isDirty = file.content !== savedContent
        syncCompanionTabsAfterSave(state, file, savedContent)
      }
      if (!skipGitRefresh) {
        showNotification(`${file.name} disimpan!`, 2000)
      }
      saveEditorSession()
      return true
    }
  }

  const saveAll = async () => {
    const wsId = activeWorkstationId.value || 'ws-default'
    const state = workstationEditors.value[wsId]
    if (!state) return
    const dirtyFiles = state.openFiles.filter((f) => f.isDirty && !f.needsLoad)
    if (dirtyFiles.length === 0) return

    let succeeded = 0
    for (const f of dirtyFiles) {
      const ok = await saveFile(f.id, wsId, true)
      if (ok) succeeded++
    }
    if (succeeded > 0) {
      const { refreshGitStatus } = useProjectExplorer()
      await refreshGitStatus()
    }
    if (succeeded === dirtyFiles.length) {
      showNotification(`Semua file (${succeeded}) disimpan!`, 2000)
    } else {
      showNotification(`${succeeded} dari ${dirtyFiles.length} file berhasil disimpan`, 2500)
    }
  }

  const handleFocusLoss = async () => {
    if (settings.value.editorAutoSave === 'onFocusChange') {
      const wsId = activeWorkstationId.value || 'ws-default'
      const state = workstationEditors.value[wsId]
      if (!state) return
      const dirtyFiles = state.openFiles.filter((f) => f.isDirty && !f.isScratchpad && !f.isDiff && !f.needsLoad)
      for (const f of dirtyFiles) {
        await saveFile(f.id, wsId, dirtyFiles.length > 1)
      }
      if (dirtyFiles.length > 1) {
        const { refreshGitStatus } = useProjectExplorer()
        await refreshGitStatus()
      }
    }
  }

  const updateContent = (fileId: string, newContent: string) => {
    const wsId = activeWorkstationId.value || 'ws-default'
    const state = ensureWorkstationState(wsId)
    const file = state.openFiles.find((f) => f.id === fileId)
    if (!file || file.needsLoad) return

    file.content = newContent
    file.isDirty = file.content !== file.originalContent

    const mode = settings.value.editorAutoSave ?? 'off'
    if (mode === 'afterDelay' && file.isDirty && !file.isScratchpad && !file.isDiff) {
      const existingTimer = autoSaveTimers.get(fileId)
      if (existingTimer) {
        clearTimeout(existingTimer)
      }
      const delay = settings.value.editorAutoSaveDelay || 1500
      const t = setTimeout(() => {
        autoSaveTimers.delete(fileId)
        saveFile(fileId, wsId)
      }, delay)
      autoSaveTimers.set(fileId, t)
    }
  }

  const performClose = (fileId: string) => {
    clearFileTimers(fileId)

    const idx = openFiles.value.findIndex((f) => f.id === fileId)
    if (idx !== -1) {
      const closedFile = openFiles.value[idx]
      if (closedFile && !closedFile.isDiff && !closedFile.isScratchpad) {
        currentEditorState.value.closedTabsHistory.push(closedFile.path)
        if (currentEditorState.value.closedTabsHistory.length > 20) {
          currentEditorState.value.closedTabsHistory.shift()
        }
      }

      openFiles.value.splice(idx, 1)
      if (openFiles.value.length === 0) {
        activeFileId.value = null
        secondaryFileId.value = null
        isEditorPaneSplit.value = false
      } else if (activeFileId.value === fileId) {
        const nextIdx = Math.min(idx, openFiles.value.length - 1)
        const nextFile = openFiles.value[nextIdx]
        if (nextFile) activeFileId.value = nextFile.id
      }
      if (secondaryFileId.value === fileId) {
        const fallback = openFiles.value.find(f => !f.isDiff && f.id !== activeFileId.value)
          || openFiles.value.find(f => !f.isDiff)
        secondaryFileId.value = fallback ? fallback.id : null
        if (!secondaryFileId.value) isEditorPaneSplit.value = false
      }

      if (closedFile?.path) {
        disposeModelsIfUnused([closedFile.path])
      }
    }
    saveEditorSession()
  }

  const closeFile = async (fileId: string, force = false) => {
    const file = openFiles.value.find((f) => f.id === fileId)
    if (!file) return

    const autoSaveMode = settings.value.editorAutoSave ?? 'off'
    const autoSaveEnabled = autoSaveMode !== 'off'

    if (file.isDirty && !force) {
      if (file.isScratchpad) {
        unsavedConfirmFile.value = file
        return
      }
      if (autoSaveEnabled && !file.isDiff) {
        const saved = await saveFile(fileId)
        if (saved) {
          performClose(fileId)
        } else {
          unsavedConfirmFile.value = file
        }
        return
      }
      unsavedConfirmFile.value = file
      return
    }

    performClose(fileId)
  }

  const closeFilesMatching = (pathPrefix: string) => {
    if (!pathPrefix) return
    const closedPaths: string[] = []

    for (const state of Object.values(workstationEditors.value)) {
      const toRemove = state.openFiles.filter(f => !f.isScratchpad && f.path && isSameOrSubpath(f.path, pathPrefix))
      if (toRemove.length === 0) continue

      const removeIds = new Set(toRemove.map(f => f.id))
      for (const f of toRemove) {
        clearFileTimers(f.id)
        closedPaths.push(f.path)
      }

      state.openFiles = state.openFiles.filter(f => !removeIds.has(f.id))
      if (state.openFiles.length === 0) {
        state.activeFileId = null
        state.secondaryFileId = null
        state.isEditorPaneSplit = false
      } else {
        if (state.activeFileId && removeIds.has(state.activeFileId)) {
          state.activeFileId = state.openFiles[0]?.id || null
        }
        if (state.secondaryFileId && removeIds.has(state.secondaryFileId)) {
          const fallback = state.openFiles.find(f => !f.isDiff && f.id !== state.activeFileId)
            || state.openFiles.find(f => !f.isDiff)
          state.secondaryFileId = fallback ? fallback.id : null
          if (!state.secondaryFileId) state.isEditorPaneSplit = false
        }
      }
    }

    if (closedPaths.length > 0) {
      disposeModelsIfUnused(closedPaths)
      saveEditorSession(true)
    }
  }

  const reopenClosedTab = async () => {
    const history = currentEditorState.value.closedTabsHistory
    if (history && history.length > 0) {
      const lastPath = history.pop()
      if (lastPath) {
        await openFile(lastPath)
      }
    }
  }

  const discardAndClose = () => {
    if (unsavedConfirmFile.value) {
      performClose(unsavedConfirmFile.value.id)
      unsavedConfirmFile.value = null
    }
  }

  const saveAndClose = async () => {
    if (!unsavedConfirmFile.value) return
    const id = unsavedConfirmFile.value.id
    const saved = await saveFile(id)
    if (saved) {
      performClose(id)
      unsavedConfirmFile.value = null
    }
  }

  const confirmCloseDirtyTabs = async (tabs: OpenFileItem[], actionTitle: string): Promise<boolean> => {
    const dirtyTabs = tabs.filter(f => f.isDirty)
    if (dirtyTabs.length === 0) return true
    const { showAppConfirm } = useAppDialog()
    const names = dirtyTabs.slice(0, 3).map(f => f.name).join(', ')
    const extra = dirtyTabs.length > 3 ? ` dan ${dirtyTabs.length - 3} lainnya` : ''
    return await showAppConfirm(
      `${dirtyTabs.length} tab memiliki perubahan yang belum disimpan (${names}${extra}). Tutup dan buang perubahan?`,
      actionTitle,
      'warning',
      'Tutup Tanpa Simpan'
    )
  }

  const closeOtherTabs = async (keepFileId: string) => {
    const toClose = openFiles.value.filter((f) => f.id !== keepFileId)
    if (toClose.length === 0) return
    const ok = await confirmCloseDirtyTabs(toClose, 'Tutup Tab Lainnya')
    if (!ok) return
    for (const f of toClose) {
      performClose(f.id)
    }
    activeFileId.value = keepFileId
    secondaryFileId.value = null
    isEditorPaneSplit.value = false
    saveEditorSession(true)
  }

  const closeTabsToTheRight = async (targetFileId: string) => {
    const idx = openFiles.value.findIndex(f => f.id === targetFileId)
    if (idx === -1) return
    const toClose = openFiles.value.slice(idx + 1)
    if (toClose.length === 0) return
    const ok = await confirmCloseDirtyTabs(toClose, 'Tutup Tab ke Kanan')
    if (!ok) return
    for (const f of toClose) {
      performClose(f.id)
    }
    saveEditorSession(true)
  }

  const closeAllTabs = async () => {
    const toClose = [...openFiles.value]
    if (toClose.length === 0) return
    const ok = await confirmCloseDirtyTabs(toClose, 'Tutup Semua Tab')
    if (!ok) return

    const closedPaths: string[] = []
    for (const f of toClose) {
      clearFileTimers(f.id)
      if (f.path) closedPaths.push(f.path)
    }

    openFiles.value = []
    activeFileId.value = null
    secondaryFileId.value = null
    isEditorPaneSplit.value = false
    disposeModelsIfUnused(closedPaths)
    saveEditorSession(true)
  }

  const closeActiveFile = () => {
    if (activeFileId.value) {
      closeFile(activeFileId.value)
    }
  }

  const nextFileTab = () => {
    lastFocusedPane.value = 'editor'
    if (openFiles.value.length <= 1) return
    const curIdx = openFiles.value.findIndex(f => f.id === activeFileId.value)
    const nextIdx = (curIdx + 1) % openFiles.value.length
    const nextFile = openFiles.value[nextIdx]
    if (nextFile) activeFileId.value = nextFile.id
  }

  const prevFileTab = () => {
    lastFocusedPane.value = 'editor'
    if (openFiles.value.length <= 1) return
    const curIdx = openFiles.value.findIndex(f => f.id === activeFileId.value)
    const prevIdx = (curIdx - 1 + openFiles.value.length) % openFiles.value.length
    const prevFile = openFiles.value[prevIdx]
    if (prevFile) activeFileId.value = prevFile.id
  }

  const editorCursorPos = useState('editor-cursor-pos', () => ({ line: 1, column: 1 }))

  const moveFileTab = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return
    const files = [...openFiles.value]
    if (fromIndex >= files.length || toIndex >= files.length) return
    const [moved] = files.splice(fromIndex, 1)
    if (moved) {
      files.splice(toIndex, 0, moved)
      openFiles.value = files
    }
  }

  const activeLineBlame = useState<{ commit: string; author: string; date: string; summary: string } | null>(
    'editor-active-line-blame',
    () => null
  )

  const fetchLineBlame = () => {
    if (blameTimer) clearTimeout(blameTimer)
    const seq = ++blameRequestSeq
    blameTimer = setTimeout(async () => {
      if (seq !== blameRequestSeq) return
      const { gitBranch } = useProjectExplorer()
      const current = activeFile.value
      const repoPath = activeWorkstation.value?.folderPath
      const filePath = current?.path
      const line = editorCursorPos.value.line
      if (
        !isTauri.value ||
        !isEditorVisible.value ||
        !current ||
        current.isDiff ||
        current.isScratchpad ||
        current.isDirty ||
        current.needsLoad ||
        !gitBranch.value ||
        !repoPath ||
        !filePath ||
        !isSameOrSubpath(filePath, repoPath) ||
        line < 1
      ) {
        lastBlameKey = ''
        activeLineBlame.value = null
        return
      }
      const blameKey = `${normalizeWinPathLower(repoPath)}|${normalizeWinPathLower(filePath)}|${line}`
      if (blameKey === lastBlameKey) return
      lastBlameKey = blameKey
      try {
        const blame = await invoke<{ commit: string; author: string; date: string; summary: string } | null>(
          'git_blame_line',
          { repoPath, filePath, line }
        )
        if (seq === blameRequestSeq) {
          activeLineBlame.value = blame
        }
      } catch {
        if (seq === blameRequestSeq) {
          lastBlameKey = ''
          activeLineBlame.value = null
        }
      }
    }, 400)
  }

  if (!isBlameWatcherRegistered) {
    isBlameWatcherRegistered = true
    const { gitBranch } = useProjectExplorer()
    watch([() => editorCursorPos.value.line, activeFileId, () => activeFile.value?.isDirty, gitBranch], () => {
      fetchLineBlame()
    })
  }

  const updateFilePath = (oldPath: string, newPath: string) => {
    const normOld = normalizeWinPath(oldPath)
    const normOldLower = normOld.toLowerCase()
    const oldPathsToDispose = new Set<string>([oldPath])
    let anyChanged = false

    for (const [wsId, state] of Object.entries(workstationEditors.value)) {
      const wsRootRaw = getWorkstationRoot(wsId)
      const wsRoot = wsRootRaw ? normalizeWinPath(wsRootRaw) : ''
      const wsRootLower = wsRoot.toLowerCase()

      for (const f of state.openFiles) {
        if (!f.path || f.isScratchpad) continue
        const normF = f.path.replace(/\\/g, '/')
        const normFLower = normF.toLowerCase()
        let updatedPath: string | null = null

        if (normFLower === normOldLower) {
          updatedPath = newPath
        } else if (normFLower.startsWith(`${normOldLower}/`)) {
          const sub = normF.slice(normOld.length)
          const sep = newPath.includes('/') ? '/' : '\\'
          updatedPath = `${newPath.replace(/[\\/]+$/, '')}${sep}${sub.replace(/^\//, '').replace(/\//g, sep)}`
        }

        if (updatedPath) {
          oldPathsToDispose.add(f.path)
          const oldId = f.id
          f.path = updatedPath
          const baseName = updatedPath.split(/[\\/]/).pop() || updatedPath
          f.name = f.isDiff ? `${baseName} (Diff)` : baseName
          if (f.isDiff) {
            const newDiffId = `diff-${normalizeWinPathLower(updatedPath)}`
            if (newDiffId !== oldId) {
              const pending = autoSaveTimers.get(oldId)
              if (pending) {
                autoSaveTimers.delete(oldId)
                autoSaveTimers.set(newDiffId, pending)
              }
              const seq = fileSaveSeq.get(oldId)
              if (seq !== undefined) {
                fileSaveSeq.delete(oldId)
                fileSaveSeq.set(newDiffId, seq)
              }
              f.id = newDiffId
              if (state.activeFileId === oldId) state.activeFileId = newDiffId
              if (state.secondaryFileId === oldId) state.secondaryFileId = newDiffId
            }
            const normUpdated = updatedPath.replace(/\\/g, '/')
            f.diffRelPath = (wsRoot && normUpdated.toLowerCase().startsWith(`${wsRootLower}/`))
              ? normUpdated.slice(wsRoot.length + 1)
              : baseName
          }
          anyChanged = true
        }
      }
    }

    for (const p of oldPathsToDispose) {
      lazyDisposeMonacoModel(p)
    }
    if (anyChanged) {
      saveEditorSession()
    }
  }

  const copyRelativePath = async (filePath: string) => {
    const root = normalizeWinPath(activeWorkstation.value?.folderPath || '')
    const norm = filePath.replace(/\\/g, '/')
    const rel = (root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`))
      ? norm.substring(root.length + 1)
      : filePath
    try {
      await navigator.clipboard.writeText(rel)
      showNotification(`Disalin: ${rel}`, 2000)
    } catch (e) {
      console.warn('Gagal menyalin path ke clipboard:', e)
      showNotification('Gagal menyalin path ke clipboard', 2500)
    }
  }

  return {
    openFiles,
    activeFileId,
    secondaryFileId,
    activeFile,
    secondaryFile,
    isEditorPaneSplit,
    splitEditorRatio,
    viewportMode,
    splitOrientation,
    editorPosition,
    editorSplitPercent,
    initLayoutPrefs,
    saveLayoutPrefs,
    swapEditorTerminal,
    sendContextToActiveTerminal,
    isAutoSave,
    isWordWrap,
    lastFocusedPane,
    isEditorVisible,
    isTerminalVisible,
    editorNotification,
    unsavedConfirmFile,
    targetNavigatePosition,
    showNotification,
    initEditorSession,
    saveEditorSession,
    saveProjectEditorSession,
    restoreProjectEditorSession,
    removeWorkstationEditor,
    isPathDirtyInAnyWorkstation,
    reloadOpenFilesFromDisk,
    reloadActiveFileFromDisk,
    reloadFileIfClean,
    reloadFile,
    openFile,
    createScratchpadFile,
    openGitDiffTab,
    openFileAtPosition,
    saveFile,
    saveAll,
    handleFocusLoss,
    updateContent,
    toggleEditorPaneSplit,
    closeFile,
    closeFilesMatching,
    reopenClosedTab,
    discardAndClose,
    saveAndClose,
    closeOtherTabs,
    closeTabsToTheRight,
    closeAllTabs,
    closeActiveFile,
    nextFileTab,
    prevFileTab,
    moveFileTab,
    editorCursorPos,
    activeLineBlame,
    copyRelativePath,
    updateFilePath
  }
}
