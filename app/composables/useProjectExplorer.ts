import { invoke } from '@tauri-apps/api/core'
import type { FileEntry, GitAheadBehind } from '~/types/terminal'

const lazyInvalidateMissingImport = (filePath: string) => {
  if (typeof window === 'undefined' || !(window as any).__MYTERMIN_MONACO_READY__) return
  void import('~/utils/monacoTypeScriptManager')
    .then((m) => m.invalidateMissingImport(filePath))
    .catch(() => {})
}

export interface SearchResultItem {
  file_path: string
  rel_path: string
  line_number: number
  line_content: string
  col_start: number
  col_end: number
}

export interface SearchInFilesOptions {
  useRegex?: boolean
  wholeWord?: boolean
  includePatterns?: string[]
  excludePatterns?: string[]
  searchId?: number
  throwOnError?: boolean
}

export interface ReplaceInFilesOptions {
  useRegex?: boolean
  wholeWord?: boolean
  preserveCase?: boolean
}

export interface RecentProject {
  name: string
  path: string
  lastOpened: string
}

export interface GitCommitLogItem {
  hash: string
  short_hash: string
  message: string
  author: string
  relative_time: string
}

export interface GitStatusItem {
  path: string
  name: string
  status: string
  is_staged: boolean
  is_untracked: boolean
}

export interface GitStatusOverview {
  branch: string
  staged: GitStatusItem[]
  unstaged: GitStatusItem[]
  untracked: GitStatusItem[]
}

export interface FileClipboardItem {
  entry: FileEntry
  mode: 'copy' | 'cut'
}

const RECENT_PROJECTS_KEY = 'mytermin_recent_projects_v1'
const EXPANDED_FOLDERS_STORAGE_KEY = 'mytermin_expanded_folders_v1'
const AHEAD_BEHIND_ERR = Symbol('ahead-behind-error')

// Modul-level singleton agar polling Git, sequence guards, & timer simpan workspace tidak berlipat ganda
let isRefreshingGit = false
let pendingGitRefresh = false
let gitRefreshSeq = 0
let lastGitStatusKey = ''
let lastGitStatusSignature = ''
let gitPollInterval: ReturnType<typeof setInterval> | null = null
const saveWorkspaceDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
let loadExpandedSeq = 0
let scanFilesSeq = 0
let setFolderSeq = 0

// Shared per-project write queue & deduplicated reader agar .mytermin/workspace.json tidak saling menimpa atau dibaca ganda
const workspaceConfigQueues = new Map<string, Promise<void>>()
const workspaceConfigCache = new Map<string, { data: Record<string, any> | null; ts: number }>()
const workspaceConfigInFlight = new Map<string, Promise<Record<string, any> | null>>()
const WORKSPACE_CONFIG_CACHE_TTL_MS = 3000

const normalizeFolderPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const normalizePathLower = (p: string) => normalizeFolderPath(p).toLowerCase()

const getPathSep = (p: string) => (p.includes('\\') || /^[a-zA-Z]:/.test(p) ? '\\' : '/')

export const getParentDirPath = (p: string): string => {
  const trimmed = p.replace(/[\\/]+$/, '')
  const lastSlash = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  if (lastSlash < 0) return ''
  if (lastSlash === 0 && trimmed.startsWith('/')) return '/'
  const parent = trimmed.slice(0, lastSlash)
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`
  return parent
}

const isSameOrSubpath = (targetPath: string, basePath: string): boolean => {
  const normTarget = normalizePathLower(targetPath)
  const normBase = normalizePathLower(basePath)
  if (!normBase) return false
  return normTarget === normBase || normTarget.startsWith(`${normBase}/`)
}

const isTransientGitLockError = (err: unknown): boolean => {
  const msg = String(err || '').toLowerCase()
  return (
    msg.includes('index.lock') ||
    msg.includes('unable to create') ||
    msg.includes('cannot lock ref') ||
    msg.includes('another git process')
  )
}

const buildGitStatusSignature = (overview: GitStatusOverview): string => {
  const fmt = (items?: GitStatusItem[]) =>
    (items || []).map(i => `${i.path}:${i.status}:${i.is_staged ? 1 : 0}:${i.is_untracked ? 1 : 0}`).join('|')
  return `${overview.branch || ''}#${fmt(overview.staged)}#${fmt(overview.unstaged)}#${fmt(overview.untracked)}`
}

export const readWorkspaceConfigCached = async (
  rootPath: string
): Promise<Record<string, any> | null> => {
  if (!rootPath) return null
  const key = normalizePathLower(rootPath)
  const cached = workspaceConfigCache.get(key)
  if (cached && Date.now() - cached.ts < WORKSPACE_CONFIG_CACHE_TTL_MS) {
    return cached.data
  }
  const inflight = workspaceConfigInFlight.get(key)
  if (inflight) return inflight

  const sep = getPathSep(rootPath)
  const configPath = `${rootPath.replace(/[\\/]+$/, '')}${sep}.mytermin${sep}workspace.json`
  const task = (async (): Promise<Record<string, any> | null> => {
    try {
      const raw = await invoke<string>('read_file_content', { path: configPath })
      const parsed = JSON.parse(raw)
      const data = parsed && typeof parsed === 'object' ? (parsed as Record<string, any>) : null
      workspaceConfigCache.set(key, { data, ts: Date.now() })
      return data
    } catch {
      workspaceConfigCache.set(key, { data: null, ts: Date.now() })
      return null
    }
  })().finally(() => {
    workspaceConfigInFlight.delete(key)
  })
  workspaceConfigInFlight.set(key, task)
  return task
}

