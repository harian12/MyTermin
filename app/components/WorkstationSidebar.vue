<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import {
  FolderKanban,
  FolderOpen,
  Plus,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Terminal,
  Square,
  Columns2,
  Rows2,
  LayoutGrid as GridIcon,
  Copy,
  Scissors,
  ClipboardPaste,
  CopyPlus,
  Pencil,
  Trash2,
  Check,
  Search,
  ExternalLink,
  FilePlus,
  FolderPlus,
  Clock,
  X,
  GitBranch,
  GitCommit,
  GitCompare,
  RotateCcw,
  UploadCloud,
  DownloadCloud,
  History,
  Minus,
  List,
  Network,
  CloudDownload,
  Archive,
  EyeOff,
  FolderMinus,
  FolderGit2,
  PlayCircle,
  Loader2
} from 'lucide-vue-next'
import type { FileEntry } from '~/types/terminal'
import type { GitTreeNode } from '~/components/GitFileTreeItem.vue'
import SidebarSearchPane from '~/components/SidebarSearchPane.vue'
import { getFileIcon } from '~/utils/fileIcons'
import { getParentDirPath } from '~/composables/useProjectExplorer'

const {
  activeWorkstation,
  terminals,
  activeTerminalId,
  currentLayout,
  isSidebarOpen,
  backgroundAlerts,
  toggleSidebar,
  addTerminal,
  duplicateTerminal,
  removeTerminal,
  moveTerminalTab,
  renameTerminal,
  setLayout
} = useWorkspaceStore()

const {
  gitStatusMap,
  gitBranch,
  gitOverview,
  gitBranchesList,
  gitCommitLogs,
  changedFilesList,
  pickFolder,
  readDirectory,
  refreshGitStatus,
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
  scanProjectFiles,
  recentProjects,
  loadRecentProjects,
  removeRecentProject,
  createFile,
  createFolder,
  renamePath,
  deletePath,
  fileClipboard,
  copyEntry,
  cutEntry,
  pasteToTarget,
  duplicateEntry,
  moveEntryToFolder,
  gitCommit,
  setWorkstationFolder,
  revealInExplorer,
  openPathDefault,
  filterOnlyGitChanges,
  isEntryOrChildrenChanged,
  loadExpandedFolders,
  collapseAllFolders: collapseAllFoldersAction,
  refreshExplorerTree,
  refreshFolder,
  explorerDirtyFolders,
  isSettingWorkstationFolder
} = useProjectExplorer()

const { openFile, openGitDiffTab, reloadFileIfClean, closeFilesMatching } = useEditorStore()
const { showAppAlert, showAppConfirm, showAppPrompt, dialog: appDialog } = useAppDialog()
const { copyToClipboard } = useTauriPty()
const { runningCount: actionsRunningCount } = useGitHubActions()
const {
  showGitBranchModal,
  showGitGraphModal,
  showGitStashModal,
  showBranchCompareModal,
  showGitActionsModal,
  openBranchModal: openSharedBranchModal
} = useGitModals()
const { hasAnyModal } = useModalStack()

const emit = defineEmits<{
  (e: 'open-presets'): void
  (e: 'open-palette'): void
  (e: 'open-settings', tab?: string): void
  (e: 'open-git-actions'): void
}>()

const activeTab = useState<'explorer' | 'search' | 'git' | 'terminals'>('sidebar-active-tab', () => 'explorer')
const rootEntries = ref<FileEntry[]>([])
const isLoadingRoot = ref(false)
const searchQuery = ref('')
const editingTermId = ref<string | null>(null)
const editingTitle = ref('')

// Git State
const commitMessage = ref('')
const isCommitting = ref(false)
const isPushing = ref(false)
const isPulling = ref(false)
const commitResultMsg = ref<string | null>(null)
const showCommitHistory = ref(false)
const gitViewMode = ref<'tree' | 'list'>('tree')
const GIT_LIST_PAGE_SIZE = 200
const stagedListLimit = ref(GIT_LIST_PAGE_SIZE)
const unstagedListLimit = ref(GIT_LIST_PAGE_SIZE)
const untrackedListLimit = ref(GIT_LIST_PAGE_SIZE)

const decorateGitListItem = (item: { path: string; name: string; status: string; is_staged?: boolean; is_untracked?: boolean }) => ({
  item,
  dirPath: item.path.includes('/') ? item.path.substring(0, item.path.lastIndexOf('/')) : '',
  iconMeta: getFileIcon(item.name)
})

const stagedListItems = computed(() =>
  (gitOverview.value.staged || []).slice(0, stagedListLimit.value).map(decorateGitListItem)
)
const stagedRemaining = computed(() =>
  Math.max(0, (gitOverview.value.staged?.length || 0) - stagedListLimit.value)
)

const unstagedListItems = computed(() =>
  (gitOverview.value.unstaged || []).slice(0, unstagedListLimit.value).map(decorateGitListItem)
)
const unstagedRemaining = computed(() =>
  Math.max(0, (gitOverview.value.unstaged?.length || 0) - unstagedListLimit.value)
)

const untrackedListItems = computed(() =>
  (gitOverview.value.untracked || []).slice(0, untrackedListLimit.value).map(decorateGitListItem)
)
const untrackedRemaining = computed(() =>
  Math.max(0, (gitOverview.value.untracked?.length || 0) - untrackedListLimit.value)
)

// Helper untuk membangun struktur folder tree dari daftar Git File Entry (O(N) dengan Map)
const buildGitTree = (files: { path: string; name: string; status: string; is_staged?: boolean; is_untracked?: boolean }[]): GitTreeNode[] => {
  const rootNodes: GitTreeNode[] = []
  const folderMap = new Map<string, GitTreeNode>()

  for (const file of files) {
    const normPath = file.path.replace(/\\/g, '/')
    const parts = normPath.split('/')
    let currentChildren = rootNodes
    let accumulatedPath = ''

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (part === undefined) continue
      accumulatedPath = accumulatedPath ? `${accumulatedPath}/${part}` : part
      const isFile = i === parts.length - 1

      if (isFile) {
        currentChildren.push({
          name: part,
          path: normPath,
          isDir: false,
          status: file.status,
          isStaged: file.is_staged,
          isUntracked: file.is_untracked
        })
      } else {
        let folderNode = folderMap.get(accumulatedPath)
        if (!folderNode) {
          folderNode = {
            name: part,
            path: accumulatedPath,
            isDir: true,
            children: []
          }
          folderMap.set(accumulatedPath, folderNode)
          currentChildren.push(folderNode)
        }
        currentChildren = folderNode.children!
      }
    }
  }

  // Sort folders first then files
  const sortNodes = (nodes: GitTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDir && !b.isDir) return -1
      if (!a.isDir && b.isDir) return 1
      return a.name.localeCompare(b.name)
    })
    for (const node of nodes) {
      if (node.children) {
        sortNodes(node.children)
      }
    }
  }

  sortNodes(rootNodes)
  return rootNodes
}

const stagedTree = computed(() => buildGitTree(gitOverview.value.staged || []))
const unstagedTree = computed(() => buildGitTree([
  ...(gitOverview.value.unstaged || []).map(u => ({ ...u, is_untracked: false })),
  ...(gitOverview.value.untracked || []).map(u => ({ ...u, is_untracked: true }))
]))

// Tree Item Context Menu
const treeContextMenuRef = ref<HTMLElement | null>(null)
const treeContextMenu = ref<{
  visible: boolean
  x: number
  y: number
  entry: FileEntry | null
}>({
  visible: false,
  x: 0,
  y: 0,
  entry: null
})

const treeContextMenuPos = ref({ left: '0px', top: '0px' })

const updateTreeContextMenuPos = () => {
  if (typeof window === 'undefined') return
  const winWidth = window.innerWidth
  const winHeight = window.innerHeight

  const el = treeContextMenuRef.value
  const menuWidth = el?.offsetWidth || 230
  const menuHeight = el?.offsetHeight || 520

  let posX = treeContextMenu.value.x
  let posY = treeContextMenu.value.y

  if (posX + menuWidth > winWidth) {
    posX = Math.max(8, winWidth - menuWidth - 8)
  }
  if (posY + menuHeight > winHeight) {
    posY = Math.max(8, winHeight - menuHeight - 8)
  }

  treeContextMenuPos.value = {
    left: `${Math.max(8, Math.round(posX))}px`,
    top: `${Math.max(8, Math.round(posY))}px`
  }
}

watch(
  () => [treeContextMenu.value.visible, treeContextMenu.value.x, treeContextMenu.value.y],
  async ([visible]) => {
    if (visible) {
      updateTreeContextMenuPos()
      await nextTick()
      updateTreeContextMenuPos()
    }
  }
)

const closeTreeContextMenu = () => {
  treeContextMenu.value.visible = false
}

const fileTreeContainerRef = ref<HTMLElement | null>(null)
const selectedTreeEntry = ref<FileEntry | null>(null)
const isContainerDragOver = ref(false)
const isRootHeaderDragOver = ref(false)

const handleCopyEntry = (entry?: FileEntry | null) => {
  if (entry) copyEntry(entry)
}

const handleCutEntry = (entry?: FileEntry | null) => {
  if (entry) cutEntry(entry)
}

const handlePasteEntry = async (targetEntry?: FileEntry | null) => {
  let targetFolder = activeWorkstation.value?.folderPath || ''
  if (targetEntry) {
    targetFolder = targetEntry.is_dir
      ? targetEntry.path
      : getParentDirPath(targetEntry.path)
  }
  if (!targetFolder) return
  const ok = await pasteToTarget(targetFolder)
  if (ok && normRepoKey(targetFolder) === normRepoKey(activeWorkstation.value?.folderPath)) {
    await loadRootEntriesOnly()
  }
}

const handleDuplicateEntry = async (entry?: FileEntry | null) => {
  if (!entry) return
  const parentDir = getParentDirPath(entry.path)
  const ok = await duplicateEntry(entry)
  if (ok && normRepoKey(parentDir) === normRepoKey(activeWorkstation.value?.folderPath)) {
    await loadRootEntriesOnly()
  }
}

