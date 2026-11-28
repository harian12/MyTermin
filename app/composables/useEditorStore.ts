import { disposeMonacoModel, disposeAllMonacoModels, updateMonacoModelContent } from '~/utils/monacoModelManager'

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
let scratchpadCounter = 1
let lastReloadTime = 0
const autoSaveTimers = new Map<string, any>()
let blameTimer: any = null
let isBlameWatcherRegistered = false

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
  const targetNavigatePosition = useState<{ line: number; col: number; timestamp: number } | null>(
    'editor-navigate-pos',
    () => null
  )
  const { isTauri } = useTauriPty()

  // Simpan state berkas editor ke .mytermin/workspace.json pada folder project
  const saveProjectEditorSession = async (rootPath?: string) => {
    const root = rootPath || activeWorkstation.value?.folderPath
    if (!root || !isTauri.value || typeof window === 'undefined') return
    const { settings } = useSettingsStore()
    if (settings.value.restoreProjectEditorSession === false) return

    const wsId = activeWorkstationId.value || 'ws-default'
    const state = workstationEditors.value[wsId]
    if (!state) return

    const normRoot = root.replace(/\\/g, '/').replace(/\/+$/, '')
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

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const dirPath = `${root.replace(/[\\/]+$/, '')}\\.mytermin`
      const configPath = `${dirPath}\\workspace.json`

      try {
        await invoke('create_dir', { path: dirPath })
      } catch {
        // Folder .mytermin sudah ada
      }

      let existingData: Record<string, any> = {}
      try {
        const raw = await invoke<string>('read_file_content', { path: configPath })
        existingData = JSON.parse(raw)
      } catch {
        existingData = {}
      }

      existingData.editor = {
        openFiles: filesToSave,
        activePath,
        secondaryPath,
        isEditorPaneSplit: state.isEditorPaneSplit,
        splitRatio: state.splitRatio
      }

      await invoke('save_file_content', {
        path: configPath,
        content: `${JSON.stringify(existingData, null, 2)}\n`
      })
    } catch (e) {
      console.warn('Gagal menyimpan editor session ke .mytermin/workspace.json:', e)
    }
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

      const activeFound = restoredFiles.find((f) => f.path.replace(/\\/g, '/') === activeFullPath?.replace(/\\/g, '/'))
      const secondaryFound = restoredFiles.find((f) => f.path.replace(/\\/g, '/') === secondaryFullPath?.replace(/\\/g, '/'))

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

        const activeFound = restoredFiles.find(f => f.path === entry.activePath)
        const secondaryFound = restoredFiles.find(f => f.path === entry.secondaryPath)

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
    const openRegular = openFiles.value.find(f => f.path === filePath && !f.isDiff)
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
    targetNavigatePosition.value = { line, col, timestamp: Date.now() }
  }

  const openFile = async (filePath: string) => {
    if (!filePath) return
    const filename = filePath.split(/[\\/]/).pop() || filePath
    const existing = openFiles.value.find((f) => f.path === filePath)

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
        editorNotification.value = `Gagal membaca file: ${e}`
        setTimeout(() => {
          editorNotification.value = null
        }, 3000)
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

    editorNotification.value = `File draf ${name} dibuat (tanpa disimpan)`
    setTimeout(() => {
      editorNotification.value = null
    }, 2000)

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
          try {
            const diskContent = await invoke<string>('read_file_content', { path: file.path })
            if (diskContent !== file.content) {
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
        editorNotification.value = 'File disinkronkan dengan disk'
        setTimeout(() => {
          editorNotification.value = null
        }, 1800)
      }
    } catch {
      // Silent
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

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const diskContent = await invoke<string>('read_file_content', { path: file.path })
      file.content = diskContent
      file.originalContent = diskContent
      file.isDirty = false
      updateMonacoModelContent(file.path, diskContent)
      editorNotification.value = `${file.name} dimuat ulang dari disk`
      setTimeout(() => {
        editorNotification.value = null
      }, 2000)
    } catch (e: any) {
      editorNotification.value = `Gagal memuat ulang: ${e?.message || e}`
      setTimeout(() => {
        editorNotification.value = null
      }, 2500)
    }
  }

  const saveFile = async (fileId?: string) => {
    const targetId = fileId || activeFileId.value
    const file = openFiles.value.find((f) => f.id === targetId)
    if (!file) return

    if (file.isScratchpad) {
      const { showAppPrompt } = useAppDialog()
      const root = activeWorkstation.value.folderPath || ''
      const promptName = await showAppPrompt(
        'Simpan draf sebagai file permanen (nama file):',
        'Simpan Draf ke Berkas',
        file.name
      )
      if (!promptName || !promptName.trim()) return
      const sep = root.includes('/') ? '/' : '\\'
      const targetPath = root ? `${root.replace(/[\\/]+$/, '')}${sep}${promptName.trim()}` : promptName.trim()
      if (isTauri.value) {
        try {
          const { invoke } = await import('@tauri-apps/api/core')
          await invoke('save_file_content', { path: targetPath, content: file.content })
        } catch (e: any) {
          editorNotification.value = `Gagal menyimpan: ${e}`
          return
        }
      }
      file.path = targetPath
      file.name = promptName.trim()
      file.isScratchpad = false
      file.originalContent = file.content
      file.isDirty = false
      editorNotification.value = `${file.name} disimpan ke disk!`
      setTimeout(() => {
        editorNotification.value = null
      }, 2000)
      saveEditorSession()
      return
    }

    if (isTauri.value) {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        await invoke('save_file_content', { path: file.path, content: file.content })
        file.originalContent = file.content
        file.isDirty = false
        editorNotification.value = `${file.name} disimpan!`
        setTimeout(() => {
          editorNotification.value = null
        }, 2000)

        const { refreshGitStatus } = useProjectExplorer()
        await refreshGitStatus()

        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mytermin-file-saved', { detail: { path: file.path } }))
        }
      } catch (e: any) {
        console.error('Failed to save file:', e)
        editorNotification.value = `Gagal menyimpan file: ${e}`
        setTimeout(() => {
          editorNotification.value = null
        }, 3000)
      }
    } else {
      file.originalContent = file.content
      file.isDirty = false
      editorNotification.value = `${file.name} disimpan!`
      setTimeout(() => {
        editorNotification.value = null
      }, 2000)
    }

    saveEditorSession()
  }

  const saveAll = async () => {
    const dirtyFiles = openFiles.value.filter((f) => f.isDirty)
    if (dirtyFiles.length === 0) return

    for (const f of dirtyFiles) {
      await saveFile(f.id)
    }
    editorNotification.value = `Semua file (${dirtyFiles.length}) disimpan!`
    setTimeout(() => {
      editorNotification.value = null
    }, 2000)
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

  const performClose = (fileId: string) => {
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
        const path = closedFile.path
        setTimeout(() => {
          let stillOpen = false
          for (const wsId of Object.keys(workstationEditors.value)) {
            const ws = workstationEditors.value[wsId]
            if (ws?.openFiles?.some(f => f.path === path)) {
              stillOpen = true
              break
            }
          }
          if (!stillOpen) {
            disposeMonacoModel(path)
          }
        }, 50)
      }
    }
    saveEditorSession()
  }

  const closeFile = (fileId: string, force = false) => {
    const file = openFiles.value.find((f) => f.id === fileId)
    if (!file) return

    if (file.isDirty && !file.isScratchpad && !force && !isAutoSave.value) {
      unsavedConfirmFile.value = file
      return
    }

    performClose(fileId)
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

  const closeOtherTabs = (keepFileId: string) => {
    const toClose = openFiles.value.filter((f) => f.id !== keepFileId)
    for (const f of toClose) {
      performClose(f.id)
    }
    activeFileId.value = keepFileId
    secondaryFileId.value = null
    isEditorPaneSplit.value = false
    saveEditorSession(true)
  }

  const closeTabsToTheRight = (targetFileId: string) => {
    const idx = openFiles.value.findIndex(f => f.id === targetFileId)
    if (idx === -1) return
    const toClose = openFiles.value.slice(idx + 1)
    for (const f of toClose) {
      performClose(f.id)
    }
    saveEditorSession(true)
  }

  const closeAllTabs = () => {
    openFiles.value = []
    activeFileId.value = null
    secondaryFileId.value = null
    isEditorPaneSplit.value = false
    setTimeout(() => {
      disposeAllMonacoModels()
    }, 50)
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
    blameTimer = setTimeout(async () => {
      if (!isTauri.value || !isEditorVisible.value || !activeFile.value || activeFile.value.isDiff || activeFile.value.isScratchpad) {
        activeLineBlame.value = null
        return
      }
      const repoPath = activeWorkstation.value.folderPath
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
        activeLineBlame.value = blame
      } catch {
        activeLineBlame.value = null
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
    const normOld = oldPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const normOldLower = normOld.toLowerCase()
    const newName = newPath.split(/[\\/]/).pop() || newPath
    for (const state of Object.values(workstationEditors.value)) {
      for (const f of state.openFiles) {
        const normF = f.path.replace(/\\/g, '/')
        const normFLower = normF.toLowerCase()
        if (normFLower === normOldLower) {
          f.path = newPath
          f.name = newName
        } else if (normFLower.startsWith(`${normOldLower}/`)) {
          const sub = normF.slice(normOld.length)
          const sep = newPath.includes('/') ? '/' : '\\'
          f.path = `${newPath.replace(/[\\/]+$/, '')}${sep}${sub.replace(/^\//, '').replace(/\//g, sep)}`
          f.name = f.path.split(/[\\/]/).pop() || f.path
        }
      }
    }
  }

  const copyRelativePath = async (filePath: string) => {
    const root = (activeWorkstation.value.folderPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
    const norm = filePath.replace(/\\/g, '/')
    const rel = (root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`))
      ? norm.substring(root.length + 1)
      : filePath
    await navigator.clipboard.writeText(rel)
    editorNotification.value = `Disalin: ${rel}`
    setTimeout(() => { editorNotification.value = null }, 2000)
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
    initEditorSession,
    saveEditorSession,
    saveProjectEditorSession,
    restoreProjectEditorSession,
    removeWorkstationEditor,
    reloadOpenFilesFromDisk,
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