export const enqueueWorkspaceConfigUpdate = (
  rootPath: string,
  updater: (existing: Record<string, any>) => Record<string, any>
): Promise<void> => {
  if (!rootPath) return Promise.resolve()
  const key = normalizePathLower(rootPath)
  workspaceConfigCache.delete(key)
  const prev = workspaceConfigQueues.get(key) || Promise.resolve()

  const next = prev
    .catch(() => {})
    .then(async () => {
      const sep = getPathSep(rootPath)
      const dirPath = `${rootPath.replace(/[\\/]+$/, '')}${sep}.mytermin`
      const configPath = `${dirPath}${sep}workspace.json`

      try {
        await invoke('create_dir', { path: dirPath })
      } catch {
        // Folder .mytermin sudah ada
      }

      let existingData: Record<string, any> = {}
      try {
        const raw = await invoke<string>('read_file_content', { path: configPath })
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object') {
          existingData = parsed
        }
      } catch {
        existingData = {}
      }

      const updatedData = updater(existingData)
      await invoke('save_file_content', {
        path: configPath,
        content: `${JSON.stringify(updatedData, null, 2)}\n`
      })
      workspaceConfigCache.set(key, { data: updatedData, ts: Date.now() })
    })
    .catch((e) => {
      workspaceConfigCache.delete(key)
      console.warn('Gagal menyimpan .mytermin/workspace.json:', e)
    })

  workspaceConfigQueues.set(key, next)
  return next
}