const handleRootHeaderDragOver = (e: DragEvent) => {
  if (!activeWorkstation.value?.folderPath) return
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'move'
  }
  isRootHeaderDragOver.value = true
}

const handleRootHeaderDragLeave = (e: DragEvent) => {
  const current = e.currentTarget as HTMLElement | null
  const related = e.relatedTarget as Node | null
  if (current && related && current.contains(related)) return
  isRootHeaderDragOver.value = false
}

const handleRootHeaderDrop = async (e: DragEvent) => {
  if (!activeWorkstation.value?.folderPath) return
  e.preventDefault()
  isRootHeaderDragOver.value = false
  const isDirRaw = e.dataTransfer?.getData('application/x-mytermin-isdir')
  if (isDirRaw !== '1' && isDirRaw !== '0') return
  const sourcePath = e.dataTransfer?.getData('text/plain')
  if (!sourcePath) return

  const ok = await moveEntryToFolder(sourcePath, activeWorkstation.value.folderPath, isDirRaw === '1')
  if (ok) {
    await loadRootEntriesOnly()
  }
}

const handleContainerDragOver = (e: DragEvent) => {
  if (!activeWorkstation.value?.folderPath) return
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'move'
  }
  isContainerDragOver.value = true
}

const handleContainerDragLeave = (e: DragEvent) => {
  const current = e.currentTarget as HTMLElement | null
  const related = e.relatedTarget as Node | null
  if (current && related && current.contains(related)) return
  isContainerDragOver.value = false
}

const handleContainerDrop = async (e: DragEvent) => {
  if (!activeWorkstation.value?.folderPath) return
  e.preventDefault()
  isContainerDragOver.value = false
  const isDirRaw = e.dataTransfer?.getData('application/x-mytermin-isdir')
  if (isDirRaw !== '1' && isDirRaw !== '0') return
  const sourcePath = e.dataTransfer?.getData('text/plain')
  if (!sourcePath) return

  const ok = await moveEntryToFolder(sourcePath, activeWorkstation.value.folderPath, isDirRaw === '1')
  if (ok) {
    await loadRootEntriesOnly()
  }
}

const handleContainerContextMenu = (e: MouseEvent) => {
  if (!activeWorkstation.value?.folderPath) return
  e.preventDefault()
  treeContextMenu.value = {
    visible: true,
    x: e.clientX,
    y: e.clientY,
    entry: null
  }
}

const hasBlockingModalOpen = () => {
  return (
    appDialog.value.isOpen ||
    hasAnyModal() ||
    showGitBranchModal.value ||
    showGitGraphModal.value ||
    showBranchCompareModal.value ||
    showGitActionsModal.value ||
    showGitStashModal.value
  )
}

const handleTreeKeydown = async (e: KeyboardEvent) => {
  if (e.key === 'Escape') {
    if (treeContextMenu.value.visible) {
      closeTreeContextMenu()
    }
    if (fileClipboard.value && !hasBlockingModalOpen()) {
      fileClipboard.value = null
    }
    return
  }

  if (hasBlockingModalOpen()) return

  // Scope Ctrl+C / Ctrl+X / Ctrl+V strictly to when the sidebar file tree has focus
  const treeEl = fileTreeContainerRef.value
  const activeEl = document.activeElement as HTMLElement | null
  if (!treeEl || !activeEl || !treeEl.contains(activeEl)) return

  const tag = activeEl.tagName?.toLowerCase()
  if (
    tag === 'input' ||
    tag === 'textarea' ||
    activeEl.isContentEditable ||
    activeEl.closest('.monaco-editor') ||
    activeEl.closest('.xterm')
  ) {
    return
  }

  const isCtrl = e.ctrlKey || e.metaKey
  if (!isCtrl) return

  const selectionText = typeof window !== 'undefined' ? (window.getSelection?.()?.toString() || '') : ''
  if (selectionText.length > 0 && (e.key === 'c' || e.key === 'C' || e.key === 'x' || e.key === 'X')) {
    return
  }

  if (e.key === 'c' || e.key === 'C') {
    if (selectedTreeEntry.value) {
      e.preventDefault()
      copyEntry(selectedTreeEntry.value)
    }
  } else if (e.key === 'x' || e.key === 'X') {
    if (selectedTreeEntry.value) {
      e.preventDefault()
      cutEntry(selectedTreeEntry.value)
    }
  } else if (e.key === 'v' || e.key === 'V') {
    if (fileClipboard.value) {
      e.preventDefault()
      await handlePasteEntry(selectedTreeEntry.value)
    }
  }
}

const onFileSaved = (e: Event) => {
  const detail = (e as CustomEvent<{ path?: string; gitRefreshed?: boolean }>)?.detail
  if (detail?.gitRefreshed) return
  refreshGitStatus()
}

const handleContextMenuDismiss = () => {
  if (treeContextMenu.value.visible) {
    closeTreeContextMenu()
  }
}

let activeResizeMove: ((e: MouseEvent) => void) | null = null
let activeResizeUp: (() => void) | null = null
let activeResizeBlur: (() => void) | null = null
let activeResizeKeydown: ((e: KeyboardEvent) => void) | null = null

const cleanupSidebarResizeListeners = () => {
  if (activeResizeMove) {
    window.removeEventListener('mousemove', activeResizeMove)
    activeResizeMove = null
  }
  if (activeResizeUp) {
    window.removeEventListener('mouseup', activeResizeUp)
    activeResizeUp = null
  }
  if (activeResizeBlur) {
    window.removeEventListener('blur', activeResizeBlur)
    activeResizeBlur = null
  }
  if (activeResizeKeydown) {
    window.removeEventListener('keydown', activeResizeKeydown)
    activeResizeKeydown = null
  }
  isResizingSidebar.value = false
}

onMounted(() => {
  loadRecentProjects()
  window.addEventListener('click', closeTreeContextMenu)
  window.addEventListener('blur', handleContextMenuDismiss)
  window.addEventListener('resize', handleContextMenuDismiss)
  window.addEventListener('keydown', handleTreeKeydown)
  window.addEventListener('mytermin-file-saved', onFileSaved)
})

onBeforeUnmount(() => {
  if (commitResultTimer) clearTimeout(commitResultTimer)
  cleanupSidebarResizeListeners()
  window.removeEventListener('click', closeTreeContextMenu)
  window.removeEventListener('blur', handleContextMenuDismiss)
  window.removeEventListener('resize', handleContextMenuDismiss)
  window.removeEventListener('keydown', handleTreeKeydown)
  window.removeEventListener('mytermin-file-saved', onFileSaved)
})

let lastLoadedFolder = ''
let loadFilesSeq = 0
let commitResultTimer: ReturnType<typeof setTimeout> | null = null

