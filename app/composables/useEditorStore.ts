import { disposeMonacoModel, updateMonacoModelContent } from '~/utils/monacoModelManager'
import { enqueueWorkspaceConfigUpdate } from '~/composables/useProjectExplorer'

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
let saveProjectEditorSessionTimer: ReturnType<typeof setTimeout> | null = null
let notificationTimer: ReturnType<typeof setTimeout> | null = null
let scratchpadCounter = 1
let lastReloadTime = 0
const autoSaveTimers = new Map<string, ReturnType<typeof setTimeout>>()
let blameTimer: ReturnType<typeof setTimeout> | null = null
let blameRequestSeq = 0
let isBlameWatcherRegistered = false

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

export const useEditorStore = () => {
  const { activeWorkstationId, activeWorkstation } = useWorkspaceStore()
  const workstationEditors = useState<Record<string, WorkstationEditorState>>(
    'editor-workstations-map',
    () => ({})
  )

  const viewportMode = useState<ViewportMode>('workspace-viewport-mode', () => 'split')
  const splitOrientation = useState<'horizontal' | 'vertical'>('workspace-split-orientation', () => 'horizontal')
  const isAutoSave = useState<boolean>('editor-auto-save-mode', () => false)
  const isWordWrap = useState<boolean>('editor-word-wrap-mode', () => true)
  const lastFocusedPane = useState<'editor' | 'terminal'>('app-last-focused-pane', () => 'editor')
  const editorNotification = useState<string | null>('editor-notification', () => null)
  const unsavedConfirmFile = useState<OpenFileItem | null>('editor-unsaved-confirm-file', () => null)
  const targetNavigatePosition = useState<{ line: number; col: number; filePath?: string; timestamp: number } | null>(
    'editor-navigate-pos',
    () => null
  )
  const { isTauri } = useTauriPty()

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

  // Simpan state berkas editor ke .mytermin/workspace.json pada folder project (serialized queue)
  const saveProjectEditorSession = async (rootPath?: string) => {
    const root = rootPath || activeWorkstation.value?.folderPath
    if (!root || !isTauri.value || typeof window === 'undefined') return
    const { settings } = useSettingsStore()
    if (settings.value.restoreProjectEditorSession === false) return

    const wsId = activeWorkstationId.value || 'ws-default'
    const state = workstationEditors.value[wsId]
    if (!state) return

    const normRoot = normalizeWinPath(root)
    const normRootLower = normRoot.toLowerCase()

    // Filter berkas reguler (kecualikan diff & scratchpad)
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
    const root = rootPath || activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) return false
    const { settings } = useSettingsStore()
    if (settings.value.restoreProjectEditorSession === false) return false

    const wsId = targetWsId || activeWorkstationId.value || 'ws-default'

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const configPath = `${root.replace(/[\\/]+$/, '')}\\.mytermin\\workspace.json`
      const raw = await invoke<string>('read_file_content', { path: configPath })
      const parsed = JSON.parse(raw)
      const editorData = parsed?.editor
      if (!editorData || !Array.isArray(editorData.openFiles) || editorData.openFiles.length === 0) {
        return false
      }

      const sep = root.includes('\\') ? '\\' : '/'
      const candidates = (editorData.openFiles as string[]).filter(Boolean)
      const loaded = await Promise.all(
        candidates.map(async (relOrAbs): Promise<OpenFileItem | null> => {
          const fullPath = (relOrAbs.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(relOrAbs))
            ? relOrAbs
            : `${root.replace(/[\\/]+$/, '')}${sep}${relOrAbs.replace(/^[\\/]+/, '')}`
          const filename = fullPath.split(/[\\/]/).pop() || fullPath
          try {
            const content = await invoke<string>('read_file_content', { path: fullPath })
            return {
              id: `file-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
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

      workstationEditors.value[wsId] = {
        openFiles: restoredFiles,
        activeFileId: activeFound ? activeFound.id : (restoredFiles[0]?.id || null),
        secondaryFileId: secondaryFound ? secondaryFound.id : null,
        isEditorPaneSplit: Boolean(editorData.isEditorPaneSplit),
        splitRatio: editorData.splitRatio || 50,
        closedTabsHistory: []
      }

      return true
    } catch {
      return false
    }
  }

  // Save editor state to localStorage & .mytermin/workspace.json (debounced agar tidak blocking saat buka/tutup tab cepat)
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
              activePath: (activeItem && !activeItem.isScratchpad) ? activeItem.path : null,
              secondaryPath: (secondaryItem && !secondaryItem.isScratchpad) ? secondaryItem.path : null,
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

    // Simpan juga ke file project .mytermin/workspace.json
    const rootPath = activeWorkstation.value?.folderPath
    if (rootPath && isTauri.value) {
      if (saveProjectEditorSessionTimer) clearTimeout(saveProjectEditorSessionTimer)
      if (immediate) {
        saveProjectEditorSession(rootPath)
      } else {
        saveProjectEditorSessionTimer = setTimeout(() => {
          saveProjectEditorSession(rootPath)
        }, 500)
      }
    }
  }

  // Restore editor state from .mytermin/workspace.json or localStorage on startup
  const initEditorSession = async () => {
    if (typeof window === 'undefined') return
    const { settings } = useSettingsStore()

    // 1. Coba pulihkan dari file .mytermin/workspace.json project terlebih dahulu
    if (isTauri.value && settings.value.restoreProjectEditorSession !== false) {
      const root = activeWorkstation.value?.folderPath
      if (root) {
        const restored = await restoreProjectEditorSession(root)
        if (restored) return
      }
    }

    // 2. Fallback: pulihkan dari localStorage jika belum ada file project
    try {
      const raw = localStorage.getItem(EDITOR_SESSION_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw)
      if (typeof parsed !== 'object') return

      for (const wsId of Object.keys(parsed)) {
        const entry = parsed[wsId]
        if (!entry || !Array.isArray(entry.filePaths)) continue

        const restoredFiles = (
          await Promise.all(
            (entry.filePaths as string[]).map(async (filePath): Promise<OpenFileItem | null> => {
              const filename = filePath.split(/[\\/]/).pop() || filePath
              let content = ''
              if (isTauri.value) {
                try {
                  const { invoke } = await import('@tauri-apps/api/core')
                  content = await invoke<string>('read_file_content', { path: filePath })
                } catch {
                  return null
                }
              } else {
                content = `// Restored file: ${filename}\n`
              }

              return {
                id: `file-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
                name: filename,
                path: filePath,
                content,
                originalContent: content,
                isDirty: false
              }
            })
          )
        ).filter((item): item is OpenFileItem => item !== null)

        const activeFound = restoredFiles.find(f => pathsEqual(f.path, entry.activePath))
        const secondaryFound = restoredFiles.find(f => pathsEqual(f.path, entry.secondaryPath))

        workstationEditors.value[wsId] = {
          openFiles: restoredFiles,
          activeFileId: activeFound ? activeFound.id : (restoredFiles[0]?.id || null),
          secondaryFileId: secondaryFound ? secondaryFound.id : null,
          isEditorPaneSplit: entry.isEditorPaneSplit || false,
          splitRatio: entry.splitRatio || 50,
          closedTabsHistory: []
        }
      }
    } catch (e) {
      console.warn('Failed to restore editor session:', e)
    }
  }

  const removeWorkstationEditor = (wsId: string) => {
    const state = workstationEditors.value[wsId]
    if (state?.openFiles) {
      for (const f of state.openFiles) {
        if (f.path) {
          disposeMonacoModel(f.path)
        }
      }
    }
    delete workstationEditors.value[wsId]
    saveEditorSession(true)
  }

  const currentEditorState = computed<WorkstationEditorState>(() => {
    const wsId = activeWorkstationId.value || 'ws-default'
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
    return workstationEditors.value[wsId]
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

  const toggleEditorPaneSplit = () => {
    isEditorPaneSplit.value = !isEditorPaneSplit.value
    if (isEditorPaneSplit.value) {
      if (!secondaryFileId.value) {
        const other = openFiles.value.find((f) => f.id !== activeFileId.value)
        secondaryFileId.value = other ? other.id : activeFileId.value
      }
    }
    saveEditorSession()
  }

  const openGitDiffTab = async (filePath: string, relPath: string, headContent: string) => {
    if (!filePath) return
    const filename = filePath.split(/[\\/]/).pop() || filePath
    const diffTabId = `diff-${filePath}`

    lastFocusedPane.value = 'editor'

    // Cek apakah file sedang dibuka di tab editor reguler
    const openRegular = openFiles.value.find(f => pathsEqual(f.path, filePath) && !f.isDiff)
    let currentContent = openRegular ? openRegular.content : ''

    if (!currentContent && isTauri.value) {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        currentContent = await invoke<string>('read_file_content', { path: filePath })
      } catch (e: any) {
        currentContent = ''
      }
    }

    if (viewportMode.value === 'terminal-full') {
      viewportMode.value = 'split'
    }

    const existing = openFiles.value.find((f) => f.id === diffTabId)
    if (existing) {
      existing.diffOriginalContent = headContent
      existing.content = currentContent
      existing.originalContent = currentContent
      existing.diffRelPath = relPath
      activeFileId.value = existing.id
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

    openFiles.value.push(newItem)
    activeFileId.value = newItem.id
  }

  const openFileAtPosition = async (filePath: string, line: number, col = 1) => {
    await openFile(filePath)
    targetNavigatePosition.value = { line, col, filePath, timestamp: Date.now() }
  }

  const openFile = async (filePath: string) => {
    if (!filePath) return
    const filename = filePath.split(/[\\/]/).pop() || filePath
    const existing = openFiles.value.find((f) => !f.isDiff && pathsEqual(f.path, filePath))

    // Membuka file dari terminal (atau dari mana pun) harus memindahkan fokus
    // pane ke editor — kalau tidak, shortcut seperti Ctrl+W akan tetap
    // menyasar terminal padahal yang baru saja diklik adalah file.
    lastFocusedPane.value = 'editor'

    if (viewportMode.value === 'terminal-full') {
      viewportMode.value = 'split'
    }

    if (existing) {
      activeFileId.value = existing.id
      return
    }

    let content = ''
    if (isTauri.value) {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        content = await invoke<string>('read_file_content', { path: filePath })
      } catch (e: any) {
        console.error('Failed to read file:', e)
        showNotification(`Gagal membaca file: ${e}`, 3000)
        return
      }
    } else {
      content = `// Preview file: ${filename}\n// Path: ${filePath}\n\nconsole.log('Hello from MyTermin Editor!')\n`
    }

    const newItem: OpenFileItem = {
      id: `file-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      name: filename,
      path: filePath,
      content,
      originalContent: content,
      isDirty: false
    }

    openFiles.value.push(newItem)
    activeFileId.value = newItem.id

    if (isEditorPaneSplit.value && !secondaryFileId.value) {
      secondaryFileId.value = newItem.id
    }

    saveEditorSession()
  }

  const createScratchpadFile = (initialContent = '', defaultName?: string): OpenFileItem => {
    lastFocusedPane.value = 'editor'
    if (viewportMode.value === 'terminal-full') {
      viewportMode.value = 'split'
    }

    const name = defaultName || `Draft-${scratchpadCounter++}.txt`
    const id = `scratchpad-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`
    const newItem: OpenFileItem = {
      id,
      name,
      path: `scratchpad://${name}`,
      content: initialContent,
      originalContent: '',
      isDirty: false,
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
      const { invoke } = await import('@tauri-apps/api/core')
      const candidates = openFiles.value.filter(
        f => !f.isDirty && !f.isDiff && !f.isScratchpad && f.path
      )
      if (candidates.length === 0) return

      let anyUpdated = false
      await Promise.all(
        candidates.map(async (file) => {
          const prevContent = file.content
          try {
            const diskContent = await invoke<string>('read_file_content', { path: file.path })
            // Re-check dirty state AFTER async read agar tidak menimpa ketikan terbaru user
            if (!file.isDirty && file.content === prevContent && diskContent !== file.content) {
              file.content = diskContent
              file.originalContent = diskContent
              updateMonacoModelContent(file.path, diskContent)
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
      f => !f.isDirty && !f.isDiff && !f.isScratchpad && pathsEqual(f.path, filePath)
    )
    if (matching.length === 0) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const diskContent = await invoke<string>('read_file_content', { path: filePath })
      let updated = false
      for (const file of matching) {
        if (!file.isDirty && diskContent !== file.content) {
          file.content = diskContent
          file.originalContent = diskContent
          updateMonacoModelContent(file.path, diskContent)
          updated = true
        }
      }
      return updated
    } catch {
      return false
    }
  }

  // Muat ulang file tertentu dari disk (dengan opsi konfirmasi jika isDirty)
  const reloadFile = async (fileId?: string, force = false) => {
    const targetId = fileId || activeFileId.value
    const file = openFiles.value.find((f) => f.id === targetId)
    if (!file || !file.path || file.isDiff || file.isScratchpad) return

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
      const { invoke } = await import('@tauri-apps/api/core')
      const diskContent = await invoke<string>('read_file_content', { path: file.path })
      // Guard jika user mengetik saat proses baca disk berlangsung
      if (!force && file.isDirty && file.content !== contentBeforeRead) {
        return
      }
      file.content = diskContent
      file.originalContent = diskContent
      file.isDirty = false
      updateMonacoModelContent(file.path, diskContent)
      showNotification(`${file.name} dimuat ulang dari disk`, 2000)
    } catch (e: any) {
      showNotification(`Gagal memuat ulang: ${e?.message || e}`, 2500)
    }
  }

  const saveFile = async (fileId?: string): Promise<boolean> => {
    const targetId = fileId || activeFileId.value
    const file = openFiles.value.find((f) => f.id === targetId)
    if (!file) return false

    const pendingTimer = autoSaveTimers.get(file.id)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      autoSaveTimers.delete(file.id)
    }

    if (file.isScratchpad) {
      const { showAppPrompt } = useAppDialog()
      const root = activeWorkstation.value?.folderPath || ''
      const promptName = await showAppPrompt(
        'Simpan draf sebagai file permanen (nama file):',
        file.name,
        'nama-file.ts',
        'Simpan Draf ke Berkas',
        'Simpan'
      )
      if (!promptName || !promptName.trim()) return false
      const sep = root.includes('/') ? '/' : '\\'
      const trimmedName = promptName.trim()
      const targetPath = root ? `${root.replace(/[\\/]+$/, '')}${sep}${trimmedName}` : trimmedName
      const savedContent = file.content
      if (isTauri.value) {
        try {
          const { invoke } = await import('@tauri-apps/api/core')
          await invoke('save_file_content', { path: targetPath, content: savedContent })
        } catch (e: any) {
          showNotification(`Gagal menyimpan: ${e}`, 3000)
          return false
        }
      }
      const oldScratchPath = file.path
      file.path = targetPath
      file.name = trimmedName
      file.isScratchpad = false
      file.originalContent = savedContent
      file.isDirty = file.content !== savedContent
      if (oldScratchPath && oldScratchPath !== targetPath) {
        disposeMonacoModel(oldScratchPath)
      }
      showNotification(`${file.name} disimpan ke disk!`, 2000)
      saveEditorSession()
      return true
    }

    const savedContent = file.content
    if (isTauri.value) {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        await invoke('save_file_content', { path: file.path, content: savedContent })
        file.originalContent = savedContent
        file.isDirty = file.content !== savedContent
        showNotification(`${file.name} disimpan!`, 2000)

        const { refreshGitStatus } = useProjectExplorer()
        await refreshGitStatus()

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mytermin-file-saved', { detail: { path: file.path } }))
        }
        saveEditorSession()
        return true
      } catch (e: any) {
        console.error('Failed to save file:', e)
        showNotification(`Gagal menyimpan file: ${e}`, 3000)
        return false
      }
    } else {
      file.originalContent = savedContent
      file.isDirty = file.content !== savedContent
      showNotification(`${file.name} disimpan!`, 2000)
      saveEditorSession()
      return true
    }
  }

  const saveAll = async () => {
    const dirtyFiles = openFiles.value.filter((f) => f.isDirty)
    if (dirtyFiles.length === 0) return

    let succeeded = 0
    for (const f of dirtyFiles) {
      const ok = await saveFile(f.id)
      if (ok) succeeded++
    }
    if (succeeded === dirtyFiles.length) {
      showNotification(`Semua file (${succeeded}) disimpan!`, 2000)
    } else {
      showNotification(`${succeeded} dari ${dirtyFiles.length} file berhasil disimpan`, 2500)
    }
  }

  const handleFocusLoss = async () => {
    const { settings } = useSettingsStore()
    if (settings.value.editorAutoSave === 'onFocusChange') {
      const dirtyFiles = openFiles.value.filter((f) => f.isDirty && !f.isScratchpad && !f.isDiff)
      for (const f of dirtyFiles) {
        await saveFile(f.id)
      }
    }
  }

  const updateContent = (fileId: string, newContent: string) => {
    const file = openFiles.value.find((f) => f.id === fileId)
    if (file) {
      file.content = newContent
      file.isDirty = file.content !== file.originalContent

      const { settings } = useSettingsStore()
      const mode = settings.value.editorAutoSave || (isAutoSave.value ? 'afterDelay' : 'off')

      if (mode === 'afterDelay' && file.isDirty && !file.isScratchpad && !file.isDiff) {
        if (autoSaveTimers.has(fileId)) {
          clearTimeout(autoSaveTimers.get(fileId))
        }
        const delay = settings.value.editorAutoSaveDelay || 1500
        const t = setTimeout(() => {
          saveFile(fileId)
          autoSaveTimers.delete(fileId)
        }, delay)
        autoSaveTimers.set(fileId, t)
      }
    }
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
          disposeMonacoModel(path)
        }
      }
    }, 50)
  }

  const performClose = (fileId: string) => {
    const pendingAutoSave = autoSaveTimers.get(fileId)
    if (pendingAutoSave) {
      clearTimeout(pendingAutoSave)
      autoSaveTimers.delete(fileId)
    }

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
        secondaryFileId.value = activeFileId.value
      }

      // Bersihkan model Monaco dari memory jika tidak dibuka di workstation lain
      if (closedFile?.path) {
        disposeModelsIfUnused([closedFile.path])
      }
    }
    saveEditorSession()
  }

  const closeFile = (fileId: string, force = false) => {
    const file = openFiles.value.find((f) => f.id === fileId)
    if (!file) return

    const { settings } = useSettingsStore()
    const autoSaveMode = settings.value.editorAutoSave || (isAutoSave.value ? 'afterDelay' : 'off')
    const autoSaveEnabled = autoSaveMode !== 'off'

    if (file.isDirty && !file.isScratchpad && !force && !autoSaveEnabled) {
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
        const pending = autoSaveTimers.get(f.id)
        if (pending) {
          clearTimeout(pending)
          autoSaveTimers.delete(f.id)
        }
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
          state.secondaryFileId = state.activeFileId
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
    if (unsavedConfirmFile.value) {
      const id = unsavedConfirmFile.value.id
      await saveFile(id)
      performClose(id)
      unsavedConfirmFile.value = null
    }
  }

  const confirmCloseDirtyTabs = async (tabs: OpenFileItem[], actionTitle: string): Promise<boolean> => {
    const dirtyTabs = tabs.filter(f => f.isDirty && !f.isScratchpad)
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
      const pending = autoSaveTimers.get(f.id)
      if (pending) {
        clearTimeout(pending)
        autoSaveTimers.delete(f.id)
      }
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
      if (!isTauri.value || !isEditorVisible.value || !activeFile.value || activeFile.value.isDiff || activeFile.value.isScratchpad) {
        activeLineBlame.value = null
        return
      }
      const repoPath = activeWorkstation.value?.folderPath
      const filePath = activeFile.value.path
      const line = editorCursorPos.value.line
      if (!repoPath || !filePath || line < 1) {
        activeLineBlame.value = null
        return
      }
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const blame = await invoke<{ commit: string; author: string; date: string; summary: string } | null>(
          'git_blame_line',
          { repoPath, filePath, line }
        )
        if (seq === blameRequestSeq) {
          activeLineBlame.value = blame
        }
      } catch {
        if (seq === blameRequestSeq) {
          activeLineBlame.value = null
        }
      }
    }, 250)
  }

  if (!isBlameWatcherRegistered) {
    isBlameWatcherRegistered = true
    watch([() => editorCursorPos.value.line, activeFileId], () => {
      fetchLineBlame()
    })
  }

  const updateFilePath = (oldPath: string, newPath: string) => {
    const normOld = normalizeWinPath(oldPath)
    const normOldLower = normOld.toLowerCase()
    const newName = newPath.split(/[\\/]/).pop() || newPath
    const root = activeWorkstation.value?.folderPath ? normalizeWinPath(activeWorkstation.value.folderPath) : ''
    const rootLower = root.toLowerCase()
    const oldPathsToDispose = new Set<string>([oldPath])
    let anyChanged = false

    for (const state of Object.values(workstationEditors.value)) {
      for (const f of state.openFiles) {
        if (!f.path) continue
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
          f.path = updatedPath
          const baseName = updatedPath.split(/[\\/]/).pop() || updatedPath
          f.name = f.isDiff ? `${baseName} (Diff)` : baseName
          if (f.isDiff) {
            const normUpdated = updatedPath.replace(/\\/g, '/')
            f.diffRelPath = (root && normUpdated.toLowerCase().startsWith(`${rootLower}/`))
              ? normUpdated.slice(root.length + 1)
              : baseName
          }
          anyChanged = true
        }
      }
    }

    for (const p of oldPathsToDispose) {
      disposeMonacoModel(p)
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
    reloadOpenFilesFromDisk,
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