const buildSafeCdCommand = (folderPath: string, shell?: string): string | null => {
  if (!folderPath) return null
  const sh = (shell || '').trim().toLowerCase()

  // Jangan kirim path Windows mentah ke WSL
  if (sh.includes('wsl')) {
    return null
  }
  if (sh.includes('cmd')) {
    const escaped = folderPath.replace(/"/g, '""')
    return `cd /d "${escaped}"\r`
  }
  if (sh.includes('bash') || sh.includes('zsh') || sh.endsWith('/sh') || sh === 'sh') {
    let posix = folderPath.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\//.test(posix)) {
      posix = `/${posix[0]!.toLowerCase()}${posix.slice(2)}`
    }
    const escaped = posix.replace(/'/g, `'\\''`)
    return `cd '${escaped}'\r`
  }
  if (sh === '' || sh.includes('powershell') || sh.includes('pwsh')) {
    const escaped = folderPath.replace(/'/g, "''")
    return `Set-Location -LiteralPath '${escaped}'\r`
  }
  // Shell tidak dikenali (fish, nushell, python REPL, dll.) — jangan injeksi sintaks PowerShell
  return null
}

export const useProjectExplorer = () => {
  const { isTauri, writePty } = useTauriPty()
  const { activeWorkstation, saveSession, updateTerminalCwd } = useWorkspaceStore()
  const { showAppAlert, showAppConfirm, showAppPrompt } = useAppDialog()

  const gitStatusMap = useState<Record<string, string>>('project-git-status-map', () => ({}))
  const gitStatusMapLower = useState<Record<string, string>>('project-git-status-map-lower', () => ({}))
  const changedFoldersSet = useState<Set<string>>('project-changed-folders-set', () => new Set<string>())
  const gitBranch = useState<string>('project-git-branch', () => '')
  const gitOverview = useState<GitStatusOverview>('project-git-overview', () => ({
    branch: '',
    staged: [],
    unstaged: [],
    untracked: []
  }))
  const gitBranchesList = useState<string[]>('project-git-branches-list', () => [])
  const gitCommitLogs = useState<GitCommitLogItem[]>('project-git-logs', () => [])
  const aheadBehindState = useState<GitAheadBehind | null>('git-ahead-behind', () => null)

  const projectFileList = useState<string[]>('project-all-files-list', () => [])
  const lastScannedFolder = useState<string>('project-last-scanned-folder', () => '')
  const isScanningFiles = useState<boolean>('project-is-scanning-files', () => false)
  const lastSearchError = useState<string | null>('project-last-search-error', () => null)
  const recentProjects = useState<RecentProject[]>('project-recent-list', () => [])

  // Expanded folders persistence & targeted refresh state
  const expandedFoldersMap = useState<Record<string, string[]>>('project-expanded-folders-map', () => ({}))
  const expandedFoldersSets = computed<Record<string, Set<string>>>(() => {
    const sets: Record<string, Set<string>> = {}
    for (const [rootKey, list] of Object.entries(expandedFoldersMap.value)) {
      sets[rootKey] = new Set(list.map(item => item.toLowerCase()))
    }
    return sets
  })
  const explorerRefreshVersion = useState<number>('explorer-refresh-version', () => 0)
  const explorerDirtyFolders = useState<Record<string, number>>('explorer-dirty-folders', () => ({}))
  const filterOnlyGitChanges = useState<boolean>('explorer-filter-git-only', () => false)
  const fileClipboard = useState<FileClipboardItem | null>('file-explorer-clipboard', () => null)
  const isSettingWorkstationFolder = useState<boolean>('project-is-setting-folder', () => false)

  const getRelativeFolderPath = (fullPath: string, rootPath: string): string => {
    const normFull = normalizeFolderPath(fullPath)
    const normRoot = normalizeFolderPath(rootPath)
    const normFullLower = normFull.toLowerCase()
    const normRootLower = normRoot.toLowerCase()
    if (normFullLower === normRootLower) return ''
    if (normFullLower.startsWith(`${normRootLower}/`)) {
      return normFull.slice(normRoot.length + 1)
    }
    return normFull
  }

  const saveToLocalStorage = (normRoot: string, list: string[]) => {
    if (typeof window === 'undefined') return
    try {
      const raw = localStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY)
      const existing = raw ? JSON.parse(raw) : {}
      existing[normRoot] = list
      localStorage.setItem(EXPANDED_FOLDERS_STORAGE_KEY, JSON.stringify(existing))
    } catch (e) {
      console.warn('Gagal menyimpan expanded folders ke localStorage:', e)
    }
  }

  const saveExpandedFolders = (rootPath: string) => {
    if (!rootPath) return
    const normRoot = normalizePathLower(rootPath)
    const list = [...(expandedFoldersMap.value[normRoot] || [])]

    // 1. Simpan segera ke localStorage (instan)
    saveToLocalStorage(normRoot, list)

    // 2. Debounce per-project simpan ke .mytermin/workspace.json via serialized write queue
    if (!isTauri.value) return
    const existingTimer = saveWorkspaceDebounceTimers.get(normRoot)
    if (existingTimer) clearTimeout(existingTimer)

    const timer = setTimeout(() => {
      saveWorkspaceDebounceTimers.delete(normRoot)
      enqueueWorkspaceConfigUpdate(rootPath, (existing) => ({
        ...existing,
        expandedFolders: list
      }))
    }, 400)
    saveWorkspaceDebounceTimers.set(normRoot, timer)
  }

  const loadExpandedFolders = async (rootPath: string) => {
    if (!rootPath) return
    const seq = ++loadExpandedSeq
    const normRoot = normalizePathLower(rootPath)

    // 1. Baca dari localStorage (sinkron & instan)
    if (typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem(EXPANDED_FOLDERS_STORAGE_KEY)
        if (raw) {
          const stored = JSON.parse(raw) as Record<string, string[]>
          if (Array.isArray(stored[normRoot])) {
            expandedFoldersMap.value = {
              ...expandedFoldersMap.value,
              [normRoot]: stored[normRoot]
            }
          }
        }
      } catch (e) {
        console.warn('Gagal membaca expanded folders dari localStorage:', e)
      }
    }

    // 2. Baca dari .mytermin/workspace.json (deduplicated & short-TTL cached)
    if (isTauri.value) {
      const parsed = await readWorkspaceConfigCached(rootPath)
      if (seq !== loadExpandedSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== normRoot) {
        return
      }
      if (Array.isArray(parsed?.expandedFolders)) {
        expandedFoldersMap.value = {
          ...expandedFoldersMap.value,
          [normRoot]: parsed.expandedFolders
        }
        saveToLocalStorage(normRoot, parsed.expandedFolders)
      }
    }
  }

  const isFolderExpanded = (fullPath: string, rootPath: string): boolean => {
    if (!rootPath || !fullPath) return false
    const normRoot = normalizePathLower(rootPath)
    const rel = getRelativeFolderPath(fullPath, rootPath)
    if (!rel) return false
    const set = expandedFoldersSets.value[normRoot]
    return set ? set.has(rel.toLowerCase()) : false
  }

  const setFolderExpanded = (fullPath: string, expand: boolean, rootPath: string) => {
    if (!rootPath || !fullPath) return
    const normRoot = normalizePathLower(rootPath)
    const rel = getRelativeFolderPath(fullPath, rootPath)
    if (!rel) return

    const currentList = expandedFoldersMap.value[normRoot] || []
    let newList: string[]

    if (expand) {
      if (!currentList.some(item => item.toLowerCase() === rel.toLowerCase())) {
        newList = [...currentList, rel]
      } else {
        newList = currentList
      }
    } else {
      newList = currentList.filter(item => item.toLowerCase() !== rel.toLowerCase())
    }

    expandedFoldersMap.value = {
      ...expandedFoldersMap.value,
      [normRoot]: newList
    }

    saveExpandedFolders(rootPath)
  }

  const toggleFolderExpanded = (fullPath: string, rootPath: string) => {
    const currentState = isFolderExpanded(fullPath, rootPath)
    setFolderExpanded(fullPath, !currentState, rootPath)
  }

  const collapseAllFolders = (rootPath?: string) => {
    const root = rootPath || activeWorkstation.value?.folderPath
    if (root) {
      const normRoot = normalizePathLower(root)
      expandedFoldersMap.value = {
        ...expandedFoldersMap.value,
        [normRoot]: []
      }
      saveExpandedFolders(root)
    }
    const version = useState<number>('explorer-collapse-all-version', () => 0)
    version.value++
  }

  const refreshExplorerTree = () => {
    explorerRefreshVersion.value++
  }

  const refreshFolder = (dirPath: string) => {
    if (!dirPath) return
    const key = normalizePathLower(dirPath)
    if (!key) return
    explorerDirtyFolders.value = {
      ...explorerDirtyFolders.value,
      [key]: (explorerDirtyFolders.value[key] || 0) + 1
    }
  }

  // Load Recent Projects from localStorage
  const loadRecentProjects = () => {
    if (typeof window === 'undefined') return
    try {
      const stored = localStorage.getItem(RECENT_PROJECTS_KEY)
      if (stored) {
        recentProjects.value = JSON.parse(stored)
      }
    } catch (e) {
      console.warn('Failed to load recent projects:', e)
    }
  }

  const saveRecentProject = (folderPath: string) => {
    if (!folderPath) return
    const targetKey = normalizePathLower(folderPath)
    const folderName = folderPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folderPath
    const filtered = recentProjects.value.filter(
      (p) => normalizePathLower(p.path) !== targetKey
    )
    const updated = [
      { name: folderName, path: folderPath, lastOpened: new Date().toISOString() },
      ...filtered
    ].slice(0, 50)

    recentProjects.value = updated
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(updated))
      } catch (e) {
        console.warn('Failed to save recent projects:', e)
      }
    }
  }

  const removeRecentProject = (folderPath: string) => {
    const targetKey = normalizePathLower(folderPath)
    recentProjects.value = recentProjects.value.filter(
      (p) => normalizePathLower(p.path) !== targetKey
    )
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(recentProjects.value))
      } catch (e) {
        console.warn('Failed to save recent projects:', e)
      }
    }
  }

  // Native folder picker
  const pickFolder = async (): Promise<string | null> => {
    if (isTauri.value) {
      try {
        const folder = await invoke<string | null>('pick_folder')
        return folder
      } catch (e) {
        console.error('Failed to pick folder via Tauri:', e)
      }
    }

    const input = await showAppPrompt(
      'Masukkan absolute path folder project:',
      activeWorkstation.value.folderPath || '',
      'D:\\Projects\\MyProject',
      'Pilih Folder Project'
    )
    return input ? input.trim() : null
  }

  // Read directory contents
  const readDirectory = async (dirPath: string): Promise<FileEntry[]> => {
    if (!dirPath) return []
    if (isTauri.value) {
      try {
        const entries = await invoke<FileEntry[]>('read_directory', { path: dirPath })

        const root = normalizeFolderPath(activeWorkstation.value?.folderPath || '')
        const rootLower = root.toLowerCase()
        return entries.map((entry) => {
          const entryNorm = entry.path.replace(/\\/g, '/')
          const rel = root && entryNorm.toLowerCase().startsWith(`${rootLower}/`)
            ? entryNorm.substring(root.length + 1)
            : ''
          return {
            ...entry,
            gitStatus: rel ? (gitStatusMap.value[rel] ?? gitStatusMapLower.value[rel.toLowerCase()]) : undefined
          }
        })
      } catch (e) {
        console.warn('read_directory error:', e)
        return []
      }
    }

    return [
      { name: 'app', path: `${dirPath}/app`, is_dir: true },
      { name: 'src-tauri', path: `${dirPath}/src-tauri`, is_dir: true },
      { name: 'package.json', path: `${dirPath}/package.json`, is_dir: false, size: 1024, gitStatus: 'M' },
      { name: 'README.md', path: `${dirPath}/README.md`, is_dir: false, size: 2048 },
      { name: 'nuxt.config.ts', path: `${dirPath}/nuxt.config.ts`, is_dir: false, size: 512 }
    ]
  }

  const clearGitState = () => {
    gitStatusMap.value = {}
    gitStatusMapLower.value = {}
    changedFoldersSet.value = new Set()
    gitBranch.value = ''
    gitOverview.value = { branch: '', staged: [], unstaged: [], untracked: [] }
    aheadBehindState.value = null
    lastGitStatusKey = ''
    lastGitStatusSignature = ''
  }

  // Refresh Git Status & Branch & Detailed Overview
  const refreshGitStatus = async (): Promise<void> => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) {
      gitRefreshSeq++
      pendingGitRefresh = false
      clearGitState()
      return
    }

    if (isRefreshingGit) {
      pendingGitRefresh = true
      return
    }

    isRefreshingGit = true
    const seq = ++gitRefreshSeq
    const targetKey = normalizePathLower(root)

    try {
      const [overview, aheadBehindRes] = await Promise.all([
        invoke<GitStatusOverview>('get_git_status_overview', { repoPath: root }),
        invoke<GitAheadBehind | null>('git_ahead_behind', { repoPath: root }).catch((): typeof AHEAD_BEHIND_ERR => AHEAD_BEHIND_ERR)
      ])

      // Abaikan hasil jika project sudah berganti atau ada refresh yang lebih baru
      if (seq !== gitRefreshSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) {
        return
      }

      if (overview) {
        const signature = buildGitStatusSignature(overview)
        if (targetKey !== lastGitStatusKey || signature !== lastGitStatusSignature) {
          const resMap: Record<string, string> = {}
          const resMapLower: Record<string, string> = {}
          const foldersSet = new Set<string>()

          const recordPath = (rawPath: string, status: string, combineWithExisting = false) => {
            const normRel = rawPath.replace(/\\/g, '/').replace(/^\/+/, '')
            const keyLower = normRel.toLowerCase()
            const existing = resMap[normRel] || resMapLower[keyLower]
            const finalStatus =
              combineWithExisting && existing && existing !== status
                ? `${existing}${status}`
                : status
            resMap[normRel] = finalStatus
            resMapLower[keyLower] = finalStatus

            let slashIdx = keyLower.lastIndexOf('/')
            while (slashIdx > 0) {
              const parent = keyLower.slice(0, slashIdx)
              if (foldersSet.has(parent)) break
              foldersSet.add(parent)
              slashIdx = parent.lastIndexOf('/')
            }
          }

          for (const item of overview.untracked || []) recordPath(item.path, '?')
          for (const item of overview.staged || []) recordPath(item.path, item.status || 'M')
          for (const item of overview.unstaged || []) recordPath(item.path, item.status || 'M', true)

          gitOverview.value = overview
          gitBranch.value = overview.branch || ''
          gitStatusMap.value = resMap
          gitStatusMapLower.value = resMapLower
          changedFoldersSet.value = foldersSet
          lastGitStatusKey = targetKey
          lastGitStatusSignature = signature
        }
      }

      if (aheadBehindRes !== AHEAD_BEHIND_ERR) {
        aheadBehindState.value = aheadBehindRes
      }
    } catch (e) {
      if (seq !== gitRefreshSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) {
        return
      }
      if (isTransientGitLockError(e)) {
        console.warn('Transient git lock error, mempertahankan status Git sebelumnya:', e)
      } else {
        clearGitState()
      }
    } finally {
      isRefreshingGit = false
      if (pendingGitRefresh) {
        pendingGitRefresh = false
        void refreshGitStatus()
      }
    }
  }

  const startGitPolling = (intervalMs = 6000) => {
    if (gitPollInterval) clearInterval(gitPollInterval)
    gitPollInterval = setInterval(() => {
      if (typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) return
      if (activeWorkstation.value?.folderPath && !isRefreshingGit) {
        void refreshGitStatus()
      }
    }, intervalMs)
  }

  const stopGitPolling = () => {
    if (gitPollInterval) {
      clearInterval(gitPollInterval)
      gitPollInterval = null
    }
  }

  // Fetch branches list
  const fetchBranches = async (): Promise<string[]> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return []
    const targetKey = normalizePathLower(root)
    try {
      const list = await invoke<string[]>('git_get_branches', { repoPath: root })
      if (normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return []
      gitBranchesList.value = list || []
      return gitBranchesList.value
    } catch {
      return []
    }
  }

  // Switch branch
  const switchBranch = async (branchName: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_switch_branch', { repoPath: root, branchName })
      await refreshGitStatus()
      await fetchBranches()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal beralih branch: ${e?.message || e}`, 'Git Branch Error')
      return false
    }
  }

  // Create branch
  const createBranch = async (branchName: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_create_branch', { repoPath: root, branchName })
      await refreshGitStatus()
      await fetchBranches()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal membuat branch: ${e?.message || e}`, 'Git Branch Error')
      return false
    }
  }

  // Fetch commit logs
  const fetchCommitLogs = async (limit = 15): Promise<GitCommitLogItem[]> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return []
    const targetKey = normalizePathLower(root)
    try {
      const logs = await invoke<GitCommitLogItem[]>('git_get_log', { repoPath: root, limit })
      if (normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return []
      gitCommitLogs.value = logs || []
      return gitCommitLogs.value
    } catch {
      return []
    }
  }

  // Stage individual file
  const stageFile = async (relPath: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_stage', { repoPath: root, relPath })
      await refreshGitStatus()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal melakukan stage "${relPath}": ${e?.message || e}`, 'Git Stage Error')
      return false
    }
  }

  // Unstage individual file
  const unstageFile = async (relPath: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_unstage', { repoPath: root, relPath })
      await refreshGitStatus()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal melakukan unstage "${relPath}": ${e?.message || e}`, 'Git Unstage Error')
      return false
    }
  }

  // Stage all changes
  const stageAll = async (): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_stage_all', { repoPath: root })
      await refreshGitStatus()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal melakukan stage semua perubahan: ${e?.message || e}`, 'Git Stage Error')
      return false
    }
  }

  // Unstage all changes
  const unstageAll = async (): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_unstage_all', { repoPath: root })
      await refreshGitStatus()
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal melakukan unstage semua perubahan: ${e?.message || e}`, 'Git Unstage Error')
      return false
    }
  }

  // Discard all unstaged & untracked changes (batch)
  const discardAll = async (): Promise<boolean> => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) return false
    const unstagedItems = [...gitOverview.value.unstaged]
    const untrackedItems = [...gitOverview.value.untracked]
    const count = unstagedItems.length + untrackedItems.length
    if (count === 0) return false
    const ok = await showAppConfirm(
      `Batalkan semua ${count} perubahan di working tree? Semua modifikasi file yang belum di-stage/commit akan dibatalkan permanen.`,
      'Batalkan Semua Perubahan (Reject All)',
      'destructive',
      'Batalkan Semua Perubahan'
    )
    if (!ok) return false
    const items = [
      ...unstagedItems.map(item => ({ path: item.path, is_untracked: false })),
      ...untrackedItems.map(item => ({ path: item.path, is_untracked: true }))
    ]
    const sep = getPathSep(root)
    const normRoot = root.replace(/[\\/]+$/, '')
    const { reloadFileIfClean, closeFilesMatching } = useEditorStore()
    try {
      await invoke('git_discard_many', { repoPath: root, items })
      const reloadPromises: Promise<unknown>[] = []
      for (const item of unstagedItems) {
        const fullPath = `${normRoot}${sep}${item.path.replace(/[\\/]/g, sep)}`
        reloadPromises.push(reloadFileIfClean(fullPath))
      }
      await Promise.all(reloadPromises)
      for (const item of untrackedItems) {
        const fullPath = `${normRoot}${sep}${item.path.replace(/[\\/]/g, sep)}`
        closeFilesMatching(fullPath)
      }
      if (untrackedItems.length > 0) {
        scanProjectFiles(true).catch(() => {})
      }
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal membatalkan perubahan: ${e?.message || e}`, 'Git Error')
      return false
    } finally {
      await refreshGitStatus()
    }
  }

  // Discard changes
  const discardFile = async (relPath: string, isUntracked = false): Promise<boolean> => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) return false
    const ok = await showAppConfirm(
      isUntracked
        ? `Hapus permanen file untracked "${relPath}" dari disk? Tindakan ini tidak dapat dibatalkan.`
        : `Batalkan semua perubahan pada file "${relPath}"? Tindakan ini tidak dapat dibatalkan.`,
      isUntracked ? 'Hapus File Untracked' : 'Batalkan Perubahan',
      'destructive',
      isUntracked ? 'Hapus File' : 'Batalkan Perubahan'
    )
    if (!ok) return false
    try {
      await invoke('git_discard', { repoPath: root, relPath, isUntracked })
      const sep = getPathSep(root)
      const fullPath = `${root.replace(/[\\/]+$/, '')}${sep}${relPath.replace(/[\\/]/g, sep)}`
      const { reloadFileIfClean, closeFilesMatching } = useEditorStore()
      if (isUntracked) {
        closeFilesMatching(fullPath)
        refreshFolder(getParentDirPath(fullPath))
        scanProjectFiles(true).catch(() => {})
      } else {
        await reloadFileIfClean(fullPath)
      }
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal membatalkan perubahan: ${e?.message || e}`, 'Git Error')
      return false
    } finally {
      await refreshGitStatus()
    }
  }

  // Push Git
  const pushGit = async (): Promise<{ success: boolean; output?: string; error?: string }> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return { success: false, error: 'Tauri required' }
    try {
      const output = await invoke<string>('git_push', { repoPath: root })
      await refreshGitStatus()
      return { success: true, output }
    } catch (e: any) {
      return { success: false, error: e?.message || e || 'Push error' }
    }
  }

  // Pull Git
  const pullGit = async (): Promise<{ success: boolean; output?: string; error?: string }> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return { success: false, error: 'Tauri required' }
    try {
      const output = await invoke<string>('git_pull', { repoPath: root })
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return { success: true, output }
    } catch (e: any) {
      return { success: false, error: e?.message || e || 'Pull error' }
    }
  }

  // Get file content at HEAD
  const getFileHead = async (relPath: string): Promise<string> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return ''
    try {
      const content = await invoke<string>('git_get_file_head', { repoPath: root, relPath })
      return content || ''
    } catch {
      return ''
    }
  }

  // Get file content at git index (staged)
  const getFileIndex = async (relPath: string): Promise<string> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return ''
    try {
      const content = await invoke<string>('git_get_file_index', { repoPath: root, relPath })
      return content || ''
    } catch {
      return ''
    }
  }

  // Stage exact content to git index (partial hunk staging)
  const stageContent = async (relPath: string, content: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      await invoke('git_stage_content', { repoPath: root, relPath, content })
      await refreshGitStatus()
      return true
    } catch {
      return false
    }
  }

  // Scan all project files for Quick Open (Ctrl+P)
  const scanProjectFiles = async (force = false) => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) {
      scanFilesSeq++
      projectFileList.value = []
      lastScannedFolder.value = ''
      isScanningFiles.value = false
      return
    }

    const targetKey = normalizePathLower(root)
    if (!force && normalizePathLower(lastScannedFolder.value) === targetKey && projectFileList.value.length > 0) {
      return
    }

    const seq = ++scanFilesSeq
    isScanningFiles.value = true
    try {
      const files = await invoke<string[]>('list_all_files', { rootPath: root, maxFiles: 3000 })
      if (seq !== scanFilesSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) {
        return
      }
      projectFileList.value = files || []
      lastScannedFolder.value = targetKey
    } catch (e) {
      if (seq !== scanFilesSeq) return
      console.warn('scanProjectFiles error:', e)
      projectFileList.value = []
      lastScannedFolder.value = ''
    } finally {
      if (seq === scanFilesSeq) {
        isScanningFiles.value = false
      }
    }
  }

  // Global search in files (Ctrl+Shift+F) — backed by Rust linear-time regex & cancellation
  const searchInFiles = async (
    query: string,
    matchCase = false,
    maxResults = 200,
    options?: SearchInFilesOptions
  ): Promise<SearchResultItem[]> => {
    const root = activeWorkstation.value?.folderPath
    lastSearchError.value = null
    if (!root || !isTauri.value) {
      return []
    }
    if (!query || (!options?.useRegex && !query.trim())) {
      return []
    }

    try {
      const results = await invoke<SearchResultItem[]>('search_in_files', {
        rootPath: root,
        query,
        matchCase,
        maxResults,
        useRegex: options?.useRegex ?? false,
        wholeWord: options?.wholeWord ?? false,
        includePatterns: options?.includePatterns && options.includePatterns.length > 0 ? options.includePatterns : null,
        excludePatterns: options?.excludePatterns && options.excludePatterns.length > 0 ? options.excludePatterns : null,
        searchId: options?.searchId ?? null
      })
      return results || []
    } catch (e: any) {
      const msg = e?.message || String(e)
      lastSearchError.value = msg
      console.error('searchInFiles error:', e)
      if (options?.throwOnError) {
        throw e
      }
      return []
    }
  }

  const cancelSearch = async () => {
    if (!isTauri.value) return
    try {
      await invoke('cancel_search')
    } catch {
      // Abaikan jika command belum tersedia
    }
  }

  // Global Replace in files — backed by Rust regex / backreferences / preserveCase / symlink containment
  const replaceInFiles = async (
    query: string,
    replacement: string,
    matchCase = false,
    targetFiles?: string[],
    options?: ReplaceInFilesOptions
  ): Promise<{ success: boolean; count?: number; error?: string }> => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !query || !isTauri.value) {
      return { success: false, error: 'Tauri atau folder root tidak tersedia' }
    }

    try {
      const count = await invoke<number>('replace_in_files', {
        rootPath: root,
        query,
        replacement,
        matchCase,
        targetFiles: targetFiles && targetFiles.length > 0 ? targetFiles : null,
        useRegex: options?.useRegex ?? false,
        wholeWord: options?.wholeWord ?? false,
        preserveCase: options?.preserveCase ?? false
      })
      return { success: true, count }
    } catch (e: any) {
      return { success: false, error: e?.message || String(e) || 'Gagal replace' }
    } finally {
      await refreshGitStatus()
    }
  }

  // Reveal in OS File Explorer
  const revealInExplorer = async (path: string): Promise<boolean> => {
    if (!path || !isTauri.value) return false
    try {
      await invoke('reveal_in_explorer', { path })
      return true
    } catch (e) {
      console.error('revealInExplorer error:', e)
      return false
    }
  }

  // Buka berkas dengan aplikasi bawaan OS
  const openPathDefault = async (path: string): Promise<boolean> => {
    if (!path || !isTauri.value) return false
    try {
      await invoke('open_path_default', { path })
      return true
    } catch (e) {
      console.error('openPathDefault error:', e)
      return false
    }
  }

  const isEntryOrChildrenChanged = (entry: FileEntry, rootPath: string): boolean => {
    if (!rootPath) return false
    const normRootLower = normalizePathLower(rootPath)
    const normEntryLower = normalizePathLower(entry.path)
    let relLower = ''
    if (normEntryLower === normRootLower) {
      relLower = ''
    } else if (normEntryLower.startsWith(`${normRootLower}/`)) {
      relLower = normEntryLower.slice(normRootLower.length + 1)
    } else {
      return false
    }

    if (!entry.is_dir) {
      return !!gitStatusMapLower.value[relLower]
    }

    if (!relLower) return changedFoldersSet.value.size > 0 || Object.keys(gitStatusMapLower.value).length > 0
    return changedFoldersSet.value.has(relLower) || !!gitStatusMapLower.value[relLower]
  }

  // Create new file
  const createFile = async (filePath: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      await invoke('create_file', { path: filePath })
      lazyInvalidateMissingImport(filePath)
      refreshFolder(getParentDirPath(filePath))
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(e?.message || e || 'Gagal membuat file', 'File Error')
      return false
    }
  }

  // Create new directory
  const createFolder = async (dirPath: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      await invoke('create_dir', { path: dirPath })
      refreshFolder(getParentDirPath(dirPath))
      return true
    } catch (e: any) {
      await showAppAlert(e?.message || e || 'Gagal membuat folder', 'Folder Error')
      return false
    }
  }

  // Rename file or folder
  const renamePath = async (oldPath: string, newPath: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      await invoke('rename_path', { oldPath, newPath })
      lazyInvalidateMissingImport(oldPath)
      lazyInvalidateMissingImport(newPath)
      try {
        const { updateFilePath } = useEditorStore()
        updateFilePath(oldPath, newPath)
      } catch {}
      const oldParent = getParentDirPath(oldPath)
      const newParent = getParentDirPath(newPath)
      if (oldParent) refreshFolder(oldParent)
      if (newParent && normalizePathLower(newParent) !== normalizePathLower(oldParent)) {
        refreshFolder(newParent)
      }
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(e?.message || e || 'Gagal mengubah nama', 'Rename Error')
      return false
    }
  }

  // Copy file or folder
  const copyPath = async (src: string, dst: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      await invoke('copy_path', { src, dst })
      refreshFolder(getParentDirPath(dst))
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(e?.message || e || 'Gagal menyalin file/folder', 'Copy Error')
      return false
    }
  }

  // Check if path exists
  const checkPathExists = async (path: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      return await invoke<boolean>('path_exists', { path })
    } catch {
      return false
    }
  }

  // Get available unique path to avoid collisions via single readDirectory IPC + Set
  const getAvailablePath = async (parentDir: string, originalName: string, isDir: boolean): Promise<string> => {
    const cleanParent = parentDir.replace(/[\\/]+$/, '')
    const sep = getPathSep(parentDir)
    let existingNames: Set<string>

    try {
      const entries = await readDirectory(parentDir)
      existingNames = new Set(entries.map(e => e.name.toLowerCase()))
    } catch {
      existingNames = new Set()
    }

    if (!existingNames.has(originalName.toLowerCase())) {
      const candidate = `${cleanParent}${sep}${originalName}`
      if (existingNames.size > 0 || !(await checkPathExists(candidate))) {
        return candidate
      }
    }

    let stem = originalName
    let ext = ''
    if (!isDir && originalName.includes('.')) {
      const lastDot = originalName.lastIndexOf('.')
      stem = originalName.substring(0, lastDot)
      ext = originalName.substring(lastDot)
    }

    for (let counter = 1; counter < 1000; counter++) {
      const candidateName = `${stem} copy${counter > 1 ? ` ${counter}` : ''}${ext}`
      if (!existingNames.has(candidateName.toLowerCase())) {
        return `${cleanParent}${sep}${candidateName}`
      }
    }
    return `${cleanParent}${sep}${stem}_${Date.now()}${ext}`
  }

  // Clipboard operations
  const copyEntry = (entry: FileEntry) => {
    fileClipboard.value = { entry, mode: 'copy' }
  }

  const cutEntry = (entry: FileEntry) => {
    fileClipboard.value = { entry, mode: 'cut' }
  }

  const pasteToTarget = async (targetFolder: string): Promise<boolean> => {
    if (!fileClipboard.value) return false
    const { entry, mode } = fileClipboard.value
    const sep = getPathSep(targetFolder)

    // Prevent pasting folder into itself or child
    if (entry.is_dir && isSameOrSubpath(targetFolder, entry.path)) {
      await showAppAlert('Tidak dapat menempelkan folder ke dalam dirinya sendiri atau subfolder.', 'Paste Error')
      return false
    }

    if (mode === 'copy') {
      const dstPath = await getAvailablePath(targetFolder, entry.name, entry.is_dir)
      return await copyPath(entry.path, dstPath)
    } else if (mode === 'cut') {
      const sourceParent = getParentDirPath(entry.path)
      if (normalizePathLower(sourceParent) === normalizePathLower(targetFolder)) {
        fileClipboard.value = null
        return true
      }

      let dstPath = `${targetFolder.replace(/[\\/]+$/, '')}${sep}${entry.name}`
      const exists = await checkPathExists(dstPath)
      if (exists) {
        dstPath = await getAvailablePath(targetFolder, entry.name, entry.is_dir)
      }

      const ok = await renamePath(entry.path, dstPath)
      if (ok) {
        fileClipboard.value = null
      }
      return ok
    }

    return false
  }

  const duplicateEntry = async (entry: FileEntry): Promise<boolean> => {
    const parentDir = getParentDirPath(entry.path)
    const dstPath = await getAvailablePath(parentDir, entry.name, entry.is_dir)
    return await copyPath(entry.path, dstPath)
  }

  const moveEntryToFolder = async (
    sourcePath: string,
    targetDir: string,
    isDir?: boolean
  ): Promise<boolean> => {
    if (!sourcePath || !targetDir) return false

    if (isSameOrSubpath(targetDir, sourcePath)) {
      await showAppAlert('Tidak dapat memindahkan folder ke dalam dirinya sendiri atau subfolder.', 'Move Error')
      return false
    }

    const sourceParent = getParentDirPath(sourcePath)
    if (normalizePathLower(sourceParent) === normalizePathLower(targetDir)) {
      return false
    }

    const fileName = sourcePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
    if (!fileName) return false

    const targetDirName = targetDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || targetDir
    const confirmed = await showAppConfirm(
      `Pindahkan "${fileName}" ke folder "${targetDirName}"?`,
      'Pindahkan Berkas',
      'primary',
      'Pindahkan'
    )
    if (!confirmed) return false

    let resolvedIsDir = isDir
    if (resolvedIsDir === undefined && sourceParent) {
      try {
        const parentEntries = await readDirectory(sourceParent)
        const found = parentEntries.find((e) => normalizePathLower(e.path) === normalizePathLower(sourcePath))
        if (found) resolvedIsDir = found.is_dir
      } catch {
        // Fallback ke false jika gagal membaca direktori induk
      }
    }

    const sep = getPathSep(targetDir)
    let targetPath = `${targetDir.replace(/[\\/]+$/, '')}${sep}${fileName}`
    const exists = await checkPathExists(targetPath)
    if (exists) {
      targetPath = await getAvailablePath(targetDir, fileName, Boolean(resolvedIsDir))
    }

    return await renamePath(sourcePath, targetPath)
  }

  // Delete file or folder
  const deletePath = async (targetPath: string): Promise<boolean> => {
    if (!isTauri.value) return false
    try {
      await invoke('delete_path', { path: targetPath })
      try {
        const { closeFilesMatching } = useEditorStore()
        closeFilesMatching(targetPath)
      } catch {}
      refreshFolder(getParentDirPath(targetPath))
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(e?.message || e || 'Gagal menghapus target', 'Delete Error')
      return false
    }
  }

  // Git Commit (git commit -m)
  const gitCommit = async (message: string): Promise<{ success: boolean; output?: string; error?: string }> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) {
      return { success: false, error: 'Bukan di desktop Tauri atau tidak ada folder project' }
    }

    try {
      const output = await invoke<string>('git_commit', { repoPath: root, message })
      await refreshGitStatus()
      await fetchCommitLogs()
      return { success: true, output }
    } catch (e: any) {
      return { success: false, error: e?.message || e || 'Gagal commit' }
    }
  }

  // Changed files computed list
  const changedFilesList = computed(() => {
    const map = gitStatusMap.value
    return Object.keys(map).map((relPath) => ({
      path: relPath,
      name: relPath.split('/').pop() || relPath,
      status: map[relPath]
    }))
  })

  // Set active workstation folder + Auto-sync terminal CWD
  const setWorkstationFolder = async (folderPath: string) => {
    if (!folderPath) return
    const seq = ++setFolderSeq
    const targetKey = normalizePathLower(folderPath)
    const prevKey = normalizePathLower(activeWorkstation.value?.folderPath || '')
    const folderName = folderPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folderPath

    isSettingWorkstationFolder.value = true
    try {
      activeWorkstation.value.folderPath = folderPath
      activeWorkstation.value.name = folderName

      // Segera batalkan pencarian & bersihkan indeks lama agar tidak tampil hasil stale
      void cancelSearch()
      projectFileList.value = []
      lastScannedFolder.value = ''
      if (prevKey !== targetKey) {
        clearGitState()
        gitBranchesList.value = []
        gitCommitLogs.value = []
      }

      const { settings } = useSettingsStore()
      for (const term of activeWorkstation.value.terminals) {
        term.cwd = folderPath
        updateTerminalCwd(term.id, folderPath)
        if (term.lastCommand) continue
        const shell = term.shell || settings.value.defaultShell
        const cdCmd = buildSafeCdCommand(folderPath, shell)
        if (cdCmd) {
          writePty(term.id, cdCmd)
        }
      }

      saveSession(false)
      saveRecentProject(folderPath)
      await loadExpandedFolders(folderPath)
      if (seq !== setFolderSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return

      try {
        const { restoreProjectEditorSession } = useEditorStore()
        await restoreProjectEditorSession(folderPath)
      } catch {
        // Abaikan jika store belum siap
      }
      if (seq !== setFolderSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return

      await refreshGitStatus()
      if (seq !== setFolderSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return
      await fetchBranches()
      if (seq !== setFolderSeq || normalizePathLower(activeWorkstation.value?.folderPath || '') !== targetKey) return
      await fetchCommitLogs()
    } finally {
      if (seq === setFolderSeq) {
        isSettingWorkstationFolder.value = false
      }
    }
  }

  return {
    expandedFoldersMap,
    explorerRefreshVersion,
    explorerDirtyFolders,
    loadExpandedFolders,
    saveExpandedFolders,
    isFolderExpanded,
    setFolderExpanded,
    toggleFolderExpanded,
    collapseAllFolders,
    refreshExplorerTree,
    refreshFolder,
    gitStatusMap,
    gitStatusMapLower,
    changedFoldersSet,
    gitBranch,
    gitOverview,
    gitBranchesList,
    gitCommitLogs,
    changedFilesList,
    projectFileList,
    isScanningFiles,
    lastSearchError,
    recentProjects,
    loadRecentProjects,
    removeRecentProject,
    pickFolder,
    readDirectory,
    refreshGitStatus,
    startGitPolling,
    stopGitPolling,
    fetchBranches,
    switchBranch,
    createBranch,
    fetchCommitLogs,
    stageFile,
    unstageFile,
    stageAll,
    unstageAll,
    discardFile,
    discardAll,
    pushGit,
    pullGit,
    getFileHead,
    getFileIndex,
    stageContent,
    scanProjectFiles,
    searchInFiles,
    cancelSearch,
    replaceInFiles,
    revealInExplorer,
    openPathDefault,
    filterOnlyGitChanges,
    isEntryOrChildrenChanged,
    createFile,
    createFolder,
    renamePath,
    deletePath,
    copyPath,
    checkPathExists,
    getAvailablePath,
    fileClipboard,
    copyEntry,
    cutEntry,
    pasteToTarget,
    duplicateEntry,
    moveEntryToFolder,
    gitCommit,
    setWorkstationFolder,
    isSettingWorkstationFolder
  }
}