const normRepoKey = (p?: string | null) => (p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

const showCommitResult = (msg: string) => {
  commitResultMsg.value = msg
  if (commitResultTimer) clearTimeout(commitResultTimer)
  commitResultTimer = setTimeout(() => {
    commitResultMsg.value = null
  }, 2500)
}

const getSepForPath = (p: string) => (p.includes('\\') || /^[a-zA-Z]:/.test(p) ? '\\' : '/')

const joinEntryPath = (dir: string, leaf: string) => {
  const cleanDir = dir.replace(/[\\/]+$/, '')
  const sep = getSepForPath(dir)
  return `${cleanDir}${sep}${leaf}`
}

const validateEntryName = (raw: string): string | null => {
  const name = raw.trim()
  if (!name) return 'Nama tidak boleh kosong.'
  if (name === '.' || name === '..') return 'Nama "." atau ".." tidak diizinkan.'
  if (/[\\/]/.test(name)) return 'Nama tidak boleh mengandung slash (/ atau \\).'
  if (/[<>:"|?*\x00-\x1f]/.test(name)) return 'Nama mengandung karakter yang tidak valid (< > : " | ? *).'
  if (/[. ]$/.test(name)) return 'Nama tidak boleh diakhiri titik atau spasi.'
  return null
}

const loadRootEntriesOnly = async () => {
  const currentPath = activeWorkstation.value?.folderPath
  const seq = ++loadFilesSeq
  if (!currentPath) {
    rootEntries.value = []
    lastLoadedFolder = ''
    isLoadingRoot.value = false
    return
  }
  const targetKey = normRepoKey(currentPath)
  isLoadingRoot.value = true
  try {
    const entries = await readDirectory(currentPath)
    if (seq !== loadFilesSeq || normRepoKey(activeWorkstation.value?.folderPath) !== targetKey) {
      return
    }
    rootEntries.value = entries
  } finally {
    if (seq === loadFilesSeq) {
      isLoadingRoot.value = false
    }
  }
}

const loadProjectFiles = async () => {
  const currentPath = activeWorkstation.value?.folderPath
  const seq = ++loadFilesSeq
  if (!currentPath) {
    rootEntries.value = []
    lastLoadedFolder = ''
    isLoadingRoot.value = false
    return
  }
  const targetKey = normRepoKey(currentPath)
  isLoadingRoot.value = true
  try {
    const entries = await readDirectory(currentPath)
    if (seq !== loadFilesSeq || normRepoKey(activeWorkstation.value?.folderPath) !== targetKey) {
      return
    }
    rootEntries.value = entries
    refreshExplorerTree()
  } finally {
    if (seq === loadFilesSeq) {
      isLoadingRoot.value = false
    }
  }
  if (seq !== loadFilesSeq || normRepoKey(activeWorkstation.value?.folderPath) !== targetKey) {
    return
  }
  refreshGitStatus().catch(() => {})
}

watch(
  () => activeWorkstation.value?.folderPath,
  async (newPath) => {
    const nextKey = normRepoKey(newPath)
    if (nextKey && nextKey === lastLoadedFolder) {
      return
    }
    lastLoadedFolder = nextKey
    searchQuery.value = ''
    stagedListLimit.value = GIT_LIST_PAGE_SIZE
    unstagedListLimit.value = GIT_LIST_PAGE_SIZE
    untrackedListLimit.value = GIT_LIST_PAGE_SIZE
    // setWorkstationFolder already handles loadExpandedFolders & refreshGitStatus for this switch
    if (isSettingWorkstationFolder.value) {
      await loadRootEntriesOnly()
      refreshExplorerTree()
      return
    }
    if (newPath) {
      await loadExpandedFolders(newPath)
    }
    await loadProjectFiles()
  },
  { immediate: true }
)

// Targeted root invalidation: reload root hanya saat isi root berubah
watch(
  () => {
    const key = normRepoKey(activeWorkstation.value?.folderPath)
    return key ? (explorerDirtyFolders.value[key] || 0) : 0
  },
  async (ver, prev) => {
    if (ver === prev || !activeWorkstation.value?.folderPath) return
    await loadRootEntriesOnly()
  }
)

const handleOpenFolder = async () => {
  const folder = await pickFolder()
  if (folder) {
    const prevKey = normRepoKey(activeWorkstation.value?.folderPath)
    await setWorkstationFolder(folder)
    if (normRepoKey(folder) === prevKey) {
      await loadProjectFiles()
    }
  }
}

const handleSelectFile = (entry: FileEntry) => {
  selectedTreeEntry.value = entry
  openFile(entry.path)
}

const handleOpenTerminalAtFolder = (dirPath: string) => {
  const folderName = dirPath.split(/[\\/]/).pop() || 'Terminal'
  addTerminal({
    title: folderName,
    cwd: dirPath
  })
}

// Git Actions
const handleCommit = async () => {
  if (!commitMessage.value.trim() || isCommitting.value) return
  isCommitting.value = true
  commitResultMsg.value = null

  try {
    const res = await gitCommit(commitMessage.value.trim())
    if (res.success) {
      commitMessage.value = ''
      showCommitResult('Commit berhasil!')
    } else {
      await showAppAlert(`Gagal commit: ${res.error}`, 'Git Commit Error')
    }
  } finally {
    isCommitting.value = false
  }
}

const handleOpenDiff = async (relPath: string) => {
  const root = activeWorkstation.value?.folderPath
  if (!root) return
  const sep = getSepForPath(root)
  const fullPath = `${root.replace(/[\\/]+$/, '')}${sep}${relPath.replace(/^[\\/]+/, '').replace(/[\\/]/g, sep)}`
  const normRel = relPath.replace(/\\/g, '/').toLowerCase()
  const isUntracked = (gitOverview.value.untracked || []).some(
    u => u.path.replace(/\\/g, '/').toLowerCase() === normRel
  )
  const indexContent = isUntracked ? '' : await getFileIndex(relPath)
  await openGitDiffTab(fullPath, relPath, indexContent)
}

const handlePush = async () => {
  if (isPushing.value) return
  isPushing.value = true
  try {
    const res = await pushGit()
    if (res.success) {
      showCommitResult('Push berhasil!')
    } else {
      await showAppAlert(`Push gagal: ${res.error}`, 'Git Push Error')
    }
  } finally {
    isPushing.value = false
  }
}

const handlePull = async () => {
  if (isPulling.value) return
  isPulling.value = true
  try {
    const res = await pullGit()
    if (res.success) {
      showCommitResult('Pull berhasil!')
    } else {
      await showAppAlert(`Pull gagal: ${res.error}`, 'Git Pull Error')
    }
  } finally {
    isPulling.value = false
  }
}

const openBranchModal = async () => {
  await fetchBranches()
  openSharedBranchModal('branches')
}

const openWorktreesModal = async () => {
  await fetchBranches()
  openSharedBranchModal('worktrees')
}

const isFetchingGit = ref(false)
const isAmending = ref(false)
const isUndoing = ref(false)
const { fetchAll, aheadBehind, amendCommit, undoLastCommit } = useGitExtras()

const handleFetch = async () => {
  if (isFetchingGit.value) return
  isFetchingGit.value = true
  try {
    await fetchAll()
  } finally {
    isFetchingGit.value = false
  }
}

const handleAmend = async () => {
  if (isAmending.value) return
  isAmending.value = true
  try {
    // Pesan yang diketik ikut dipakai agar amend tidak perlu dialog tambahan.
    const res = await amendCommit(commitMessage.value.trim() || undefined)
    if (res !== null) {
      commitMessage.value = ''
    }
  } finally {
    isAmending.value = false
  }
}

const handleUndoCommit = async () => {
  if (isUndoing.value) return
  const confirmed = await showAppConfirm(
    'Batalkan commit terakhir? Perubahan berkas tetap tersimpan di staging (git reset --soft HEAD~1).',
    'Undo Commit',
    'warning',
    'Undo'
  )
  if (!confirmed) return
  isUndoing.value = true
  try {
    await undoLastCommit()
  } finally {
    isUndoing.value = false
  }
}

const handleStageFolder = async (files: string[]) => {
  const root = activeWorkstation.value?.folderPath
  if (!root || files.length === 0) return
  try {
    await invoke('git_stage_many', { repoPath: root, relPaths: files })
  } catch (err: any) {
    await showAppAlert(`Gagal stage folder:\n${err?.message || err}`, 'Git Stage Error')
  } finally {
    await refreshGitStatus()
  }
}

const handleUnstageFolder = async (files: string[]) => {
  const root = activeWorkstation.value?.folderPath
  if (!root || files.length === 0) return
  try {
    await invoke('git_unstage_many', { repoPath: root, relPaths: files })
  } catch (err: any) {
    await showAppAlert(`Gagal unstage folder:\n${err?.message || err}`, 'Git Unstage Error')
  } finally {
    await refreshGitStatus()
  }
}

const handleDiscardFolder = async (payload: { folderName: string; files: { path: string; isUntracked: boolean }[] }) => {
  const root = activeWorkstation.value?.folderPath
  if (!root || payload.files.length === 0) return
  const confirmed = await showAppConfirm(
    `Apakah Anda yakin ingin membuang semua perubahan (${payload.files.length} file) di folder "${payload.folderName}"? Tindakan ini tidak dapat dibatalkan.`,
    'Discard Folder',
    'destructive',
    'Discard Semua'
  )
  if (!confirmed) return

  const sep = getSepForPath(root)
  const normRoot = root.replace(/[\\/]+$/, '')
  const hasUntracked = payload.files.some(f => f.isUntracked)

  try {
    await invoke('git_discard_many', {
      repoPath: root,
      items: payload.files.map(f => ({ path: f.path, is_untracked: f.isUntracked }))
    })
    const reloadPromises: Promise<unknown>[] = []
    for (const file of payload.files) {
      const fullPath = `${normRoot}${sep}${file.path.replace(/[\\/]/g, sep)}`
      if (file.isUntracked) {
        closeFilesMatching(fullPath)
        refreshFolder(getParentDirPath(fullPath))
      } else {
        reloadPromises.push(reloadFileIfClean(fullPath))
      }
    }
    await Promise.all(reloadPromises)
    if (hasUntracked) {
      scanProjectFiles(true).catch(() => {})
    }
  } catch (err: any) {
    await showAppAlert(`Gagal discard folder:\n${err?.message || err}`, 'Git Discard Error')
  } finally {
    await refreshGitStatus()
  }
}

const toggleHistory = async () => {
  showCommitHistory.value = !showCommitHistory.value
  if (showCommitHistory.value) {
    await fetchCommitLogs()
  }
}

// File Operations
const handleNewFile = async (parentPath?: string) => {
  const root = parentPath || activeWorkstation.value?.folderPath
  if (!root) return
  const name = await showAppPrompt(
    'Masukkan nama file baru beserta ekstensi:',
    '',
    'contoh: index.ts, style.css',
    'Buat File Baru',
    'Buat'
  )
  if (name === null) return
  const validationError = validateEntryName(name)
  if (validationError) {
    await showAppAlert(validationError, 'Nama File Tidak Valid')
    return
  }

  const fullPath = joinEntryPath(root, name.trim())
  const ok = await createFile(fullPath)
  if (ok) {
    if (normRepoKey(root) === normRepoKey(activeWorkstation.value?.folderPath)) {
      await loadRootEntriesOnly()
    }
    await openFile(fullPath)
  }
}

const handleNewFolder = async (parentPath?: string) => {
  const root = parentPath || activeWorkstation.value?.folderPath
  if (!root) return
  const name = await showAppPrompt(
    'Masukkan nama folder baru:',
    '',
    'contoh: components, utils',
    'Buat Folder Baru',
    'Buat'
  )
  if (name === null) return
  const validationError = validateEntryName(name)
  if (validationError) {
    await showAppAlert(validationError, 'Nama Folder Tidak Valid')
    return
  }

  const fullPath = joinEntryPath(root, name.trim())
  const ok = await createFolder(fullPath)
  if (ok && normRepoKey(root) === normRepoKey(activeWorkstation.value?.folderPath)) {
    await loadRootEntriesOnly()
  }
}

const collapseAllFolders = () => {
  collapseAllFoldersAction(activeWorkstation.value?.folderPath)
}

const handleRenameEntry = async (entry: FileEntry) => {
  const newName = await showAppPrompt(
    `Ubah nama "${entry.name}" menjadi:`,
    entry.name,
    '',
    'Ubah Nama',
    'Ubah'
  )
  if (newName === null) return
  const trimmed = newName.trim()
  if (trimmed === entry.name) return
  const validationError = validateEntryName(trimmed)
  if (validationError) {
    await showAppAlert(validationError, 'Nama Tidak Valid')
    return
  }

  const parentDir = getParentDirPath(entry.path)
  const newPath = joinEntryPath(parentDir, trimmed)
  const ok = await renamePath(entry.path, newPath)
  if (ok && normRepoKey(parentDir) === normRepoKey(activeWorkstation.value?.folderPath)) {
    await loadRootEntriesOnly()
  }
}

const handleDeleteEntry = async (entry: FileEntry) => {
  const typeStr = entry.is_dir ? 'folder' : 'file'
  const ok = await showAppConfirm(
    `Yakin ingin menghapus ${typeStr} "${entry.name}" secara permanen? Tindakan ini tidak dapat dibatalkan.`,
    `Hapus ${typeStr.charAt(0).toUpperCase() + typeStr.slice(1)}`,
    'destructive',
    'Hapus'
  )
  if (!ok) return

  const parentDir = getParentDirPath(entry.path)
  const success = await deletePath(entry.path)
  if (success && normRepoKey(parentDir) === normRepoKey(activeWorkstation.value?.folderPath)) {
    await loadRootEntriesOnly()
  }
}

const handleCopyPath = async (path: string) => {
  if (!path) return
  try {
    await copyToClipboard(path)
  } catch {
    try {
      await navigator.clipboard.writeText(path)
    } catch {
      // Clipboard API unavailable
    }
  }
}

const getRelativeFromActiveRoot = (entry: FileEntry): string => {
  const root = (activeWorkstation.value.folderPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const norm = entry.path.replace(/\\/g, '/')
  if (root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return norm.slice(root.length + 1)
  }
  return entry.name
}

const handleCopyRelativePath = async (entry?: FileEntry | null) => {
  if (!entry) return
  await handleCopyPath(getRelativeFromActiveRoot(entry))
}

const handleAddToGitignore = async (entry?: FileEntry | null) => {
  if (!entry || !activeWorkstation.value.folderPath) return
  const root = activeWorkstation.value.folderPath.replace(/[\\/]+$/, '')
  let rel = getRelativeFromActiveRoot(entry)
  if (entry.is_dir && !rel.endsWith('/')) {
    rel += '/'
  }

  const gitignorePath = joinEntryPath(root, '.gitignore')
  try {
    const exists = await invoke<boolean>('path_exists', { path: gitignorePath })
    let currentContent = ''
    if (exists) {
      // Jangan menimpa .gitignore jika read gagal karena error tak terduga (mis. permission/encoding)
      currentContent = await invoke<string>('read_file_content', { path: gitignorePath })
    }

    const eol = currentContent.includes('\r\n') ? '\r\n' : '\n'
    const lines = currentContent.split(/\r?\n/).map(l => l.trim())
    if (!lines.includes(rel)) {
      const separator = !currentContent ? '' : /\r?\n$/.test(currentContent) ? '' : eol
      const newContent = currentContent
        ? `${currentContent}${separator}${rel}${eol}`
        : `${rel}${eol}`
      await invoke('save_file_content', { path: gitignorePath, content: newContent })
      await refreshGitStatus()
      if (!exists) {
        await loadRootEntriesOnly()
      }
    }
  } catch (err: any) {
    console.error('Failed to update .gitignore:', err)
    await showAppAlert(`Gagal memperbarui .gitignore: ${err?.message || err}`, 'Gitignore Error')
  }
}

const handleSearchInFolder = (entry?: FileEntry | null) => {
  if (!entry) return
  const rel = getRelativeFromActiveRoot(entry)

  activeTab.value = 'search'
  nextTick(() => {
    window.dispatchEvent(new CustomEvent('search-in-folder', { detail: `./${rel}` }))
  })
}

const handleTreeContextAction = (payload: { action: string; entry: FileEntry; x: number; y: number }) => {
  selectedTreeEntry.value = payload.entry
  treeContextMenu.value = {
    visible: true,
    x: payload.x,
    y: payload.y,
    entry: payload.entry
  }
}

const filteredEntries = computed(() => {
  let list = rootEntries.value
  if (filterOnlyGitChanges.value && activeWorkstation.value.folderPath) {
    const root = activeWorkstation.value.folderPath
    list = list.filter((e) => isEntryOrChildrenChanged(e, root))
  }
  if (!searchQuery.value.trim()) return list
  const query = searchQuery.value.toLowerCase()
  return list.filter((e) => e.name.toLowerCase().includes(query))
})

// Terminal Renaming
const startRename = (termId: string, currentTitle: string) => {
  editingTermId.value = termId
  editingTitle.value = currentTitle
  nextTick(() => {
    const input = document.getElementById(`sidebar-rename-input-${termId}`)
    input?.focus()
  })
}

const finishRename = (termId: string) => {
  if (editingTermId.value !== termId) return
  editingTermId.value = null
  if (editingTitle.value.trim()) {
    renameTerminal(termId, editingTitle.value.trim())
  }
}

// Sidebar Resizing
const SIDEBAR_WIDTH_KEY = 'mytermin_sidebar_width_v1'
const DEFAULT_SIDEBAR_WIDTH = 264
const MIN_SIDEBAR_WIDTH = 190
const MAX_SIDEBAR_WIDTH = 600

const sidebarWidth = useState<number>('sidebar-width', () => {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(SIDEBAR_WIDTH_KEY)
    if (saved) {
      const val = Number(saved)
      if (!isNaN(val) && val >= MIN_SIDEBAR_WIDTH && val <= MAX_SIDEBAR_WIDTH) {
        return val
      }
    }
  }
  return DEFAULT_SIDEBAR_WIDTH
})
const isResizingSidebar = ref(false)

const startSidebarResize = (e: MouseEvent) => {
  e.preventDefault()
  cleanupSidebarResizeListeners()
  isResizingSidebar.value = true
  const startX = e.clientX
  const startWidth = sidebarWidth.value

  activeResizeMove = (moveEvent: MouseEvent) => {
    if (!isResizingSidebar.value) return
    if (moveEvent.buttons === 0) {
      cleanupSidebarResizeListeners()
      return
    }
    const deltaX = moveEvent.clientX - startX
    const targetWidth = Math.min(Math.max(startWidth + deltaX, MIN_SIDEBAR_WIDTH), MAX_SIDEBAR_WIDTH)
    sidebarWidth.value = Math.round(targetWidth)
  }

  activeResizeUp = () => {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth.value))
    }
    cleanupSidebarResizeListeners()
  }

  activeResizeBlur = () => {
    cleanupSidebarResizeListeners()
  }

  activeResizeKeydown = (keyEvent: KeyboardEvent) => {
    if (keyEvent.key === 'Escape') {
      cleanupSidebarResizeListeners()
    }
  }

  window.addEventListener('mousemove', activeResizeMove)
  window.addEventListener('mouseup', activeResizeUp)
  window.addEventListener('blur', activeResizeBlur)
  window.addEventListener('keydown', activeResizeKeydown)
}

