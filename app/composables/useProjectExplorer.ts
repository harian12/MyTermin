import type { FileEntry } from '~/types/terminal'
import { invalidateMissingImport } from '~/utils/monacoTypeScriptManager'

export interface SearchResultItem {
  file_path: string
  rel_path: string
  line_number: number
  line_content: string
  col_start: number
  col_end: number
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

// Modul-level singleton agar polling Git & timer simpan workspace tidak berlipat ganda
let isRefreshingGit = false
let gitPollInterval: any = null
let saveWorkspaceDebounceTimer: ReturnType<typeof setTimeout> | null = null

// Shared per-project write queue agar .mytermin/workspace.json tidak saling menimpa
const workspaceConfigQueues = new Map<string, Promise<void>>()

const normalizeFolderPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
const normalizePathLower = (p: string) => normalizeFolderPath(p).toLowerCase()

const isSameOrSubpath = (targetPath: string, basePath: string): boolean => {
  const normTarget = normalizePathLower(targetPath)
  const normBase = normalizePathLower(basePath)
  if (!normBase) return false
  return normTarget === normBase || normTarget.startsWith(`${normBase}/`)
}

export const enqueueWorkspaceConfigUpdate = (
  rootPath: string,
  updater: (existing: Record<string, any>) => Record<string, any>
): Promise<void> => {
  if (!rootPath) return Promise.resolve()
  const key = normalizePathLower(rootPath)
  const prev = workspaceConfigQueues.get(key) || Promise.resolve()

  const next = prev
    .catch(() => {})
    .then(async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      const dirPath = `${rootPath.replace(/[\\/]+$/, '')}\\.mytermin`
      const configPath = `${dirPath}\\workspace.json`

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
    })
    .catch((e) => {
      console.warn('Gagal menyimpan .mytermin/workspace.json:', e)
    })

  workspaceConfigQueues.set(key, next)
  return next
}