const resetSidebarWidth = () => {
  sidebarWidth.value = DEFAULT_SIDEBAR_WIDTH
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(DEFAULT_SIDEBAR_WIDTH))
  }
}
</script>

<template>
  <aside
    :class="[
      'h-full bg-[#12131a] border-r border-border flex flex-col select-none z-20 flex-shrink-0 relative',
      isResizingSidebar ? 'transition-none' : 'transition-[width] duration-200',
      !isSidebarOpen && 'w-12'
    ]"
    :style="isSidebarOpen ? { width: `${sidebarWidth}px` } : {}"
  >
    <!-- Sidebar Top Header -->
    <div class="flex items-center justify-between h-10 px-2.5 border-b border-border bg-[#0f1016]">
      <div v-if="isSidebarOpen" class="flex items-center gap-1.5 overflow-hidden">
        <FolderKanban v-if="activeTab === 'explorer'" class="w-4 h-4 text-primary flex-shrink-0" />
        <Search v-else-if="activeTab === 'search'" class="w-4 h-4 text-primary flex-shrink-0" />
        <GitBranch v-else-if="activeTab === 'git'" class="w-4 h-4 text-primary flex-shrink-0" />
        <Terminal v-else class="w-4 h-4 text-primary flex-shrink-0" />
        <span class="text-xs font-bold uppercase tracking-wider text-muted-foreground truncate">
          {{ activeTab === 'explorer' ? 'Explorer' : activeTab === 'search' ? 'Search' : activeTab === 'git' ? 'Source Control' : 'Terminals' }}
        </span>
      </div>

      <div v-else class="w-full flex justify-center">
        <UiTooltip text="Buka Sidebar" side="right">
          <button class="p-1 hover:bg-accent rounded text-primary transition-colors cursor-pointer" @click="toggleSidebar">
            <FolderKanban class="w-4 h-4 text-primary" />
          </button>
        </UiTooltip>
      </div>

      <!-- Header Actions -->
      <div v-if="isSidebarOpen" class="flex items-center gap-0.5">
        <template v-if="activeTab === 'explorer' && activeWorkstation.folderPath">
          <UiTooltip text="File Baru" side="bottom" class="flex-shrink-0">
            <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="handleNewFile()">
              <FilePlus class="w-3.5 h-3.5" />
            </button>
          </UiTooltip>
          <UiTooltip text="Folder Baru" side="bottom" class="flex-shrink-0">
            <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="handleNewFolder()">
              <FolderPlus class="w-3.5 h-3.5" />
            </button>
          </UiTooltip>
          <UiTooltip text="Refresh Explorer & Git Status" side="bottom" class="flex-shrink-0">
            <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="loadProjectFiles">
              <RefreshCw :class="['w-3.5 h-3.5', isLoadingRoot && 'animate-spin']" />
            </button>
          </UiTooltip>
        </template>

        <template v-else-if="activeTab === 'git' && activeWorkstation.folderPath">
          <UiTooltip text="Refresh Git Status" side="bottom" class="flex-shrink-0">
            <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="refreshGitStatus">
              <RefreshCw class="w-3.5 h-3.5" />
            </button>
          </UiTooltip>
        </template>

        <UiTooltip text="Toggle Sidebar" side="bottom" class="flex-shrink-0">
          <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="toggleSidebar">
            <ChevronLeft class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>
      <div v-else>
        <UiTooltip text="Buka Sidebar" side="right" class="flex-shrink-0">
          <button class="p-1 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors" @click="toggleSidebar">
            <ChevronRight class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>
    </div>

    <!-- Mode Selector Tab (Expanded Sidebar) -->
    <div v-if="isSidebarOpen" class="flex border-b border-border bg-[#0d0e14]">
      <button
        :class="[
          'flex-1 py-1.5 text-[11px] font-medium transition-colors border-b-2 text-center',
          activeTab === 'explorer'
            ? 'border-primary text-foreground bg-[#14151f]'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        ]"
        @click="activeTab = 'explorer'"
      >
        Files
      </button>

      <!-- Search Tab -->
      <button
        :class="[
          'flex-1 py-1.5 text-[11px] font-medium transition-colors border-b-2 text-center',
          activeTab === 'search'
            ? 'border-primary text-foreground bg-[#14151f]'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        ]"
        @click="activeTab = 'search'"
      >
        Search
      </button>

      <!-- Git Tab -->
      <button
        :class="[
          'flex-1 py-1.5 text-[11px] font-medium transition-colors border-b-2 text-center relative',
          activeTab === 'git'
            ? 'border-primary text-foreground bg-[#14151f]'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        ]"
        @click="activeTab = 'git'"
      >
        Git
        <span
          v-if="changedFilesList.length > 0"
          class="ml-1 px-1 py-0.2 bg-primary/20 text-primary rounded-full text-[9px] font-mono font-bold"
        >
          {{ changedFilesList.length }}
        </span>
      </button>

      <!-- Terminals Tab -->
      <button
        :class="[
          'flex-1 py-1.5 text-[11px] font-medium transition-colors border-b-2 text-center relative',
          activeTab === 'terminals'
            ? 'border-primary text-foreground bg-[#14151f]'
            : 'border-transparent text-muted-foreground hover:text-foreground'
        ]"
        @click="activeTab = 'terminals'"
      >
        Term ({{ terminals.length }})
        <span
          v-if="Object.keys(backgroundAlerts).length > 0"
          class="absolute right-1 top-1.5 w-1.5 h-1.5 rounded-full bg-amber-400"
        />
      </button>
    </div>

    <!-- Mini Mode Icon Bar (Collapsed Sidebar) -->
    <div v-else class="flex flex-col items-center gap-2 py-3">
      <UiTooltip text="File Explorer" side="right">
        <button :class="[ 'p-2 rounded-md transition-colors', activeTab === 'explorer' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground' ]" @click="activeTab = 'explorer'; toggleSidebar()">
          <FolderOpen class="w-4 h-4" />
        </button>
      </UiTooltip>

      <UiTooltip text="Search (Ctrl+Shift+F)" side="right">
        <button :class="[ 'p-2 rounded-md transition-colors', activeTab === 'search' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground' ]" @click="activeTab = 'search'; toggleSidebar()">
          <Search class="w-4 h-4" />
        </button>
      </UiTooltip>

      <UiTooltip text="Source Control (Git)" side="right">
        <button :class="[ 'p-2 rounded-md transition-colors relative', activeTab === 'git' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground' ]" @click="activeTab = 'git'; toggleSidebar()">
          <GitBranch class="w-4 h-4" />
          <span
            v-if="changedFilesList.length > 0"
            class="absolute top-1 right-1 w-2 h-2 rounded-full bg-primary"
          />
        </button>
      </UiTooltip>

      <UiTooltip text="Terminals" side="right">


        <button :class="[ 'p-2 rounded-md transition-colors relative', activeTab === 'terminals' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground' ]" @click="activeTab = 'terminals'; toggleSidebar()">
        <Terminal class="w-4 h-4" />
        <span
          v-if="Object.keys(backgroundAlerts).length > 0"
          class="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400"
        />
      </button>


      </UiTooltip>
    </div>

    <!-- Tab 1: Project Explorer -->
    <div v-if="isSidebarOpen && activeTab === 'explorer'" class="flex-1 overflow-y-auto flex flex-col">
      <!-- Folder Header / Open Folder Prompt -->
      <div
        class="p-2 border-b border-border/50 bg-[#101118] transition-colors"
        :class="{ 'ring-1 ring-primary/60 bg-primary/10': isRootHeaderDragOver }"
        @dragover="handleRootHeaderDragOver"
        @dragleave="handleRootHeaderDragLeave"
        @drop="handleRootHeaderDrop"
      >
        <div v-if="activeWorkstation.folderPath" class="flex items-center justify-between">
          <div class="flex items-center gap-1.5 min-w-0 flex-1">
            <FolderOpen class="w-3.5 h-3.5 text-primary flex-shrink-0" />
            <UiTooltip :text="activeWorkstation.folderPath" side="right" class="contents">
              <span class="text-xs font-semibold text-foreground truncate">
                {{ activeWorkstation.name }}
              </span>
            </UiTooltip>
          </div>
          <div class="flex items-center gap-0.5 ml-1 flex-shrink-0">
            <UiTooltip text="File Baru di Root" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                @click="handleNewFile()"
              >
                <FilePlus class="w-3.5 h-3.5 text-sky-400" />
              </button>
            </UiTooltip>
            <UiTooltip text="Folder Baru di Root" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                @click="handleNewFolder()"
              >
                <FolderPlus class="w-3.5 h-3.5 text-amber-400" />
              </button>
            </UiTooltip>
            <UiTooltip text="Tutup Semua Folder (Collapse All)" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                @click="collapseAllFolders()"
              >
                <FolderMinus class="w-3.5 h-3.5 text-indigo-400" />
              </button>
            </UiTooltip>
            <UiTooltip :text="filterOnlyGitChanges ? 'Tampilkan Semua Berkas' : 'Hanya Berkas Berubah (Git)'" side="bottom">
              <button
                :class="[
                  'p-1 rounded transition-colors',
                  filterOnlyGitChanges ? 'bg-amber-400/20 text-amber-400 font-bold' : 'hover:bg-accent text-muted-foreground hover:text-foreground'
                ]"
                @click="filterOnlyGitChanges = !filterOnlyGitChanges"
              >
                <GitCompare class="w-3.5 h-3.5" />
              </button>
            </UiTooltip>
            <UiTooltip text="Refresh Berkas" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                @click="loadProjectFiles()"
              >
                <RefreshCw class="w-3.5 h-3.5" />
              </button>
            </UiTooltip>
            <UiTooltip text="Ganti Folder Project" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-primary transition-colors font-medium text-[10px]"
                @click="handleOpenFolder()"
              >
                Ganti
              </button>
            </UiTooltip>
          </div>
        </div>

        <div v-else class="py-2 text-center">
          <button
            class="w-full flex items-center justify-center gap-1.5 py-1.5 px-2 bg-primary/20 hover:bg-primary/30 text-primary rounded text-xs font-medium transition-colors"
            @click="handleOpenFolder"
          >
            <FolderOpen class="w-3.5 h-3.5" />
            <span>Buka Folder Project</span>
          </button>
        </div>
      </div>

      <!-- Search Input Filter -->
      <div v-if="activeWorkstation.folderPath" class="px-2 py-1 border-b border-border/40 bg-[#0d0e14]">
        <div class="flex items-center gap-1 bg-[#181924] px-2 py-1 rounded text-xs border border-border/50">
          <Search class="w-3 h-3 text-muted-foreground flex-shrink-0" />
          <input
            v-model="searchQuery"
            type="text"
            placeholder="Filter file..."
            class="bg-transparent border-none outline-none text-[11px] text-foreground placeholder:text-muted-foreground w-full"
          />
        </div>
      </div>

      <!-- File Tree Container -->
      <div
        ref="fileTreeContainerRef"
        tabindex="-1"
        class="flex-1 overflow-y-auto p-1 font-mono transition-colors relative outline-none"
        :class="{ 'ring-1 ring-primary/40 bg-primary/5': isContainerDragOver }"
        @dragover="handleContainerDragOver"
        @dragleave="handleContainerDragLeave"
        @drop="handleContainerDrop"
        @contextmenu.self="handleContainerContextMenu"
        @mousedown="fileTreeContainerRef?.focus({ preventScroll: true })"
      >
        <div v-if="isLoadingRoot" class="p-4 text-center text-xs text-muted-foreground">
          Memuat file project...
        </div>
        <div v-else-if="!activeWorkstation.folderPath" class="p-3 space-y-3 font-sans">
          <div class="text-xs text-muted-foreground">
            Belum ada folder project terbuka
          </div>

          <!-- Recent Projects Section -->
          <div v-if="recentProjects.length > 0" class="space-y-2 pt-2 border-t border-border/40">
            <div class="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              <div class="flex items-center gap-1.5">
                <Clock class="w-3.5 h-3.5 text-primary" />
                <span>Project yang Pernah Dibuka</span>
              </div>
              <span class="px-1.5 py-0.2 rounded bg-muted/60 text-[9px] font-mono">{{ recentProjects.length }}</span>
            </div>

            <div class="space-y-1 max-h-80 overflow-y-auto no-scrollbar">
              <div
                v-for="rec in recentProjects"
                :key="rec.path"
                class="group flex items-center justify-between p-2 rounded bg-[#161722] hover:bg-[#1f2030] cursor-pointer transition-colors border border-border/40"
                @click="setWorkstationFolder(rec.path)"
              >
                <div class="min-w-0 flex-1 pr-1">
                  <div class="text-xs font-medium text-foreground truncate">{{ rec.name }}</div>
                  <div :title="rec.path" class="text-[10px] text-muted-foreground/60 truncate font-mono">
                    {{ rec.path }}
                  </div>
                </div>
                <button
                  title="Hapus dari Riwayat"
                  class="p-1 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive opacity-0 group-hover:opacity-100 transition-opacity"
                  @click.stop="removeRecentProject(rec.path)"
                >
                  <X class="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        </div>
        <div v-else-if="filteredEntries.length === 0" class="p-4 text-center text-xs text-muted-foreground">
          Tidak ada file ditemukan
        </div>
        <FileTreeNode
          v-for="entry in filteredEntries"
          v-else
          :key="entry.path"
          :entry="entry"
          :root-path="activeWorkstation.folderPath"
          @select-file="handleSelectFile"
          @open-terminal-here="handleOpenTerminalAtFolder"
          @refresh-tree="loadRootEntriesOnly"
          @action-context="handleTreeContextAction"
        />
      </div>
    </div>

    <!-- Tab 2: VS Code-Style Search & Replace -->
    <div v-if="isSidebarOpen && activeTab === 'search'" class="flex-1 overflow-hidden flex flex-col">
      <SidebarSearchPane />
    </div>

    <!-- Tab 3: Source Control (Git) View -->
    <div v-if="isSidebarOpen && activeTab === 'git'" class="flex-1 overflow-hidden flex flex-col p-2 space-y-3 font-sans min-h-0">
      <div v-if="!activeWorkstation.folderPath" class="p-4 text-center text-xs text-muted-foreground">
        Buka folder project untuk menggunakan Git.
      </div>

      <template v-else>
        <!-- Branch & Sync Header Toolbar -->
        <div class="flex flex-col gap-1.5 p-2 rounded bg-[#161722] border border-border/50 text-xs font-mono flex-shrink-0">
          <!-- Branch Switcher Trigger -->
          <UiTooltip text="Klik untuk beralih atau membuat branch" side="bottom" class="w-full">
            <button class="flex items-center justify-between w-full text-primary hover:text-primary/80 transition-colors min-w-0 font-medium py-0.5" @click="openBranchModal">
              <div class="flex items-center gap-1.5 min-w-0 truncate">
                <GitBranch class="w-3.5 h-3.5 flex-shrink-0" />
                <span class="truncate font-semibold">{{ gitBranch || 'Branch' }}</span>
                <UiTooltip v-if="aheadBehind?.has_upstream" :text="`vs ${aheadBehind.upstream}: ${aheadBehind.ahead} ahead, ${aheadBehind.behind} behind`" side="bottom" class="contents">
                  <span class="flex shrink-0 items-center gap-1 text-[10px]">
                    <span v-if="aheadBehind.ahead > 0" class="text-emerald-400">↑{{ aheadBehind.ahead }}</span>
                    <span v-if="aheadBehind.behind > 0" class="text-amber-400">↓{{ aheadBehind.behind }}</span>
                  </span>
                </UiTooltip>
              </div>
              <ChevronDown class="w-3 h-3 flex-shrink-0 opacity-60 ml-1" />
            </button>
          </UiTooltip>

          <!-- Push, Pull, Refresh Actions -->
          <div class="flex items-center justify-between pt-1.5 border-t border-border/40">
            <!-- Git Graph Button -->
            <UiTooltip text="Buka Visual Git Commit Graph" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-primary transition-colors cursor-pointer" @click="showGitGraphModal = true">
                <GitCommit class="w-3.5 h-3.5 text-primary" />
              </button>
            </UiTooltip>

            <!-- Branch Compare Button -->
            <UiTooltip text="Buka Branch Compare & Diff" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-primary transition-colors cursor-pointer" @click="showBranchCompareModal = true">
                <GitCompare class="w-3.5 h-3.5 text-indigo-400" />
              </button>
            </UiTooltip>

            <!-- Worktrees Button -->
            <UiTooltip text="Kelola Git Worktrees Paralel" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-emerald-400 transition-colors cursor-pointer" @click="openWorktreesModal">
                <FolderGit2 class="w-3.5 h-3.5 text-emerald-400" />
              </button>
            </UiTooltip>

            <!-- GitHub / GitLab CI/CD Button -->
            <UiTooltip :text="`Buka CI/CD Pipelines (GitHub & GitLab)${actionsRunningCount > 0 ? ` (${actionsRunningCount} running)` : ''}`" side="bottom">
              <button
                class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-indigo-400 transition-colors cursor-pointer relative"
                @click="showGitActionsModal = true"
              >
                <PlayCircle class="w-3.5 h-3.5" :class="actionsRunningCount > 0 ? 'text-sky-400' : 'text-indigo-400'" />
                <span v-if="actionsRunningCount > 0" class="absolute -top-0.5 -right-0.5 flex h-2 w-2 z-10 pointer-events-none">
                  <span class="absolute inline-flex h-full w-full rounded-full bg-sky-400 opacity-50"></span>
                  <span class="relative inline-flex rounded-full h-2 w-2 bg-sky-500"></span>
                </span>
              </button>
            </UiTooltip>

            <!-- Toggle Tree vs List View -->
            <UiTooltip :text="gitViewMode === 'tree' ? 'Ganti ke Tampilan Daftar (List View)' : 'Ganti ke Tampilan Pohon Folder (Tree View)'" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" @click="gitViewMode = gitViewMode === 'tree' ? 'list' : 'tree'">
                <Network v-if="gitViewMode === 'tree'" class="w-3.5 h-3.5 text-primary" />
                <List v-else class="w-3.5 h-3.5" />
              </button>
            </UiTooltip>

            <UiTooltip :text="isFetchingGit ? 'Fetching...' : 'Fetch dari remote (git fetch --all --prune)'" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" :disabled="isFetchingGit" @click="handleFetch">
                <CloudDownload :class="['w-3.5 h-3.5', isFetchingGit && 'opacity-60 text-primary']" />
              </button>
            </UiTooltip>

            <UiTooltip text="Kelola Stash & Tag" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" @click="showGitStashModal = true">
                <Archive class="w-3.5 h-3.5 text-amber-400" />
              </button>
            </UiTooltip>

            <UiTooltip text="Pull Perubahan Remote (git pull)" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" :disabled="isPulling" @click="handlePull">
                <DownloadCloud :class="['w-3.5 h-3.5', isPulling && 'opacity-60 text-primary']" />
              </button>
            </UiTooltip>

            <UiTooltip text="Push Commit ke Remote (git push)" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" :disabled="isPushing" @click="handlePush">
                <UploadCloud :class="['w-3.5 h-3.5', isPushing && 'opacity-60 text-primary']" />
              </button>
            </UiTooltip>

            <UiTooltip text="Refresh Git Status" side="bottom">
              <button class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors" @click="refreshGitStatus">
                <RefreshCw class="w-3.5 h-3.5" />
              </button>
            </UiTooltip>
          </div>
        </div>

        <!-- Quick Commit Box -->
        <div class="space-y-1.5 flex-shrink-0">
          <textarea
            v-model="commitMessage"
            rows="2"
            placeholder="Pesan commit (Ctrl+Enter)..."
            class="w-full bg-[#0d0e14] border border-border/70 rounded p-2 text-xs text-foreground placeholder:text-muted-foreground outline-none resize-none focus:border-primary font-mono"
            @keydown.ctrl.enter="handleCommit"
          />

          <div class="flex items-center gap-1.5">
            <button
              class="flex-1 h-7.5 px-2.5 rounded bg-primary hover:bg-primary/90 disabled:opacity-40 text-primary-foreground text-xs font-medium flex items-center justify-center gap-1.5 transition-colors shadow-xs whitespace-nowrap cursor-pointer disabled:cursor-not-allowed"
              :disabled="!commitMessage.trim() || isCommitting"
              title="Commit Perubahan (Ctrl+Enter)"
              @click="handleCommit"
            >
              <Loader2 v-if="isCommitting" class="w-3.5 h-3.5 animate-spin shrink-0" />
              <GitCommit v-else class="w-3.5 h-3.5 shrink-0" />
              <span class="truncate">{{ isCommitting ? 'Menyimpan...' : 'Commit' }}</span>
            </button>
            <UiTooltip text="Amend commit terakhir dengan pesan yang sama" side="bottom">
              <button
                class="h-7.5 shrink-0 rounded border border-border/60 px-2.5 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                :disabled="isAmending"
                @click="handleAmend"
              >
                Amend
              </button>
            </UiTooltip>
            <UiTooltip text="Batalkan commit terakhir tanpa menghapus perubahan kode (git reset --soft HEAD~1)" side="bottom">
              <button
                class="h-7.5 shrink-0 rounded border border-border/60 px-2.5 text-[11px] text-muted-foreground transition-colors hover:bg-rose-500/20 hover:text-rose-300 hover:border-rose-500/40 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                :disabled="isUndoing"
                @click="handleUndoCommit"
              >
                Undo
              </button>
            </UiTooltip>
          </div>

          <div v-if="commitResultMsg" class="text-[11px] text-emerald-400 text-center font-mono py-0.5">
            {{ commitResultMsg }}
          </div>
        </div>

        <!-- Staged Changes Section (if any) -->
        <div v-if="gitOverview.staged.length > 0" class="space-y-1">
          <div class="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground tracking-wider">
            <span>Staged Changes ({{ gitOverview.staged.length }})</span>
            <UiTooltip text="Unstage Semua" side="left">

              <button class="hover:text-foreground text-[10px] flex items-center gap-0.5 p-0.5" @click="unstageAll">
              <Minus class="w-3 h-3" />
              <span>Unstage All</span>
            </button>

            </UiTooltip>
          </div>

          <!-- Tree View -->
          <div v-if="gitViewMode === 'tree'" class="space-y-0.5">
            <GitFileTreeItem
              v-for="node in stagedTree"
              :key="`staged-tree-${node.path}`"
              :node="node"
              mode="staged"
              @open-diff="handleOpenDiff"
              @unstage="unstageFile"
              @unstage-folder="handleUnstageFolder"
            />
          </div>

          <!-- List View -->
          <div v-else class="space-y-0.5 font-mono">
            <div
              v-for="row in stagedListItems"
              :key="`staged-${row.item.path}`"
              :title="`Klik untuk melihat Diff: ${row.item.path}`"
              class="group flex items-center justify-between p-1 rounded hover:bg-[#181924] cursor-pointer text-xs transition-colors"
              @click="handleOpenDiff(row.item.path)"
            >
              <div class="flex items-center gap-1.5 min-w-0 flex-1">
                <component :is="row.iconMeta.icon" :class="['w-3.5 h-3.5 flex-shrink-0', row.iconMeta.color]" />
                <span class="truncate text-foreground text-[11px]">{{ row.item.name }}</span>
                <span class="truncate text-muted-foreground/60 text-[9px] font-mono">{{ row.dirPath }}</span>
              </div>

              <div class="relative flex items-center justify-end min-w-[24px] flex-shrink-0">
                <span class="text-[9px] font-bold px-1 rounded bg-green-500/20 text-green-400 group-hover:hidden">
                  {{ row.item.status }}
                </span>
                <div class="hidden group-hover:flex items-center gap-1">
                  <button
                    title="Batalkan Approve (Unstage File)"
                    class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    @click.stop="unstageFile(row.item.path)"
                  >
                    <Minus class="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
            <button
              v-if="stagedRemaining > 0"
              class="w-full text-left py-1 px-1.5 text-[10px] text-primary hover:underline cursor-pointer"
              @click="stagedListLimit += GIT_LIST_PAGE_SIZE"
            >
              Tampilkan lebih banyak... ({{ stagedRemaining }} lagi)
            </button>
          </div>
        </div>

        <!-- Changes Section (Unstaged & Untracked) -->
        <div class="flex-1 flex flex-col space-y-1 pt-1 min-h-0">
          <div class="flex items-center justify-between text-[10px] font-bold uppercase text-muted-foreground tracking-wider flex-shrink-0">
            <span>Changes ({{ gitOverview.unstaged.length + gitOverview.untracked.length }})</span>
            <div v-if="gitOverview.unstaged.length + gitOverview.untracked.length > 0" class="flex items-center gap-1.5">
              <UiTooltip text="Mulai review diff file berubah pertama" side="left">
                <button
                  class="hover:text-amber-200 text-[10px] flex items-center gap-0.5 p-0.5 text-amber-300 transition-colors cursor-pointer"
                  @click="() => { const first = gitOverview.unstaged[0]?.path || gitOverview.untracked[0]?.path; if (first) handleOpenDiff(first) }"
                >
                  <GitCompare class="w-3 h-3 text-amber-400" />
                  <span>Review</span>
                </button>
              </UiTooltip>
              <UiTooltip text="Batalkan Semua Perubahan (Reject All)" side="left">
                <button
                  class="hover:text-destructive text-[10px] flex items-center gap-0.5 p-0.5 text-muted-foreground transition-colors"
                  @click="discardAll"
                >
                  <RotateCcw class="w-3 h-3 text-rose-400" />
                  <span>Reject All</span>
                </button>
              </UiTooltip>
              <UiTooltip text="Stage Semua (Approve All)" side="left">
                <button
                  class="hover:text-emerald-300 text-[10px] flex items-center gap-0.5 p-0.5 text-emerald-400 transition-colors"
                  @click="stageAll"
                >
                  <Plus class="w-3 h-3" />
                  <span>Approve All</span>
                </button>
              </UiTooltip>
            </div>
          </div>

          <div v-if="gitOverview.unstaged.length === 0 && gitOverview.untracked.length === 0 && gitOverview.staged.length === 0" class="p-4 text-center text-xs text-muted-foreground font-mono">
            Tidak ada perubahan (Clean Working Tree)
          </div>

          <div v-else class="space-y-0.5 overflow-y-auto flex-1 min-h-0 font-mono pr-0.5">
            <!-- Tree View for Unstaged & Untracked -->
            <div v-if="gitViewMode === 'tree'" class="space-y-0.5">
              <GitFileTreeItem
                v-for="node in unstagedTree"
                :key="`unstaged-tree-${node.path}`"
                :node="node"
                mode="unstaged"
                @open-diff="handleOpenDiff"
                @stage="stageFile"
                @discard="discardFile($event.path, $event.isUntracked)"
                @stage-folder="handleStageFolder"
                @discard-folder="handleDiscardFolder"
              />
            </div>

            <!-- List View -->
            <template v-else>
              <!-- Unstaged Tracked Changes -->
              <div
                v-for="row in unstagedListItems"
                :key="`unstaged-${row.item.path}`"
                :title="`Klik untuk melihat Diff: ${row.item.path}`"
                class="group flex items-center justify-between p-1 rounded hover:bg-[#181924] cursor-pointer text-xs transition-colors"
                @click="handleOpenDiff(row.item.path)"
              >
                <div class="flex items-center gap-1.5 min-w-0 flex-1">
                  <component :is="row.iconMeta.icon" :class="['w-3.5 h-3.5 flex-shrink-0', row.iconMeta.color]" />
                  <span class="truncate text-foreground text-[11px]">{{ row.item.name }}</span>
                  <span class="truncate text-muted-foreground/60 text-[9px] font-mono">{{ row.dirPath }}</span>
                </div>

                <div class="relative flex items-center justify-end min-w-[24px] flex-shrink-0">
                  <span class="text-[9px] font-bold px-1 rounded bg-amber-400/20 text-amber-400 group-hover:hidden">
                    {{ row.item.status }}
                  </span>
                  <div class="hidden group-hover:flex items-center gap-1">
                    <button
                      title="Approve (Stage File)"
                      class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-emerald-400 transition-colors cursor-pointer"
                      @click.stop="stageFile(row.item.path)"
                    >
                      <Check class="w-3 h-3" />
                    </button>
                    <button
                      title="Reject (Discard Perubahan)"
                      class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
                      @click.stop="discardFile(row.item.path, false)"
                    >
                      <RotateCcw class="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
              <button
                v-if="unstagedRemaining > 0"
                class="w-full text-left py-1 px-1.5 text-[10px] text-primary hover:underline cursor-pointer"
                @click="unstagedListLimit += GIT_LIST_PAGE_SIZE"
              >
                Tampilkan lebih banyak... ({{ unstagedRemaining }} lagi)
              </button>

              <!-- Untracked Files -->
              <div
                v-for="row in untrackedListItems"
                :key="`untracked-${row.item.path}`"
                :title="`Untracked: ${row.item.path}`"
                class="group flex items-center justify-between p-1 rounded hover:bg-[#181924] cursor-pointer text-xs transition-colors"
                @click="handleOpenDiff(row.item.path)"
              >
                <div class="flex items-center gap-1.5 min-w-0 flex-1">
                  <component :is="row.iconMeta.icon" :class="['w-3.5 h-3.5 flex-shrink-0', row.iconMeta.color]" />
                  <span class="truncate text-emerald-400 text-[11px]">{{ row.item.name }}</span>
                  <span class="truncate text-muted-foreground/60 text-[9px] font-mono">{{ row.dirPath }}</span>
                </div>

                <div class="relative flex items-center justify-end min-w-[24px] flex-shrink-0">
                  <span class="text-[9px] font-bold px-1 rounded bg-emerald-400/20 text-emerald-400 group-hover:hidden">
                    U
                  </span>
                  <div class="hidden group-hover:flex items-center gap-1">
                    <button
                      title="Approve (Stage File)"
                      class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-emerald-400 transition-colors cursor-pointer"
                      @click.stop="stageFile(row.item.path)"
                    >
                      <Check class="w-3 h-3" />
                    </button>
                    <button
                      title="Reject (Hapus File Untracked)"
                      class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
                      @click.stop="discardFile(row.item.path, true)"
                    >
                      <Trash2 class="w-3 h-3" />
                    </button>
                  </div>
                </div>
              </div>
              <button
                v-if="untrackedRemaining > 0"
                class="w-full text-left py-1 px-1.5 text-[10px] text-primary hover:underline cursor-pointer"
                @click="untrackedListLimit += GIT_LIST_PAGE_SIZE"
              >
                Tampilkan lebih banyak... ({{ untrackedRemaining }} lagi)
              </button>
            </template>
          </div>
        </div>

        <!-- Commit History Toggle & Section -->
        <div class="pt-2 border-t border-border/40 flex-shrink-0">
          <button
            class="w-full flex items-center justify-between py-1 px-1.5 rounded hover:bg-[#181924] text-[10px] font-bold uppercase text-muted-foreground tracking-wider transition-colors"
            @click="toggleHistory"
          >
            <div class="flex items-center gap-1.5">
              <History class="w-3.5 h-3.5 text-primary" />
              <span>Commit History</span>
            </div>
            <ChevronDown :class="['w-3 h-3 transition-transform', showCommitHistory && 'rotate-180']" />
          </button>

          <div v-if="showCommitHistory" class="mt-1 space-y-1 max-h-48 overflow-y-auto font-mono text-[10px]">
            <div v-if="gitCommitLogs.length === 0" class="p-2 text-center text-muted-foreground">
              Tidak ada log commit
            </div>
            <div
              v-for="log in gitCommitLogs"
              :key="log.hash"
              class="p-1.5 rounded bg-[#0d0e14] border border-border/40 space-y-0.5"
            >
              <div class="flex items-center justify-between">
                <span class="text-primary font-bold">{{ log.short_hash }}</span>
                <span class="text-muted-foreground/60">{{ log.relative_time }}</span>
              </div>
              <div class="text-foreground truncate font-sans text-[11px]">{{ log.message }}</div>
              <div class="text-muted-foreground/50 text-[9px]">{{ log.author }}</div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- Tab 3: Terminals List (Original Sidebar Content) -->
    <div v-if="isSidebarOpen && activeTab === 'terminals'" class="flex-1 overflow-y-auto flex flex-col p-2 space-y-3">
      <!-- Layout Quick Switch -->
      <div>
        <span class="text-[10px] font-bold uppercase text-muted-foreground mb-1.5 block">Layout Grid</span>
        <div class="grid grid-cols-4 gap-1">
          <UiTooltip text="Single Terminal" side="bottom">

            <button :class="[ 'p-1.5 rounded flex items-center justify-center transition-colors', currentLayout === 'single' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 hover:bg-muted text-muted-foreground' ]" @click="setLayout('single')">
            <Square class="w-3.5 h-3.5" />
          </button>

          </UiTooltip>
          <UiTooltip text="Split Horizontal (2 Kolom)" side="bottom">

            <button :class="[ 'p-1.5 rounded flex items-center justify-center transition-colors', currentLayout === 'split-h' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 hover:bg-muted text-muted-foreground' ]" @click="setLayout('split-h')">
            <Columns2 class="w-3.5 h-3.5" />
          </button>

          </UiTooltip>
          <UiTooltip text="Split Vertikal (2 Baris)" side="bottom">

            <button :class="[ 'p-1.5 rounded flex items-center justify-center transition-colors', currentLayout === 'split-v' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 hover:bg-muted text-muted-foreground' ]" @click="setLayout('split-v')">
            <Rows2 class="w-3.5 h-3.5" />
          </button>

          </UiTooltip>
          <UiTooltip text="Grid 2x2" side="bottom">

            <button :class="[ 'p-1.5 rounded flex items-center justify-center transition-colors', currentLayout === 'grid-2x2' ? 'bg-primary text-primary-foreground' : 'bg-muted/50 hover:bg-muted text-muted-foreground' ]" @click="setLayout('grid-2x2')">
            <GridIcon class="w-3.5 h-3.5" />
          </button>

          </UiTooltip>
        </div>
      </div>

      <!-- Active Terminals List -->
      <div class="flex-1 flex flex-col">
        <div class="flex items-center justify-between mb-1.5">
          <span class="text-[10px] font-bold uppercase text-muted-foreground">Panes Aktif</span>
          <button
            class="text-[10px] text-primary hover:underline flex items-center gap-0.5"
            @click="addTerminal()"
          >
            <Plus class="w-3 h-3" />
            <span>Tambah</span>
          </button>
        </div>

        <div class="space-y-1">
          <div
            v-for="term in terminals"
            :key="term.id"
            :class="[
              'group flex items-center justify-between p-1.5 rounded text-xs cursor-pointer transition-colors border',
              activeTerminalId === term.id
                ? 'bg-[#1e1f2b] text-foreground border-primary/50'
                : 'text-muted-foreground hover:bg-[#14151f] hover:text-foreground border-transparent'
            ]"
            @click="activeTerminalId = term.id"
          >
            <div class="flex items-center gap-2 min-w-0 flex-1">
              <Terminal class="w-3.5 h-3.5 text-primary flex-shrink-0" />
              <input
                v-if="editingTermId === term.id"
                :id="`sidebar-rename-input-${term.id}`"
                v-model="editingTitle"
                type="text"
                class="bg-background border border-primary px-1 py-0.5 text-xs text-foreground outline-none rounded w-full"
                @blur="finishRename(term.id)"
                @keydown.enter="finishRename(term.id)"
                @click.stop
              />
              <span v-else class="truncate font-mono">{{ term.title }}</span>
            </div>

            <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
              <UiTooltip text="Ganti Nama" side="left">

                <button class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-foreground" @click.stop="startRename(term.id, term.title)">
                <Pencil class="w-3 h-3" />
              </button>

              </UiTooltip>
              <UiTooltip v-if="terminals.length > 1" text="Tutup Pane" side="left">
                <button
                  class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive"
                  @click.stop="removeTerminal(term.id)"
                >
                  <Trash2 class="w-3 h-3" />
                </button>
              </UiTooltip>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Git modals mounted once in app.vue via useGitModals() -->

    <!-- Tree Node Right-Click Context Menu -->
    <Teleport to="body">
      <div
        v-if="treeContextMenu.visible"
        ref="treeContextMenuRef"
        class="fixed z-[100] min-w-[200px] max-h-[calc(100vh-16px)] overflow-y-auto bg-[#14151f] border border-border/80 rounded-lg shadow-2xl p-1 text-xs font-sans text-foreground animate-in fade-in zoom-in-95 duration-100"
        :style="treeContextMenuPos"
        @click.stop
      >
        <!-- Entry Specific Context Menu -->
        <template v-if="treeContextMenu.entry">
          <template v-if="treeContextMenu.entry.is_dir">
            <button
              class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
              @click="handleNewFile(treeContextMenu.entry?.path); closeTreeContextMenu()"
            >
              <FilePlus class="w-3.5 h-3.5 text-primary" />
              <span>File Baru di Sini</span>
            </button>
            <button
              class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
              @click="handleNewFolder(treeContextMenu.entry?.path); closeTreeContextMenu()"
            >
              <FolderPlus class="w-3.5 h-3.5 text-primary" />
              <span>Folder Baru di Sini</span>
            </button>
            <button
              class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
              @click="handleOpenTerminalAtFolder(treeContextMenu.entry?.path); closeTreeContextMenu()"
            >
              <Terminal class="w-3.5 h-3.5 text-primary" />
              <span>Buka Terminal di Sini</span>
            </button>
            <button
              class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
              @click="handleSearchInFolder(treeContextMenu.entry); closeTreeContextMenu()"
            >
              <Search class="w-3.5 h-3.5 text-primary" />
              <span>Cari di Folder Ini... (Find in Folder)</span>
            </button>
            <div class="my-1 border-t border-border/50" />
          </template>

          <!-- File / Folder Copy, Cut, Paste, Duplicate -->
          <button
            class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleCopyEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <div class="flex items-center gap-2">
              <Copy class="w-3.5 h-3.5 text-primary" />
              <span>Salin Berkas (Copy)</span>
            </div>
            <span class="text-[10px] text-muted-foreground/60 font-mono">Ctrl+C</span>
          </button>
          <button
            class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleCutEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <div class="flex items-center gap-2">
              <Scissors class="w-3.5 h-3.5 text-amber-400" />
              <span>Potong Berkas (Cut)</span>
            </div>
            <span class="text-[10px] text-muted-foreground/60 font-mono">Ctrl+X</span>
          </button>
          <button
            v-if="fileClipboard"
            class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors text-emerald-400 font-medium"
            @click="handlePasteEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <div class="flex items-center gap-2">
              <ClipboardPaste class="w-3.5 h-3.5" />
              <span>Tempel Berkas (Paste)</span>
            </div>
            <span class="text-[10px] text-muted-foreground/60 font-mono">Ctrl+V</span>
          </button>
          <button
            class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleDuplicateEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <div class="flex items-center gap-2">
              <CopyPlus class="w-3.5 h-3.5 text-sky-400" />
              <span>Duplikasi (Duplicate)</span>
            </div>
          </button>
          <div class="my-1 border-t border-border/50" />

          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleRenameEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <Pencil class="w-3.5 h-3.5 text-amber-400" />
            <span>Ubah Nama (Rename)</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="openPathDefault(treeContextMenu.entry?.path || ''); closeTreeContextMenu()"
          >
            <ExternalLink class="w-3.5 h-3.5 text-sky-400" />
            <span>Buka dengan Aplikasi Bawaan</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="revealInExplorer(treeContextMenu.entry?.path || ''); closeTreeContextMenu()"
          >
            <FolderOpen class="w-3.5 h-3.5 text-muted-foreground" />
            <span>Buka di File Explorer</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleCopyPath(treeContextMenu.entry?.path || ''); closeTreeContextMenu()"
          >
            <Copy class="w-3.5 h-3.5 text-muted-foreground" />
            <span>Salin Path Lengkap</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleCopyRelativePath(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <Copy class="w-3.5 h-3.5 text-primary/80" />
            <span>Salin Path Relatif</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleAddToGitignore(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <EyeOff class="w-3.5 h-3.5 text-amber-400" />
            <span>Tambahkan ke .gitignore</span>
          </button>
          <div class="my-1 border-t border-border/50" />
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-destructive/20 text-destructive text-left transition-colors"
            @click="handleDeleteEntry(treeContextMenu.entry); closeTreeContextMenu()"
          >
            <Trash2 class="w-3.5 h-3.5" />
            <span>Hapus Permanen</span>
          </button>
        </template>

        <!-- Root / Container Blank Area Context Menu -->
        <template v-else>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleNewFile(); closeTreeContextMenu()"
          >
            <FilePlus class="w-3.5 h-3.5 text-primary" />
            <span>File Baru di Root</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="handleNewFolder(); closeTreeContextMenu()"
          >
            <FolderPlus class="w-3.5 h-3.5 text-primary" />
            <span>Folder Baru di Root</span>
          </button>
          <button
            v-if="fileClipboard"
            class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors text-emerald-400 font-medium"
            @click="handlePasteEntry(null); closeTreeContextMenu()"
          >
            <div class="flex items-center gap-2">
              <ClipboardPaste class="w-3.5 h-3.5" />
              <span>Tempel Berkas ke Root</span>
            </div>
            <span class="text-[10px] text-muted-foreground/60 font-mono">Ctrl+V</span>
          </button>
          <div class="my-1 border-t border-border/50" />
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="activeWorkstation.folderPath && handleOpenTerminalAtFolder(activeWorkstation.folderPath); closeTreeContextMenu()"
          >
            <Terminal class="w-3.5 h-3.5 text-primary" />
            <span>Buka Terminal di Sini</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="revealInExplorer(activeWorkstation.folderPath || ''); closeTreeContextMenu()"
          >
            <FolderOpen class="w-3.5 h-3.5 text-muted-foreground" />
            <span>Buka di File Explorer</span>
          </button>
          <button
            class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
            @click="loadProjectFiles(); closeTreeContextMenu()"
          >
            <RefreshCw class="w-3.5 h-3.5 text-primary" />
            <span>Refresh Berkas</span>
          </button>
        </template>
      </div>
    </Teleport>

    <!-- Draggable Sidebar Resizer Handle (outside padding box so it never overlaps the scrollbar) -->
    <div
      v-if="isSidebarOpen"
      class="absolute left-full top-0 bottom-0 w-1.5 z-30 cursor-col-resize select-none flex items-center justify-start group/resizer"
      title="Geser untuk mengatur lebar sidebar (Double-click untuk reset)"
      @mousedown="startSidebarResize"
      @dblclick="resetSidebarWidth"
    >
      <div
        class="h-full transition-colors rounded-full"
        :class="isResizingSidebar ? 'bg-primary w-1' : 'w-0.5 bg-transparent group-hover/resizer:bg-primary/50'"
      />
    </div>

    <!-- Fullscreen drag overlay to prevent iframe / editor mouse hijacking -->
    <Teleport to="body">
      <div
        v-if="isResizingSidebar"
        class="fixed inset-0 z-[9999] cursor-col-resize select-none"
      />
    </Teleport>
  </aside>
</template>