const buildSafeCdCommand = (folderPath: string, shell?: string): string | null => {
  if (!folderPath) return null
  const sh = (shell || '').toLowerCase()

  // Jangan kirim path Windows mentah ke WSL
  if (sh.includes('wsl')) {
    return null
  }
  if (sh.includes('cmd')) {
    const escaped = folderPath.replace(/"/g, '""')
    return `cd /d "${escaped}"\r`
  }
  if (sh.includes('bash') || sh.includes('zsh') || sh.includes('sh')) {
    // Convert D:\foo\bar -> /d/foo/bar untuk Git Bash jika sesuai
    let posix = folderPath.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\//.test(posix)) {
      posix = `/${posix[0]!.toLowerCase()}${posix.slice(2)}`
    }
    const escaped = posix.replace(/'/g, `'\\''`)
    return `cd '${escaped}'\r`
  }
  // PowerShell (default di Windows)
  const escaped = folderPath.replace(/'/g, "''")
  return `Set-Location -LiteralPath '${escaped}'\r`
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

  const projectFileList = useState<string[]>('project-all-files-list', () => [])
  const lastScannedFolder = useState<string>('project-last-scanned-folder', () => '')
  const isScanningFiles = useState<boolean>('project-is-scanning-files', () => false)
  const recentProjects = useState<RecentProject[]>('project-recent-list', () => [])

  // Expanded folders persistence state
  const expandedFoldersMap = useState<Record<string, string[]>>('project-expanded-folders-map', () => ({}))
  const explorerRefreshVersion = useState<number>('explorer-refresh-version', () => 0)
  const filterOnlyGitChanges = useState<boolean>('explorer-filter-git-only', () => false)
  const fileClipboard = useState<FileClipboardItem | null>('file-explorer-clipboard', () => null)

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
    const normRoot = normalizeFolderPath(rootPath).toLowerCase()
    const list = [...(expandedFoldersMap.value[normRoot] || [])]

    // 1. Simpan segera ke localStorage (instan)
    saveToLocalStorage(normRoot, list)

    // 2. Debounce simpan ke file lokal .mytermin/workspace.json via serialized write queue
    if (!isTauri.value) return
    if (saveWorkspaceDebounceTimer) clearTimeout(saveWorkspaceDebounceTimer)

    saveWorkspaceDebounceTimer = setTimeout(() => {
      enqueueWorkspaceConfigUpdate(rootPath, (existing) => ({
        ...existing,
        expandedFolders: list
      }))
    }, 400)
  }

  const loadExpandedFolders = async (rootPath: string) => {
    if (!rootPath) return
    const normRoot = normalizeFolderPath(rootPath).toLowerCase()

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

    // 2. Baca dari .mytermin/workspace.json jika aplikasi berjalan di desktop Tauri
    if (isTauri.value) {
      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const configPath = `${rootPath.replace(/[\\/]+$/, '')}\\.mytermin\\workspace.json`
        const raw = await invoke<string>('read_file_content', { path: configPath })
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed?.expandedFolders)) {
          expandedFoldersMap.value = {
            ...expandedFoldersMap.value,
            [normRoot]: parsed.expandedFolders
          }
          saveToLocalStorage(normRoot, parsed.expandedFolders)
        }
      } catch {
        // Berkas konfigurasi belum ada, fallback ke localStorage
      }
    }
  }

  const isFolderExpanded = (fullPath: string, rootPath: string): boolean => {
    if (!rootPath || !fullPath) return false
    const normRoot = normalizeFolderPath(rootPath).toLowerCase()
    const rel = getRelativeFolderPath(fullPath, rootPath)
    if (!rel) return false
    const list = expandedFoldersMap.value[normRoot] || []
    return list.some(item => item.toLowerCase() === rel.toLowerCase())
  }

  const setFolderExpanded = (fullPath: string, expand: boolean, rootPath: string) => {
    if (!rootPath || !fullPath) return
    const normRoot = normalizeFolderPath(rootPath).toLowerCase()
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
      const normRoot = normalizeFolderPath(root).toLowerCase()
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
    const folderName = folderPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folderPath
    const filtered = recentProjects.value.filter(
      (p) => p.path.toLowerCase() !== folderPath.toLowerCase()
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
    recentProjects.value = recentProjects.value.filter(
      (p) => p.path.toLowerCase() !== folderPath.toLowerCase()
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
        const { invoke } = await import('@tauri-apps/api/core')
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
        const { invoke } = await import('@tauri-apps/api/core')
        const entries = await invoke<FileEntry[]>('read_directory', { path: dirPath })

        const root = normalizeFolderPath(activeWorkstation.value?.folderPath || '')
        const rootLower = root.toLowerCase()
        return entries.map((entry) => {
          const entryNorm = entry.path.replace(/\\/g, '/')
          const rel = root && entryNorm.toLowerCase().startsWith(`${rootLower}/`)
            ? entryNorm.substring(root.length + 1)
            : entry.name
          return {
            ...entry,
            gitStatus: gitStatusMap.value[rel] ?? gitStatusMapLower.value[rel.toLowerCase()]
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

  // Refresh Git Status & Branch & Detailed Overview
  const refreshGitStatus = async () => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) {
      gitStatusMap.value = {}
      gitStatusMapLower.value = {}
      changedFoldersSet.value = new Set()
      gitBranch.value = ''
      gitOverview.value = { branch: '', staged: [], unstaged: [], untracked: [] }
      const aheadBehind = useState<any>('git-ahead-behind', () => null)
      aheadBehind.value = null
      return
    }

    if (isRefreshingGit) return
    isRefreshingGit = true

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      // Cukup panggil get_git_status_overview dan ahead_behind; resMap diturunkan langsung
      // dari overview tanpa spawn subproses git status kedua.
      const [overview, aheadBehindRes] = await Promise.all([
        invoke<GitStatusOverview>('get_git_status_overview', { repoPath: root }),
        invoke<any>('git_ahead_behind', { repoPath: root }).catch(() => null)
      ])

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

        // Precompute semua parent folder (lowercase) untuk lookup O(1) di FileTreeNode
        let slashIdx = keyLower.lastIndexOf('/')
        while (slashIdx > 0) {
          const parent = keyLower.slice(0, slashIdx)
          if (foldersSet.has(parent)) break
          foldersSet.add(parent)
          slashIdx = parent.lastIndexOf('/')
        }
      }

      if (overview) {
        for (const item of overview.untracked || []) recordPath(item.path, '?')
        // Staged lebih dulu, lalu unstaged digabung (mis. 'MM') agar status unstaged tidak tertimpa
        for (const item of overview.staged || []) recordPath(item.path, item.status || 'M')
        for (const item of overview.unstaged || []) recordPath(item.path, item.status || 'M', true)

        gitOverview.value = overview
        gitBranch.value = overview.branch || ''
      }
      gitStatusMap.value = resMap
      gitStatusMapLower.value = resMapLower
      changedFoldersSet.value = foldersSet

      if (aheadBehindRes !== undefined) {
        const aheadBehind = useState<any>('git-ahead-behind', () => null)
        aheadBehind.value = aheadBehindRes
      }
    } catch (e) {
      gitStatusMap.value = {}
      gitStatusMapLower.value = {}
      changedFoldersSet.value = new Set()
      gitBranch.value = ''
      gitOverview.value = { branch: '', staged: [], unstaged: [], untracked: [] }
    } finally {
      isRefreshingGit = false
    }
  }

  const startGitPolling = (intervalMs = 6000) => {
    if (gitPollInterval) clearInterval(gitPollInterval)
    gitPollInterval = setInterval(() => {
      // Jangan jalankan polling berat saat window di-minimize atau blur
      if (typeof document !== 'undefined' && document.hidden) return
      if (activeWorkstation.value?.folderPath && !isRefreshingGit) {
        refreshGitStatus()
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
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const list = await invoke<string[]>('git_get_branches', { repoPath: root })
      gitBranchesList.value = list || []
      return gitBranchesList.value
    } catch (e) {
      return []
    }
  }

  // Switch branch
  const switchBranch = async (branchName: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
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
      const { invoke } = await import('@tauri-apps/api/core')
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
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const logs = await invoke<GitCommitLogItem[]>('git_get_log', { repoPath: root, limit })
      gitCommitLogs.value = logs || []
      return gitCommitLogs.value
    } catch (e) {
      return []
    }
  }

  // Stage individual file
  const stageFile = async (relPath: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_stage', { repoPath: root, relPath })
      await refreshGitStatus()
      return true
    } catch (e) {
      return false
    }
  }

  // Unstage individual file
  const unstageFile = async (relPath: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_unstage', { repoPath: root, relPath })
      await refreshGitStatus()
      return true
    } catch (e) {
      return false
    }
  }

  // Stage all changes
  const stageAll = async (): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_stage_all', { repoPath: root })
      await refreshGitStatus()
      return true
    } catch (e) {
      return false
    }
  }

  // Unstage all changes
  const unstageAll = async (): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_unstage_all', { repoPath: root })
      await refreshGitStatus()
      return true
    } catch (e) {
      return false
    }
  }

  // Discard all unstaged & untracked changes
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
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const { reloadFileIfClean, closeFilesMatching } = useEditorStore()
      const sep = root.includes('\\') ? '\\' : '/'
      const normRoot = root.replace(/[\\/]+$/, '')
      for (const item of unstagedItems) {
        await invoke('git_discard', { repoPath: root, relPath: item.path, isUntracked: false })
        const fullPath = `${normRoot}${sep}${item.path.replace(/\//g, sep)}`
        await reloadFileIfClean(fullPath)
      }
      for (const item of untrackedItems) {
        await invoke('git_discard', { repoPath: root, relPath: item.path, isUntracked: true })
        const fullPath = `${normRoot}${sep}${item.path.replace(/\//g, sep)}`
        closeFilesMatching(fullPath)
      }
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal membatalkan perubahan: ${e?.message || e}`, 'Git Error')
      return false
    }
  }

  // Discard changes
  const discardFile = async (relPath: string, isUntracked = false): Promise<boolean> => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) return false
    const ok = await showAppConfirm(
      `Batalkan semua perubahan pada file "${relPath}"? Tindakan ini tidak dapat dibatalkan.`,
      'Batalkan Perubahan',
      'destructive',
      'Batalkan Perubahan'
    )
    if (!ok) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_discard', { repoPath: root, relPath, isUntracked })
      const sep = root.includes('\\') ? '\\' : '/'
      const fullPath = `${root.replace(/[\\/]+$/, '')}${sep}${relPath.replace(/\//g, sep)}`
      const { reloadFileIfClean, closeFilesMatching } = useEditorStore()
      if (isUntracked) {
        closeFilesMatching(fullPath)
      } else {
        await reloadFileIfClean(fullPath)
      }
      await refreshGitStatus()
      scanProjectFiles(true).catch(() => {})
      return true
    } catch (e: any) {
      await showAppAlert(`Gagal membatalkan perubahan: ${e?.message || e}`, 'Git Error')
      return false
    }
  }

  // Push Git
  const pushGit = async (): Promise<{ success: boolean; output?: string; error?: string }> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return { success: false, error: 'Tauri required' }
    try {
      const { invoke } = await import('@tauri-apps/api/core')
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
      const { invoke } = await import('@tauri-apps/api/core')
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
      const { invoke } = await import('@tauri-apps/api/core')
      const content = await invoke<string>('git_get_file_head', { repoPath: root, relPath })
      return content || ''
    } catch (e) {
      return ''
    }
  }

  // Get file content at git index (staged)
  const getFileIndex = async (relPath: string): Promise<string> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return ''
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const content = await invoke<string>('git_get_file_index', { repoPath: root, relPath })
      return content || ''
    } catch (e) {
      return ''
    }
  }

  // Stage exact content to git index (partial hunk staging)
  const stageContent = async (relPath: string, content: string): Promise<boolean> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('git_stage_content', { repoPath: root, relPath, content })
      await refreshGitStatus()
      return true
    } catch (e) {
      return false
    }
  }

  // Scan all project files for Quick Open (Ctrl+P)
  const scanProjectFiles = async (force = false) => {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) {
      projectFileList.value = []
      lastScannedFolder.value = ''
      return
    }

    if (!force && lastScannedFolder.value === root && projectFileList.value.length > 0) {
      return
    }

    isScanningFiles.value = true
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const files = await invoke<string[]>('list_all_files', { rootPath: root, maxFiles: 3000 })
      projectFileList.value = files || []
      lastScannedFolder.value = root
    } catch (e) {
      console.warn('scanProjectFiles error:', e)
      projectFileList.value = []
      lastScannedFolder.value = ''
    } finally {
      isScanningFiles.value = false
    }
  }

  // Global search in files (Ctrl+Shift+F)
  const searchInFiles = async (
    query: string,
    matchCase = false,
    maxResults = 200
  ): Promise<SearchResultItem[]> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !query.trim() || !isTauri.value) {
      return []
    }

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const results = await invoke<SearchResultItem[]>('search_in_files', {
        rootPath: root,
        query,
        matchCase,
        maxResults
      })
      return results || []
    } catch (e) {
      console.error('searchInFiles error:', e)
      return []
    }
  }

  // Global Replace in files
  const replaceInFiles = async (
    query: string,
    replacement: string,
    matchCase = false,
    targetFiles?: string[]
  ): Promise<{ success: boolean; count?: number; error?: string }> => {
    const root = activeWorkstation.value.folderPath
    if (!root || !query || !isTauri.value) {
      return { success: false, error: 'Tauri atau folder root tidak tersedia' }
    }

    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const count = await invoke<number>('replace_in_files', {
        rootPath: root,
        query,
        replacement,
        matchCase,
        targetFiles
      })
      await refreshGitStatus()
      return { success: true, count }
    } catch (e: any) {
      return { success: false, error: e?.message || e || 'Gagal replace' }
    }
  }

  // Reveal in OS File Explorer
  const revealInExplorer = async (path: string): Promise<boolean> => {
    if (!path || !isTauri.value) return false
    try {
      const { invoke } = await import('@tauri-apps/api/core')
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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('open_path_default', { path })
      return true
    } catch (e) {
      console.error('openPathDefault error:', e)
      return false
    }
  }

  const isEntryOrChildrenChanged = (entry: FileEntry, rootPath: string): boolean => {
    if (!rootPath) return false
    const normRoot = normalizeFolderPath(rootPath)
    const normEntry = normalizeFolderPath(entry.path)
    const normRootLower = normRoot.toLowerCase()
    const normEntryLower = normEntry.toLowerCase()
    const relLower = normEntryLower.startsWith(`${normRootLower}/`)
      ? normEntryLower.slice(normRootLower.length + 1)
      : normEntryLower === normRootLower
        ? ''
        : entry.name.toLowerCase()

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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('create_file', { path: filePath })
      invalidateMissingImport(filePath)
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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('create_dir', { path: dirPath })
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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('rename_path', { oldPath, newPath })
      invalidateMissingImport(oldPath)
      invalidateMissingImport(newPath)
      try {
        const { updateFilePath } = useEditorStore()
        updateFilePath(oldPath, newPath)
      } catch {}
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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('copy_path', { src, dst })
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
      const { invoke } = await import('@tauri-apps/api/core')
      return await invoke<boolean>('path_exists', { path })
    } catch {
      return false
    }
  }

  // Get available unique path to avoid collisions
  const getAvailablePath = async (parentDir: string, originalName: string, isDir: boolean): Promise<string> => {
    const sep = parentDir.includes('/') ? '/' : '\\'
    let targetPath = `${parentDir.replace(/[\\/]+$/, '')}${sep}${originalName}`
    const exists = await checkPathExists(targetPath)
    if (!exists) return targetPath

    let stem = originalName
    let ext = ''
    if (!isDir && originalName.includes('.')) {
      const lastDot = originalName.lastIndexOf('.')
      stem = originalName.substring(0, lastDot)
      ext = originalName.substring(lastDot)
    }

    let counter = 1
    while (counter < 1000) {
      const candidateName = `${stem} copy${counter > 1 ? ` ${counter}` : ''}${ext}`
      targetPath = `${parentDir.replace(/[\\/]+$/, '')}${sep}${candidateName}`
      const candidateExists = await checkPathExists(targetPath)
      if (!candidateExists) return targetPath
      counter++
    }
    return `${parentDir.replace(/[\\/]+$/, '')}${sep}${stem}_${Date.now()}${ext}`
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
    const sep = targetFolder.includes('/') ? '/' : '\\'

    // Prevent pasting folder into itself or child
    if (entry.is_dir && isSameOrSubpath(targetFolder, entry.path)) {
      await showAppAlert('Tidak dapat menempelkan folder ke dalam dirinya sendiri atau subfolder.', 'Paste Error')
      return false
    }

    if (mode === 'copy') {
      const dstPath = await getAvailablePath(targetFolder, entry.name, entry.is_dir)
      return await copyPath(entry.path, dstPath)
    } else if (mode === 'cut') {
      const sourceParent = entry.path.substring(0, Math.max(entry.path.lastIndexOf('\\'), entry.path.lastIndexOf('/')))
      const normSourceParent = sourceParent.replace(/\\/g, '/').toLowerCase()
      const normTargetDir = targetFolder.replace(/\\/g, '/').toLowerCase()
      if (normSourceParent === normTargetDir) {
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
    const parentDir = entry.path.substring(0, Math.max(entry.path.lastIndexOf('\\'), entry.path.lastIndexOf('/')))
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

    const sourceParent = sourcePath.substring(0, Math.max(sourcePath.lastIndexOf('\\'), sourcePath.lastIndexOf('/')))
    if (normalizePathLower(sourceParent) === normalizePathLower(targetDir)) {
      return false
    }

    const fileName = sourcePath.split(/[\\/]/).pop() || ''
    if (!fileName) return false

    const targetDirName = targetDir.split(/[\\/]/).pop() || targetDir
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

    const sep = targetDir.includes('/') ? '/' : '\\'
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
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('delete_path', { path: targetPath })
      try {
        const { closeFilesMatching } = useEditorStore()
        closeFilesMatching(targetPath)
      } catch {}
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
      const { invoke } = await import('@tauri-apps/api/core')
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
    const folderName = folderPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || folderPath
    activeWorkstation.value.folderPath = folderPath
    activeWorkstation.value.name = folderName

    // Segera bersihkan indeks file project lama agar tidak tampil hasil stale
    projectFileList.value = []
    lastScannedFolder.value = ''

    const { settings } = useSettingsStore()
    for (const term of activeWorkstation.value.terminals) {
      term.cwd = folderPath
      updateTerminalCwd(term.id, folderPath)
      // Jangan injeksi cd mentah ke terminal yang sibuk, WSL, atau shell yang tidak dikenali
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

    // Restore editor session dari .mytermin/workspace.json jika ada
    try {
      const { restoreProjectEditorSession } = useEditorStore()
      await restoreProjectEditorSession(folderPath)
    } catch {
      // Abaikan jika store belum siap
    }

    await refreshGitStatus()
    await fetchBranches()
    await fetchCommitLogs()
  }

  return {
    expandedFoldersMap,
    explorerRefreshVersion,
    loadExpandedFolders,
    saveExpandedFolders,
    isFolderExpanded,
    setFolderExpanded,
    toggleFolderExpanded,
    collapseAllFolders,
    refreshExplorerTree,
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
    setWorkstationFolder
  }
}
