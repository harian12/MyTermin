<script setup lang="ts">
import {
  X,
  Save,
  Copy,
  FileCode,
  FileText,
  FileJson,
  FileSpreadsheet,
  File,
  Image,
  Columns2,
  Rows2,
  Maximize2,
  Minimize2,
  Check,
  CheckCheck,
  Sparkles,
  AlertTriangle,
  GitBranch,
  GitCompare,
  GitMerge,
  FolderOpen,
  WrapText,
  AlignJustify,
  Eye,
  Plus,
  FileEdit,
  ChevronRight,
  ChevronLeft,
  ChevronUp,
  ChevronDown,
  RotateCcw,
  Folder,
  ExternalLink,
  Pilcrow,
  RotateCw,
  AtSign
} from 'lucide-vue-next'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useEditorStore, type OpenFileItem } from '~/composables/useEditorStore'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useProjectExplorer } from '~/composables/useProjectExplorer'
import { useModalStack } from '~/composables/useModalStack'
import { formatCode } from '~/utils/formatter'
import { detectConflicts, resolveAllConflicts } from '~/utils/mergeConflict'
import { parseMarkdown } from '~/utils/markdownParser'
import { type DetailedLineRangeMapping } from '~/utils/diffComputer'
import { applyChangeToOriginal, discardChangeFromModified, type HunkItem } from '~/utils/diffHunkManager'
import { restartTypeScriptServer } from '~/utils/monacoTypeScriptManager'
import MonacoEditor from './MonacoEditor.vue'
import MonacoDiffEditor from './MonacoDiffEditor.vue'

const {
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
  isAutoSave,
  isWordWrap,
  lastFocusedPane,
  sendContextToActiveTerminal,
  editorNotification,
  showNotification,
  unsavedConfirmFile,
  saveFile,
  saveAll,
  saveEditorSession,
  updateContent,
  toggleEditorPaneSplit,
  closeFile,
  reopenClosedTab,
  discardAndClose,
  saveAndClose,
  closeOtherTabs,
  closeTabsToTheRight,
  closeAllTabs,
  createScratchpadFile,
  moveFileTab,
  copyRelativePath,
  reloadOpenFilesFromDisk,
  reloadFile,
  handleFocusLoss,
  openGitDiffTab
} = useEditorStore()

const {
  gitBranch,
  gitOverview,
  revealInExplorer,
  openPathDefault,
  stageFile,
  unstageFile,
  discardFile,
  refreshGitStatus,
  getFileHead,
  getFileIndex,
  stageContent
} = useProjectExplorer()
const { settings, updateSettings } = useSettingsStore()
const { activeWorkstation } = useWorkspaceStore()
const { hasAnyModal } = useModalStack()

// Breadcrumb Logic
let breadcrumbReqSeq = 0
const breadcrumbPopover = ref<{
  path: string
  entries: any[]
  top: number
  left: number
} | null>(null)

const getFileIcon = (filename: string) => {
  if (filename.startsWith('Draft-')) return { icon: FileEdit, color: 'text-purple-400' }
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return { icon: FileCode, color: 'text-amber-400' }
  if (['vue', 'svelte'].includes(ext)) return { icon: FileCode, color: 'text-emerald-400' }
  if (['rs'].includes(ext)) return { icon: FileCode, color: 'text-orange-400' }
  if (['py'].includes(ext)) return { icon: FileCode, color: 'text-yellow-300' }
  if (['go'].includes(ext)) return { icon: FileCode, color: 'text-cyan-400' }
  if (['json', 'yaml', 'yml', 'toml'].includes(ext)) return { icon: FileJson, color: 'text-yellow-400' }
  if (['md', 'txt', 'log'].includes(ext)) return { icon: FileText, color: 'text-sky-400' }
  if (['png', 'jpg', 'jpeg', 'svg', 'ico', 'webp'].includes(ext)) return { icon: Image, color: 'text-pink-400' }
  if (['css', 'scss', 'less'].includes(ext)) return { icon: FileSpreadsheet, color: 'text-blue-400' }
  return { icon: File, color: 'text-muted-foreground' }
}

const tabItems = computed(() =>
  openFiles.value.map((file) => ({
    file,
    iconInfo: getFileIcon(file.name)
  }))
)

const nonDiffOpenFiles = computed(() => openFiles.value.filter(f => !f.isDiff))
const resolvedSecondaryFile = computed(() =>
  secondaryFile.value && !secondaryFile.value.isDiff ? secondaryFile.value : null
)

const breadcrumbSegments = computed(() => {
  if (!activeFile.value || !activeFile.value.path) return []

  if (activeFile.value.isScratchpad) {
    return [
      {
        name: 'Scratchpad',
        isFolder: false,
        fullPath: '',
        isLast: false,
        iconInfo: { icon: FileEdit, color: 'text-purple-400' }
      },
      {
        name: activeFile.value.name,
        isFolder: false,
        fullPath: '',
        isLast: true,
        iconInfo: getFileIcon(activeFile.value.name)
      }
    ]
  }

  const fullPath = activeFile.value.path.replace(/\\/g, '/')
  const basePath = (activeWorkstation.value?.folderPath || '').replace(/\\/g, '/').replace(/\/+$/, '')

  const isInsideWorkspace = Boolean(
    basePath &&
    (fullPath.toLowerCase().startsWith(`${basePath.toLowerCase()}/`) || fullPath.toLowerCase() === basePath.toLowerCase())
  )

  const segments: Array<{
    name: string
    isFolder: boolean
    fullPath: string
    isLast?: boolean
    iconInfo?: { icon: any; color: string }
  }> = []

  if (isInsideWorkspace) {
    const relativePath = fullPath.toLowerCase() === basePath.toLowerCase()
      ? ''
      : fullPath.substring(basePath.length + 1)
    const parts = relativePath.split('/').filter(Boolean)
    const rootName = basePath.split('/').pop() || 'Project'
    segments.push({ name: rootName, isFolder: true, fullPath: basePath })

    let currentPath = basePath
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      currentPath += `/${part}`
      const isLast = i === parts.length - 1
      segments.push({
        name: part,
        isFolder: !isLast,
        fullPath: currentPath,
        isLast,
        iconInfo: isLast ? getFileIcon(part) : undefined
      })
    }
    return segments
  }

  // File outside active workspace: build segments from its own root
  const driveMatch = fullPath.match(/^([a-zA-Z]:)(?:\/(.*))?$/)
  if (driveMatch) {
    const drive = driveMatch[1]!
    const parts = (driveMatch[2] || '').split('/').filter(Boolean)
    segments.push({ name: drive, isFolder: true, fullPath: `${drive}/` })
    let currentPath = drive
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      currentPath += `/${part}`
      const isLast = i === parts.length - 1
      segments.push({
        name: part,
        isFolder: !isLast,
        fullPath: currentPath,
        isLast,
        iconInfo: isLast ? getFileIcon(part) : undefined
      })
    }
    return segments
  }

  const isPosixAbs = fullPath.startsWith('/')
  const parts = fullPath.split('/').filter(Boolean)
  let currentPath = isPosixAbs ? '' : ''
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    currentPath = isPosixAbs ? `${currentPath}/${part}` : (currentPath ? `${currentPath}/${part}` : part)
    const isLast = i === parts.length - 1
    segments.push({
      name: part,
      isFolder: !isLast,
      fullPath: currentPath,
      isLast,
      iconInfo: isLast ? getFileIcon(part) : undefined
    })
  }
  return segments
})

const breadcrumbPopoverItems = computed(() => {
  if (!breadcrumbPopover.value) return []
  return breadcrumbPopover.value.entries.map((entry: any) => ({
    entry,
    iconInfo: entry.is_dir ? null : getFileIcon(entry.name)
  }))
})

const showBreadcrumbMenu = async (e: MouseEvent, segment: any) => {
  e.stopPropagation()
  if (!segment.isFolder || !segment.fullPath) return

  const target = e.currentTarget as HTMLElement
  const rect = target.getBoundingClientRect()
  const seq = ++breadcrumbReqSeq

  try {
    const { readDirectory } = useProjectExplorer()
    const entries = await readDirectory(segment.fullPath)
    if (seq !== breadcrumbReqSeq) return

    entries.sort((a: any, b: any) => {
      if (a.is_dir && !b.is_dir) return -1
      if (!a.is_dir && b.is_dir) return 1
      return a.name.localeCompare(b.name)
    })

    const estimatedWidth = 260
    const estimatedHeight = Math.min(300, Math.max(48, entries.length * 30 + 12))
    const maxLeft = Math.max(8, window.innerWidth - estimatedWidth - 8)
    const maxTop = Math.max(8, window.innerHeight - estimatedHeight - 8)

    breadcrumbPopover.value = {
      path: segment.fullPath,
      entries,
      top: Math.min(Math.max(8, rect.bottom + 4), maxTop),
      left: Math.min(Math.max(8, rect.left), maxLeft)
    }
  } catch (err) {
    if (seq === breadcrumbReqSeq) {
      console.error('Failed to read directory:', err)
    }
  }
}

const closeBreadcrumbMenu = () => {
  breadcrumbReqSeq++
  breadcrumbPopover.value = null
}

const handleBreadcrumbItemClick = async (entry: any) => {
  if (!entry.is_dir) {
    const { openFile } = useEditorStore()
    await openFile(entry.path)
    closeBreadcrumbMenu()
  }
}

const isCopied = ref(false)
const isFormatting = ref(false)
const renderDiffSideBySide = ref(true)
const tabStripRef = ref<HTMLElement | null>(null)

// Drag Editor Tab Reorder Logic
const isDraggingTab = ref(false)
const dragStartIndex = ref<number | null>(null)
const currentDragIndex = ref<number | null>(null)
const startX = ref(0)
const hasMoved = ref(false)
let activeTabPointerCleanup: (() => void) | null = null
let activeTabResetTimer: ReturnType<typeof setTimeout> | null = null
let activePaneSplitCleanup: (() => void) | null = null
let splitDragRafId: number | null = null
let copiedResetTimer: ReturnType<typeof setTimeout> | null = null
let markdownPreviewTimer: ReturnType<typeof setTimeout> | null = null

const measureTabRects = (): Array<{ idx: number; left: number; right: number }> => {
  const result: Array<{ idx: number; left: number; right: number }> = []
  const tabElements = document.querySelectorAll<HTMLElement>('[data-editor-tab-index]')
  tabElements.forEach((el) => {
    const rect = el.getBoundingClientRect()
    result.push({
      idx: Number(el.getAttribute('data-editor-tab-index')),
      left: rect.left,
      right: rect.right
    })
  })
  return result
}

const handleTabPointerDown = (e: PointerEvent, index: number, fileId: string) => {
  if (e.button !== 0) return
  const target = e.target as HTMLElement
  if (target.closest('button')) return

  if (activeTabPointerCleanup) {
    activeTabPointerCleanup()
    activeTabPointerCleanup = null
  }

  dragStartIndex.value = index
  currentDragIndex.value = index
  startX.value = e.clientX
  hasMoved.value = false
  let cachedRects = measureTabRects()

  const handlePointerMove = (moveEvt: PointerEvent) => {
    const deltaX = Math.abs(moveEvt.clientX - startX.value)
    if (deltaX > 4) {
      hasMoved.value = true
      isDraggingTab.value = true
    }

    if (!isDraggingTab.value) return

    for (const item of cachedRects) {
      if (moveEvt.clientX >= item.left && moveEvt.clientX <= item.right) {
        if (currentDragIndex.value !== null && currentDragIndex.value !== item.idx) {
          moveFileTab(currentDragIndex.value, item.idx)
          currentDragIndex.value = item.idx
          nextTick(() => {
            cachedRects = measureTabRects()
          })
        }
        break
      }
    }
  }

  const cleanup = () => {
    window.removeEventListener('pointermove', handlePointerMove)
    window.removeEventListener('pointerup', handlePointerUp)
    window.removeEventListener('pointercancel', handlePointerUp)
    activeTabPointerCleanup = null
  }

  const handlePointerUp = () => {
    cleanup()
    if (activeTabResetTimer) clearTimeout(activeTabResetTimer)
    activeTabResetTimer = setTimeout(() => {
      isDraggingTab.value = false
      dragStartIndex.value = null
      currentDragIndex.value = null
      hasMoved.value = false
      activeTabResetTimer = null
    }, 50)
  }

  activeTabPointerCleanup = cleanup
  window.addEventListener('pointermove', handlePointerMove)
  window.addEventListener('pointerup', handlePointerUp)
  window.addEventListener('pointercancel', handlePointerUp)
}

// Strip tab hanya bisa digeser horizontal, tapi wheel mouse mengirim deltaY.
// Tanpa ini wheel vertikal tidak melakukan apa-apa saat kursor di atas tab bar.
const onTabStripWheel = (e: WheelEvent) => {
  const strip = tabStripRef.value
  if (!strip) return
  if (strip.scrollWidth <= strip.clientWidth) return
  if (e.deltaY === 0) return
  e.preventDefault()
  strip.scrollLeft += e.deltaY
}

// Tab aktif harus tetap terlihat saat strip tab digeser (bisa banyak tab).
// scrollIntoView dengan inline:'nearest' hanya menggeser seperlunya.
watch(activeFileId, async (newId) => {
  if (newId) {
    reloadOpenFilesFromDisk()
  }
  await nextTick()
  const strip = tabStripRef.value
  if (!strip) return
  const active = strip.querySelector<HTMLElement>('[data-editor-tab-active="true"]')
  if (!active) return
  const stripRect = strip.getBoundingClientRect()
  const tabRect = active.getBoundingClientRect()
  if (tabRect.left < stripRect.left || tabRect.right > stripRect.right) {
    active.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' })
  }
})
const monacoRef = ref<InstanceType<typeof MonacoEditor> | null>(null)
const secondaryMonacoRef = ref<InstanceType<typeof MonacoEditor> | null>(null)

// Draggable Split for 2 Editors
const isDraggingPaneSplit = ref(false)

const startPaneSplitDrag = (e: MouseEvent) => {
  e.preventDefault()
  isDraggingPaneSplit.value = true

  if (activePaneSplitCleanup) {
    activePaneSplitCleanup()
    activePaneSplitCleanup = null
  }

  let latestClientX = e.clientX

  const onMouseMove = (moveEvt: MouseEvent) => {
    if (!isDraggingPaneSplit.value) return
    if (moveEvt.buttons === 0) {
      cleanup()
      return
    }
    latestClientX = moveEvt.clientX
    if (splitDragRafId !== null) return
    splitDragRafId = requestAnimationFrame(() => {
      splitDragRafId = null
      const container = document.getElementById('split-editor-container')
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0) return
      const relX = latestClientX - rect.left
      const percent = Math.min(Math.max((relX / rect.width) * 100, 20), 80)
      splitEditorRatio.value = Math.round(percent)
    })
  }

  const onKeyDown = (evt: KeyboardEvent) => {
    if (evt.key === 'Escape') cleanup()
  }

  const cleanup = () => {
    if (splitDragRafId !== null) {
      cancelAnimationFrame(splitDragRafId)
      splitDragRafId = null
    }
    isDraggingPaneSplit.value = false
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mouseup', cleanup)
    window.removeEventListener('blur', cleanup)
    window.removeEventListener('keydown', onKeyDown)
    activePaneSplitCleanup = null
    saveEditorSession(true)
  }

  activePaneSplitCleanup = cleanup
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('mouseup', cleanup)
  window.addEventListener('blur', cleanup)
  window.addEventListener('keydown', onKeyDown)
}

// Tab Context Menu State
const tabContextMenuRef = ref<HTMLElement | null>(null)
const tabContextMenu = ref<{
  visible: boolean
  x: number
  y: number
  file: OpenFileItem | null
}>({
  visible: false,
  x: 0,
  y: 0,
  file: null
})

const tabContextMenuPos = ref({ left: '0px', top: '0px' })

const updateTabContextMenuPos = () => {
  if (typeof window === 'undefined') return
  const winWidth = window.innerWidth
  const winHeight = window.innerHeight

  const el = tabContextMenuRef.value
  const menuWidth = el?.offsetWidth || 210
  const menuHeight = el?.offsetHeight || 380

  let posX = tabContextMenu.value.x
  let posY = tabContextMenu.value.y

  if (posX + menuWidth > winWidth) {
    posX = Math.max(8, winWidth - menuWidth - 8)
  }
  if (posY + menuHeight > winHeight) {
    posY = Math.max(8, winHeight - menuHeight - 8)
  }

  tabContextMenuPos.value = {
    left: `${Math.max(8, Math.round(posX))}px`,
    top: `${Math.max(8, Math.round(posY))}px`
  }
}

watch(
  () => [tabContextMenu.value.visible, tabContextMenu.value.x, tabContextMenu.value.y],
  async ([visible]) => {
    if (visible) {
      updateTabContextMenuPos()
      await nextTick()
      updateTabContextMenuPos()
    }
  }
)

const handleTabContextMenu = (e: MouseEvent, file: OpenFileItem) => {
  e.preventDefault()
  e.stopPropagation()
  tabContextMenu.value = {
    visible: true,
    x: e.clientX,
    y: e.clientY,
    file
  }
}

const closeTabContextMenu = () => {
  tabContextMenu.value.visible = false
}

const onWindowBlur = () => {
  handleFocusLoss()
}

onMounted(() => {
  window.addEventListener('click', closeTabContextMenu)
  window.addEventListener('click', closeBreadcrumbMenu)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('keydown', handleDiffKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('click', closeTabContextMenu)
  window.removeEventListener('click', closeBreadcrumbMenu)
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('keydown', handleDiffKeydown)
  if (activeTabPointerCleanup) {
    activeTabPointerCleanup()
    activeTabPointerCleanup = null
  }
  if (activeTabResetTimer) {
    clearTimeout(activeTabResetTimer)
    activeTabResetTimer = null
  }
  if (activePaneSplitCleanup) {
    activePaneSplitCleanup()
    activePaneSplitCleanup = null
  }
  if (copiedResetTimer) {
    clearTimeout(copiedResetTimer)
    copiedResetTimer = null
  }
  if (splitDragRafId !== null) {
    cancelAnimationFrame(splitDragRafId)
    splitDragRafId = null
  }
  if (markdownPreviewTimer) {
    clearTimeout(markdownPreviewTimer)
    markdownPreviewTimer = null
  }
  breadcrumbReqSeq++
})

const activeFileConflicts = computed(() => {
  if (!activeFile.value || activeFile.value.isDiff) return []
  return detectConflicts(activeFile.value.content)
})

const handleResolveConflicts = (choice: 'current' | 'incoming' | 'both') => {
  if (!activeFile.value) return
  const resolved = resolveAllConflicts(activeFile.value.content, choice)
  updateContent(activeFile.value.id, resolved)
  const label = choice === 'current' ? 'Accept Current' : choice === 'incoming' ? 'Accept Incoming' : 'Accept Both'
  showNotification(`Konflik merge diselesaikan (${label})`, 2500)
}

// Git Diff Review Logic
const isReviewProcessing = ref(false)
const normalizeRelPath = (p: string) => p.replace(/\\/g, '/').toLowerCase()

const allDiffFiles = computed(() => {
  const overview = gitOverview.value
  if (!overview) return []
  const files: string[] = []
  const seen = new Set<string>()
  for (const item of [...overview.unstaged, ...overview.untracked, ...overview.staged]) {
    const key = normalizeRelPath(item.path)
    if (!seen.has(key)) {
      seen.add(key)
      files.push(item.path)
    }
  }
  return files
})

const activeDiffRelPath = computed(() => {
  if (!activeFile.value?.isDiff) return ''
  if (activeFile.value.diffRelPath) return activeFile.value.diffRelPath
  const fullPath = (activeFile.value.path || '').replace(/\\/g, '/')
  const root = (activeWorkstation.value?.folderPath || '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (root && fullPath.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
    return fullPath.slice(root.length + 1)
  }
  return activeFile.value.name.replace(/\s*\(Diff\)$/i, '')
})

const activeDiffStatus = computed(() => {
  if (!activeFile.value?.isDiff) return null
  const relKey = normalizeRelPath(activeDiffRelPath.value)
  const overview = gitOverview.value
  if (!overview) return null
  const unstaged = overview.unstaged.find(f => normalizeRelPath(f.path) === relKey)
  const untracked = overview.untracked.find(f => normalizeRelPath(f.path) === relKey)
  const staged = overview.staged.find(f => normalizeRelPath(f.path) === relKey)
  // Jika ada perubahan unstaged sekaligus staged (MM), tampilkan sebagai unstaged agar masih bisa direview
  if (unstaged) return { type: 'unstaged', status: staged ? `${staged.status || 'M'}${unstaged.status || 'M'}` : (unstaged.status || 'M') }
  if (untracked) return { type: 'untracked', status: 'U' }
  if (staged) return { type: 'staged', status: staged.status || 'M' }
  return { type: 'modified', status: 'M' }
})

const diffFileIndex = computed(() => {
  const relKey = normalizeRelPath(activeDiffRelPath.value)
  const all = allDiffFiles.value
  if (!relKey || all.length === 0) return { current: 1, total: 1 }
  const idx = all.findIndex(p => normalizeRelPath(p) === relKey)
  return {
    current: idx >= 0 ? idx + 1 : 1,
    total: all.length
  }
})

const prevDiffFile = computed(() => {
  const relKey = normalizeRelPath(activeDiffRelPath.value)
  const all = allDiffFiles.value
  if (!relKey || all.length <= 1) return null
  const idx = all.findIndex(p => normalizeRelPath(p) === relKey)
  if (idx > 0) return all[idx - 1]
  return null
})

const nextDiffFile = computed(() => {
  const relKey = normalizeRelPath(activeDiffRelPath.value)
  const all = allDiffFiles.value
  if (!relKey || all.length <= 1) return null
  const idx = all.findIndex(p => normalizeRelPath(p) === relKey)
  if (idx >= 0 && idx < all.length - 1) return all[idx + 1]
  return null
})

const unreviewedDiffFiles = computed(() => {
  const overview = gitOverview.value
  if (!overview) return []
  return [...overview.unstaged, ...overview.untracked].map(f => f.path)
})

const diffStats = computed(() => {
  if (!activeFile.value?.isDiff) return { added: 0, deleted: 0 }
  if (fileHunks.value.length > 0) {
    let added = 0
    let deleted = 0
    for (const h of fileHunks.value) {
      added += h.addedCount
      deleted += h.deletedCount
    }
    return { added, deleted }
  }
  const orig = activeFile.value.diffOriginalContent || ''
  const mod = activeFile.value.content || ''
  if (!orig && !mod) return { added: 0, deleted: 0 }
  if (!orig) return { added: mod.split('\n').length, deleted: 0 }
  if (!mod) return { added: 0, deleted: orig.split('\n').length }
  return { added: 0, deleted: 0 }
})

const openDiffForRelativePath = async (relPath: string) => {
  const root = activeWorkstation.value?.folderPath
  if (!root) return
  const fullPath = `${root.replace(/[\\/]+$/, '')}/${relPath.replace(/^[\\/]+/, '')}`.replace(/\//g, '\\')
  const relKey = normalizeRelPath(relPath)
  const overview = gitOverview.value
  const isStagedOnly = Boolean(
    overview &&
    overview.staged.some(f => normalizeRelPath(f.path) === relKey) &&
    !overview.unstaged.some(f => normalizeRelPath(f.path) === relKey) &&
    !overview.untracked.some(f => normalizeRelPath(f.path) === relKey)
  )
  // File yang hanya staged harus dibandingkan dengan HEAD, bukan index
  const baseContent = isStagedOnly ? await getFileHead(relPath) : await getFileIndex(relPath)
  await openGitDiffTab(fullPath, relPath, baseContent)
}

const handlePrevDiff = async () => {
  if (prevDiffFile.value) {
    await openDiffForRelativePath(prevDiffFile.value)
  }
}

const handleNextDiff = async () => {
  if (nextDiffFile.value) {
    await openDiffForRelativePath(nextDiffFile.value)
  }
}

const handleApproveDiff = async () => {
  if (activeDiffStatus.value?.type === 'staged') return
  const rel = activeDiffRelPath.value
  if (!rel || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    monacoDiffRef.value?.flushContent?.()
    if (activeFile.value?.isDirty) {
      const saved = await saveFile(activeFile.value.id)
      if (!saved) return
    }
    const success = await stageFile(rel)
    if (success) {
      showNotification(`Perubahan disetujui (Staged): ${rel}`, 2500)
      await refreshGitStatus()
    }
  } finally {
    isReviewProcessing.value = false
  }
}

const handleApproveAndNext = async () => {
  if (activeDiffStatus.value?.type === 'staged') return
  const rel = activeDiffRelPath.value
  const currentTabId = activeFile.value?.id
  if (!rel || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    monacoDiffRef.value?.flushContent?.()
    if (activeFile.value?.isDirty) {
      const saved = await saveFile(activeFile.value.id)
      if (!saved) return
    }
    const success = await stageFile(rel)
    if (success) {
      const relKey = normalizeRelPath(rel)
      const remaining = unreviewedDiffFiles.value.filter(p => normalizeRelPath(p) !== relKey)
      const nextFile = remaining[0] || nextDiffFile.value

      if (nextFile) {
        showNotification(`Disetujui: ${rel}. Beralih ke file berikutnya.`, 2500)
        await openDiffForRelativePath(nextFile)
        if (currentTabId && activeFile.value?.id !== currentTabId) {
          closeFile(currentTabId)
        }
      } else {
        showNotification(`Semua perubahan telah disetujui (All Staged)!`, 2500)
      }

      await refreshGitStatus()
    }
  } finally {
    isReviewProcessing.value = false
  }
}

const handleRejectDiff = async () => {
  if (activeDiffStatus.value?.type === 'staged') return
  const rel = activeDiffRelPath.value
  const currentTabId = activeFile.value?.id
  if (!rel || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    const isUntracked = activeDiffStatus.value?.type === 'untracked'
    const success = await discardFile(rel, isUntracked)
    if (success) {
      showNotification(`Perubahan ditolak (Discarded): ${rel}`, 2500)
      const next = nextDiffFile.value
      if (next) {
        await openDiffForRelativePath(next)
      }
      if (currentTabId) {
        closeFile(currentTabId, true)
      }
      await refreshGitStatus()
    }
  } finally {
    isReviewProcessing.value = false
  }
}

const handleUnstageDiff = async () => {
  const rel = activeDiffRelPath.value
  if (!rel || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    const success = await unstageFile(rel)
    if (success) {
      showNotification(`Approval dibatalkan (Unstaged): ${rel}`, 2500)
      await refreshGitStatus()
    }
  } finally {
    isReviewProcessing.value = false
  }
}

// Hunk-level Staging Logic
const monacoDiffRef = ref<any>(null)
const fileHunks = ref<HunkItem[]>([])
const focusedHunkIndex = ref<number>(0)

const onHunksUpdated = (hunks: HunkItem[]) => {
  fileHunks.value = hunks
  if (focusedHunkIndex.value >= hunks.length) {
    focusedHunkIndex.value = Math.max(0, hunks.length - 1)
  }
}

const onActiveHunkChanged = (index: number) => {
  if (index >= 0 && index < fileHunks.value.length) {
    focusedHunkIndex.value = index
  }
}

const goToPrevHunk = () => {
  if (focusedHunkIndex.value > 0) {
    focusedHunkIndex.value--
    const hunk = fileHunks.value[focusedHunkIndex.value]
    if (hunk) {
      monacoDiffRef.value?.revealHunkLine(hunk.startLineModified)
    }
  }
}

const goToNextHunk = () => {
  if (focusedHunkIndex.value < fileHunks.value.length - 1) {
    focusedHunkIndex.value++
    const hunk = fileHunks.value[focusedHunkIndex.value]
    if (hunk) {
      monacoDiffRef.value?.revealHunkLine(hunk.startLineModified)
    }
  }
}

const handleStageHunk = async (change: DetailedLineRangeMapping) => {
  const rel = activeDiffRelPath.value
  const targetFile = activeFile.value
  if (!rel || !targetFile || activeDiffStatus.value?.type === 'staged' || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    const orig = targetFile.diffOriginalContent || ''
    const mod = targetFile.content || ''
    const newOrig = applyChangeToOriginal(orig, change, mod)
    const success = await stageContent(rel, newOrig)
    if (success) {
      targetFile.diffOriginalContent = newOrig
      showNotification(`Hunk disetujui (Staged): ${rel}`, 2000)
      await refreshGitStatus()
    }
  } finally {
    isReviewProcessing.value = false
  }
}

const handleDiscardHunk = async (change: DetailedLineRangeMapping) => {
  const rel = activeDiffRelPath.value
  const targetFile = activeFile.value
  if (!rel || !targetFile || activeDiffStatus.value?.type === 'staged' || isReviewProcessing.value) return
  isReviewProcessing.value = true
  try {
    monacoDiffRef.value?.flushContent?.()
    const orig = targetFile.diffOriginalContent || ''
    const mod = targetFile.content || ''
    const newMod = discardChangeFromModified(mod, change, orig)
    updateContent(targetFile.id, newMod)
    const saved = await saveFile(targetFile.id)
    if (!saved) return
    showNotification(`Hunk dibatalkan (Reverted): ${rel}`, 2000)
    await refreshGitStatus()
  } finally {
    isReviewProcessing.value = false
  }
}

const handleStageFocusedHunk = () => {
  if (activeDiffStatus.value?.type === 'staged') return
  const hunk = fileHunks.value[focusedHunkIndex.value]
  if (hunk) {
    handleStageHunk(hunk.change)
  }
}

const handleDiscardFocusedHunk = () => {
  if (activeDiffStatus.value?.type === 'staged') return
  const hunk = fileHunks.value[focusedHunkIndex.value]
  if (hunk) {
    handleDiscardHunk(hunk.change)
  }
}

watch(
  () => activeFile.value?.id,
  () => {
    fileHunks.value = []
    focusedHunkIndex.value = 0
  }
)

const handleDiffKeydown = (e: KeyboardEvent) => {
  if (!activeFile.value?.isDiff || lastFocusedPane.value !== 'editor') return
  if (hasAnyModal()) return

  const target = e.target as HTMLElement | null
  // Jangan mencuri shortcut dari terminal, modal/dialog, atau input luar editor diff
  if (target) {
    if (target.closest('.xterm') || target.closest('[role="dialog"]')) {
      return
    }
    if ((target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') && !target.closest('.monaco-diff-editor')) {
      return
    }
    const paneEl = document.getElementById('code-editor-pane')
    if (paneEl && !paneEl.contains(target) && target !== document.body) {
      return
    }
  }

  // Ctrl+Enter or Cmd+Enter: Approve & Next
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault()
    e.stopPropagation()
    if (activeDiffStatus.value?.type !== 'staged') {
      if (nextDiffFile.value || unreviewedDiffFiles.value.length > 1) {
        handleApproveAndNext()
      } else {
        handleApproveDiff()
      }
    }
    return
  }

  // Guard AltGr (Ctrl+Alt / Meta+Alt) so international typing never triggers destructive actions
  if (!e.altKey || e.ctrlKey || e.metaKey) return

  // Alt+A: Approve entire file
  if (e.key === 'a' || e.key === 'A') {
    e.preventDefault()
    e.stopPropagation()
    if (activeDiffStatus.value?.type !== 'staged') {
      handleApproveDiff()
    }
    return
  }

  // Alt+R: Reject entire file (Discard)
  if (e.key === 'r' || e.key === 'R') {
    e.preventDefault()
    e.stopPropagation()
    if (activeDiffStatus.value?.type !== 'staged') {
      handleRejectDiff()
    }
    return
  }

  // Alt+S: Stage focused hunk
  if (e.key === 's' || e.key === 'S') {
    e.preventDefault()
    e.stopPropagation()
    if (activeDiffStatus.value?.type !== 'staged') {
      handleStageFocusedHunk()
    }
    return
  }

  // Alt+D: Discard focused hunk
  if (e.key === 'd' || e.key === 'D') {
    e.preventDefault()
    e.stopPropagation()
    if (activeDiffStatus.value?.type !== 'staged') {
      handleDiscardFocusedHunk()
    }
    return
  }

  // Alt+[: Previous hunk
  if (e.key === '[') {
    e.preventDefault()
    e.stopPropagation()
    goToPrevHunk()
    return
  }

  // Alt+]: Next hunk
  if (e.key === ']') {
    e.preventDefault()
    e.stopPropagation()
    goToNextHunk()
    return
  }

  // Alt+ArrowLeft: Previous diff file
  if (e.key === 'ArrowLeft') {
    e.preventDefault()
    e.stopPropagation()
    handlePrevDiff()
    return
  }

  // Alt+ArrowRight: Next diff file
  if (e.key === 'ArrowRight') {
    e.preventDefault()
    e.stopPropagation()
    handleNextDiff()
    return
  }
}

const isMarkdownPreviewOpen = ref(false)
const isMarkdownFile = computed(() => Boolean(activeFile.value && !activeFile.value.isDiff && /\.(md|markdown)$/i.test(activeFile.value.name)))
const renderedMarkdown = ref('')

watch(
  [isMarkdownPreviewOpen, isMarkdownFile, () => activeFile.value?.id, () => activeFile.value?.content],
  ([open, isMd, _id, content], prev) => {
    const [prevOpen, _prevIsMd, prevId] = prev ?? []
    if (markdownPreviewTimer) {
      clearTimeout(markdownPreviewTimer)
      markdownPreviewTimer = null
    }
    if (!open || !isMd || !content) {
      renderedMarkdown.value = ''
      return
    }
    if (!prevOpen || _id !== prevId) {
      renderedMarkdown.value = parseMarkdown(content)
      return
    }
    markdownPreviewTimer = setTimeout(() => {
      markdownPreviewTimer = null
      renderedMarkdown.value = parseMarkdown(content)
    }, 200)
  },
  { immediate: true }
)

const copyAllCode = async () => {
  monacoRef.value?.flushContent?.()
  if (!activeFile.value?.content) return
  try {
    await navigator.clipboard.writeText(activeFile.value.content)
    isCopied.value = true
    if (copiedResetTimer) clearTimeout(copiedResetTimer)
    copiedResetTimer = setTimeout(() => {
      isCopied.value = false
      copiedResetTimer = null
    }, 1500)
  } catch (err) {
    showNotification('Gagal menyalin isi file ke clipboard', 2500)
  }
}

const handleFormat = async (pane: 'primary' | 'secondary' = 'primary') => {
  const editorRef = pane === 'secondary' ? secondaryMonacoRef.value : monacoRef.value
  const targetFile = pane === 'secondary' ? resolvedSecondaryFile.value : activeFile.value
  if (!targetFile || isFormatting.value) return

  editorRef?.flushContent?.()
  const targetId = targetFile.id
  const targetPath = targetFile.path
  const contentBefore = targetFile.content
  isFormatting.value = true

  try {
    const res = await formatCode(contentBefore, targetPath)
    const latest = openFiles.value.find(f => f.id === targetId)
    if (!latest || latest.content !== contentBefore) {
      return
    }
    if (res.success && res.formatted !== undefined) {
      updateContent(targetId, res.formatted)
      showNotification('Kode diformat dengan Prettier', 2500)
    } else {
      editorRef?.format()
      showNotification(res.error ? `Format: ${res.error}` : 'Format dengan Monaco', 2500)
    }
  } catch {
    const latest = openFiles.value.find(f => f.id === targetId)
    if (latest && latest.content === contentBefore) {
      editorRef?.format()
    }
  } finally {
    isFormatting.value = false
  }
}

const isTsRestarting = ref(false)
const isTsOrJsFile = computed(() => {
  if (!activeFile.value?.name) return false
  const ext = activeFile.value.name.split('.').pop()?.toLowerCase() || ''
  return ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue'].includes(ext)
})

const isTabTsOrJs = (name?: string) => {
  if (!name) return false
  const ext = name.split('.').pop()?.toLowerCase() || ''
  return ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue'].includes(ext)
}

const handleRestartTs = async () => {
  if (isTsRestarting.value) return
  monacoRef.value?.flushContent?.()
  isTsRestarting.value = true
  try {
    const res = await restartTypeScriptServer(
      activeWorkstation.value?.folderPath,
      activeFile.value?.path,
      activeFile.value?.content
    )
    showNotification(res.message, 4500)
  } catch (err: any) {
    showNotification(`Gagal me-restart TS Server: ${err?.message || err}`, 4000)
  } finally {
    isTsRestarting.value = false
  }
}

const toggleFullscreenEditor = () => {
  if (viewportMode.value === 'editor-full') {
    viewportMode.value = 'split'
  } else {
    viewportMode.value = 'editor-full'
  }
}
const handleSendContext = (selection?: { startLine: number; endLine: number }, target: 'primary' | 'secondary' = 'primary') => {
  const file = target === 'secondary' ? resolvedSecondaryFile.value : activeFile.value
  if (!file || file.isDiff || file.isScratchpad) return
  let resolvedSelection = selection
  if (!resolvedSelection) {
    const ed = target === 'secondary' ? secondaryMonacoRef.value?.getEditor?.() : monacoRef.value?.getEditor?.()
    const sel = ed?.getSelection?.()
    if (sel && sel.startLineNumber !== sel.endLineNumber) {
      resolvedSelection = { startLine: sel.startLineNumber, endLine: sel.endLineNumber }
    } else if (sel && sel.startLineNumber > 1) {
      resolvedSelection = { startLine: sel.startLineNumber, endLine: sel.startLineNumber }
    }
  }
  void sendContextToActiveTerminal(file.path, resolvedSelection)
}
const handleReviewFirstUnreviewed = async () => {
  const first = unreviewedDiffFiles.value[0]
  if (!first) return
  await openDiffForRelativePath(first)
}
const handleEditorPaneClick = () => {
  lastFocusedPane.value = 'editor'
}
const handleEditorPaneFocusIn = () => {
  lastFocusedPane.value = 'editor'
}
</script>

<template>
  <div
    id="code-editor-pane"
    :class="[
      'flex flex-col h-full w-full bg-[#12131a] select-none overflow-hidden relative',
      splitOrientation === 'horizontal' && viewportMode === 'split'
        ? (editorPosition === 'right' ? 'border-l border-border/80' : 'border-r border-border/80')
        : ''
    ]"
    @click="handleEditorPaneClick"
    @focusin="handleEditorPaneFocusIn"
  >
    <!-- Top Tabs Bar for Open Files -->
    <div class="flex items-center justify-between h-9 bg-[#0d0e14] border-b border-border px-1">
      <div
        ref="tabStripRef"
        class="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0"
        @wheel="onTabStripWheel"
      >
        <UiTooltip
          v-for="({ file, iconInfo }, index) in tabItems"
          :key="file.id"
          :text="file.path"
          side="bottom"
          class="contents"
        >
          <div
            :data-editor-tab-index="index"
            :data-editor-tab-active="activeFileId === file.id ? 'true' : undefined"
            :class="[
              'group flex shrink-0 items-center gap-1.5 px-3 py-1 text-xs font-mono cursor-pointer border-t-2 transition-all select-none relative touch-none',
              activeFileId === file.id
                ? 'bg-[#181924] text-foreground border-primary font-medium shadow-sm'
                : 'text-muted-foreground hover:bg-[#14151f] hover:text-foreground border-transparent',
              isDraggingTab && currentDragIndex === index
                ? 'ring-2 ring-primary bg-primary/20 scale-[1.02] z-20 shadow-md shadow-black/50'
                : ''
            ]"
            @pointerdown="handleTabPointerDown($event, index, file.id)"
            @click="!hasMoved && (activeFileId = file.id)"
            @contextmenu="handleTabContextMenu($event, file)"
          >
            <component
              :is="iconInfo.icon"
              :class="['w-3.5 h-3.5 flex-shrink-0', iconInfo.color]"
            />
            <span class="truncate max-w-[140px]">{{ file.name }}</span>
            <span v-if="file.isScratchpad" class="text-[9px] px-1 py-0.2 rounded bg-purple-500/20 text-purple-300 font-sans font-semibold flex-shrink-0">Draf</span>

            <!-- Dirty State Dot -->
            <UiTooltip v-if="file.isDirty" text="Ada perubahan belum disimpan" side="bottom" class="contents">
              <span class="w-2 h-2 rounded-full bg-amber-400 flex-shrink-0 animate-pulse" />
            </UiTooltip>

            <!-- Close File Tab -->
            <UiTooltip text="Tutup File" side="bottom" class="flex-shrink-0">
              <button
                class="p-0.5 rounded hover:bg-white/10 text-muted-foreground hover:text-foreground transition-colors ml-0.5"
                @click.stop="closeFile(file.id)"
              >
                <X class="w-3 h-3" />
              </button>
            </UiTooltip>
          </div>
        </UiTooltip>

        <!-- New Draft File Button -->
        <UiTooltip text="File Draf / Scratchpad Baru (Ctrl+N)" side="bottom">
          <button
            class="p-1 rounded hover:bg-[#181924] text-muted-foreground hover:text-foreground transition-colors ml-0.5 flex-shrink-0"
            @click="createScratchpadFile()"
          >
            <Plus class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <div v-if="openFiles.length === 0" class="text-[11px] text-muted-foreground/60 px-2 italic font-mono">
          No open files
        </div>
      </div>

      <!-- Editor Actions Right -->
      <div v-if="activeFile" class="flex items-center gap-1 pl-2 flex-shrink-0">
        <!-- Diff Toggle (Side-by-Side vs Inline) -->
        <UiTooltip
          v-if="activeFile.isDiff"
          :text="renderDiffSideBySide ? 'Beralih ke Tampilan Diff Inline' : 'Beralih ke Tampilan Diff Berdampingan (Side-by-Side)'"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium transition-colors',
              renderDiffSideBySide ? 'bg-primary/20 text-primary' : 'bg-secondary text-foreground'
            ]"
            @click="renderDiffSideBySide = !renderDiffSideBySide"
          >
            <GitCompare class="w-3 h-3 text-emerald-400" />
            <span>{{ renderDiffSideBySide ? 'Side-by-Side' : 'Inline' }}</span>
          </button>
        </UiTooltip>

        <!-- Toggle Word Wrap Button (Alt+Z) -->
        <UiTooltip
          v-if="!activeFile.isDiff"
          :text="`Word Wrap (${isWordWrap ? 'Aktif' : 'Nonaktif'}) - Alt+Z`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'p-1 rounded transition-colors',
              isWordWrap ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="isWordWrap = !isWordWrap"
          >
            <WrapText class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Toggle Minimap Button -->
        <UiTooltip
          v-if="!activeFile.isDiff"
          :text="`Minimap Editor (${settings.editorMinimap !== false ? 'Aktif' : 'Nonaktif'})`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'p-1 rounded transition-colors',
              settings.editorMinimap !== false ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="updateSettings({ editorMinimap: settings.editorMinimap === false ? true : false })"
          >
            <AlignJustify class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Toggle Whitespace Characters -->
        <UiTooltip
          v-if="!activeFile.isDiff"
          :text="`Tampilkan Whitespace (${settings.editorRenderWhitespace === 'all' ? 'Aktif (All)' : 'Nonaktif/Selection'})`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'p-1 rounded transition-colors',
              settings.editorRenderWhitespace === 'all' ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="updateSettings({ editorRenderWhitespace: settings.editorRenderWhitespace === 'all' ? 'selection' : 'all' })"
          >
            <Pilcrow class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Markdown Live Preview Toggle -->
        <UiTooltip
          v-if="isMarkdownFile"
          :text="`Markdown Live Preview (${isMarkdownPreviewOpen ? 'Tutup Preview' : 'Buka Preview'})`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'p-1 rounded transition-colors',
              isMarkdownPreviewOpen ? 'bg-primary text-primary-foreground font-semibold shadow-xs' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="isMarkdownPreviewOpen = !isMarkdownPreviewOpen"
          >
            <Eye class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Toggle Auto Save Button -->
        <UiTooltip
          :text="`Auto-Save (${isAutoSave ? 'Aktif' : 'Nonaktif'})`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'px-1.5 py-0.5 rounded text-[10px] font-mono transition-colors',
              isAutoSave ? 'bg-primary text-primary-foreground font-semibold' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="isAutoSave = !isAutoSave"
          >
            AutoSave
          </button>
        </UiTooltip>

        <!-- Split Editor Side-by-Side (2 Files) Button -->
        <UiTooltip
          text="Split Editor Kiri/Kanan (2 File Berdampingan)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'p-1 rounded transition-colors',
              isEditorPaneSplit ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
            ]"
            @click="toggleEditorPaneSplit"
          >
            <Columns2 class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Reload File from Disk Button -->
        <UiTooltip
          v-if="!activeFile.isDiff && !activeFile.isScratchpad"
          text="Muat Ulang File dari Disk (Reload / Sinkronkan)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="p-1 rounded text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            @click="reloadFile(activeFile.id)"
          >
            <RotateCw class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Restart TypeScript Server Button -->
        <UiTooltip
          v-if="isTsOrJsFile"
          text="Restart TypeScript Server & Sinkronkan tsconfig.json (Ctrl+Alt+T)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            :class="[
              'flex items-center gap-1 px-2 py-0.5 rounded text-xs transition-colors font-mono font-medium',
              isTsRestarting
                ? 'bg-blue-600/30 text-blue-300 animate-pulse'
                : 'bg-blue-950/60 hover:bg-blue-900 border border-blue-700/50 text-blue-300 hover:text-white'
            ]"
            :disabled="isTsRestarting"
            @click="handleRestartTs"
          >
            <RotateCw :class="['w-3 h-3 text-blue-400', isTsRestarting ? 'animate-spin' : '']" />
            <span class="text-[11px]">TS Server</span>
          </button>
        </UiTooltip>

        <!-- Prettier Format Button -->
        <UiTooltip
          text="Format Dokumen (Prettier / Shift+Alt+F)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="flex items-center gap-1 px-2 py-0.5 rounded bg-secondary/80 hover:bg-secondary text-foreground text-xs transition-colors font-medium"
            :disabled="isFormatting"
            @click="handleFormat('primary')"
          >
            <Sparkles class="w-3 h-3 text-amber-400" />
            <span class="hidden sm:inline text-[11px]">Format</span>
          </button>
        </UiTooltip>

        <!-- Save Button -->
        <UiTooltip
          v-if="activeFile.isDirty && !isAutoSave"
          text="Simpan File (Ctrl+S)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="flex items-center gap-1 px-2 py-0.5 rounded bg-primary text-primary-foreground text-xs hover:bg-primary/90 transition-all font-medium"
            @click="monacoRef?.flushContent?.(); saveFile(activeFile.id)"
          >
            <Save class="w-3 h-3" />
            <span>Save</span>
          </button>
        </UiTooltip>

        <!-- Quick Review Changed Files Button (when viewing normal code after AI edits) -->
        <UiTooltip
          v-if="!activeFile.isDiff && unreviewedDiffFiles.length > 0"
          :text="`Review ${unreviewedDiffFiles.length} file berubah dari Git (Diff)`"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-300 text-[11px] font-medium transition-colors cursor-pointer"
            @click="handleReviewFirstUnreviewed"
          >
            <GitCompare class="w-3 h-3 text-amber-400" />
            <span class="hidden sm:inline">Review</span>
            <span class="font-mono text-[10px]">{{ unreviewedDiffFiles.length }}</span>
          </button>
        </UiTooltip>

        <!-- Send @path:line Context Reference to Active AI Terminal -->
        <UiTooltip
          v-if="!activeFile.isDiff && !activeFile.isScratchpad"
          text="Kirim referensi @path:baris ke Terminal Aktif (Ctrl+Alt+L)"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-primary/20 text-muted-foreground hover:text-primary transition-colors cursor-pointer"
            aria-label="Kirim referensi file ke terminal aktif"
            @click="handleSendContext(undefined, 'primary')"
          >
            <AtSign class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <UiTooltip
          text="Salin Isi File"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            @click="copyAllCode"
          >
            <Check v-if="isCopied" class="w-3.5 h-3.5 text-emerald-400" />
            <Copy v-else class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>

        <!-- Maximize / Restore Editor Button -->
        <UiTooltip
          :text="viewportMode === 'editor-full' ? 'Kembalikan Tampilan Split' : 'Fullscreen Editor'"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            @click="toggleFullscreenEditor"
          >
            <Minimize2 v-if="viewportMode === 'editor-full'" class="w-3.5 h-3.5" />
            <Maximize2 v-else class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>

      <!-- Maximize / Restore Editor Button when no active file -->
      <div v-else class="flex items-center gap-1 pl-2 flex-shrink-0">
        <UiTooltip
          :text="viewportMode === 'editor-full' ? 'Kembalikan Tampilan Split' : 'Fullscreen Editor'"
          side="bottom"
          class="flex-shrink-0"
        >
          <button
            class="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
            @click="toggleFullscreenEditor"
          >
            <Minimize2 v-if="viewportMode === 'editor-full'" class="w-3.5 h-3.5" />
            <Maximize2 v-else class="w-3.5 h-3.5" />
          </button>
        </UiTooltip>
      </div>
    </div>

    <!-- Notification Toast -->
    <div
      v-if="editorNotification"
      class="absolute right-4 top-11 px-3 py-1 rounded bg-secondary text-foreground border border-border text-xs shadow-lg z-30 animate-in fade-in"
    >
      {{ editorNotification }}
    </div>

    <!-- Empty State when no file open -->
    <div
      v-if="!activeFile"
      class="flex-1 w-full h-full flex flex-col items-center justify-center p-6 text-center text-muted-foreground bg-[#0d0e14] select-none"
    >
      <FileCode class="w-10 h-10 mb-3 text-muted-foreground/30" />
      <h3 class="text-sm font-semibold text-foreground/80 mb-1">Editor Kode</h3>
      <p class="text-xs text-muted-foreground/60 max-w-xs mb-4">
        Pilih file dari sidebar explorer atau gunakan shortcut untuk membuka file.
      </p>
      <div class="flex flex-col gap-1.5 text-xs text-muted-foreground/80 font-mono w-48">
        <div class="flex items-center gap-2 justify-between">
          <span>Quick Open</span>
          <kbd class="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] text-foreground">Ctrl + P</kbd>
        </div>
        <div class="flex items-center gap-2 justify-between">
          <span>Cari di File</span>
          <kbd class="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] text-foreground">Ctrl + Shift + F</kbd>
        </div>
        <div class="flex items-center gap-2 justify-between">
          <span>Palette</span>
          <kbd class="px-1.5 py-0.5 rounded bg-muted/60 text-[10px] text-foreground">Ctrl + K</kbd>
        </div>
      </div>

      <button
        class="mt-4 flex items-center gap-1.5 px-3 py-1.5 rounded bg-primary/20 hover:bg-primary/30 text-primary font-medium text-xs transition-colors cursor-pointer"
        @click="createScratchpadFile()"
      >
        <Plus class="w-3.5 h-3.5" />
        <span>Buka File Draf / Catatan Baru (Ctrl+N)</span>
      </button>
    </div>

    <!-- Monaco Code Editor Main Area (Single or Split 2-Pane) -->
    <template v-else>
      <!-- Breadcrumbs -->
      <div
        v-if="activeFile && !activeFile.isDiff"
        class="flex items-center h-[26px] px-3 bg-[#0f1017] border-b border-border/40 text-[11px] font-mono text-muted-foreground select-none overflow-x-auto no-scrollbar shrink-0 gap-0.5"
      >
        <template v-for="(segment, idx) in breadcrumbSegments" :key="idx">
          <div
            v-if="segment.isFolder"
            class="flex items-center gap-1 hover:text-foreground hover:bg-white/5 px-1.5 py-0.5 rounded cursor-pointer transition-colors"
            @click="showBreadcrumbMenu($event, segment)"
          >
            <Folder class="w-3 h-3 text-muted-foreground/70" />
            <span>{{ segment.name }}</span>
          </div>
          <div
            v-else
            class="flex items-center gap-1 px-1.5 py-0.5 text-foreground font-medium"
          >
            <component
              v-if="segment.iconInfo"
              :is="segment.iconInfo.icon"
              :class="['w-3 h-3', segment.iconInfo.color]"
            />
            <span>{{ segment.name }}</span>
          </div>

          <ChevronRight v-if="idx < breadcrumbSegments.length - 1" class="w-3 h-3 text-muted-foreground/50 flex-shrink-0 mx-0.5" />
        </template>
      </div>

      <!-- Git Merge Conflict Quick Action Banner -->
      <div
        v-if="activeFileConflicts.length > 0"
        class="bg-amber-950/80 border-b border-amber-600/60 px-3 py-1.5 flex items-center justify-between text-xs select-none backdrop-blur-md animate-in fade-in z-20 flex-shrink-0"
      >
        <div class="flex items-center gap-2 text-amber-300 font-medium">
          <GitMerge class="w-4 h-4 text-amber-400 animate-pulse flex-shrink-0" />
          <span>Terdeteksi {{ activeFileConflicts.length }} blok konflik merge git</span>
        </div>
        <div class="flex items-center gap-1.5 font-sans">
          <button
            class="px-2 py-0.5 rounded bg-emerald-600/80 hover:bg-emerald-500 text-white font-medium text-[11px] transition-colors cursor-pointer"
            @click="handleResolveConflicts('current')"
          >
            Accept Current (HEAD)
          </button>
          <button
            class="px-2 py-0.5 rounded bg-sky-600/80 hover:bg-sky-500 text-white font-medium text-[11px] transition-colors cursor-pointer"
            @click="handleResolveConflicts('incoming')"
          >
            Accept Incoming ({{ activeFileConflicts[0]?.incomingBranch || 'Branch' }})
          </button>
          <button
            class="px-2 py-0.5 rounded bg-purple-600/80 hover:bg-purple-500 text-white font-medium text-[11px] transition-colors cursor-pointer"
            @click="handleResolveConflicts('both')"
          >
            Accept Both
          </button>
        </div>
      </div>

      <!-- Git Diff Review Header Banner -->
      <div
        v-if="activeFile && activeFile.isDiff"
        class="bg-[#10121a] border-b border-border/80 px-3 py-1.5 flex items-center justify-between text-xs select-none backdrop-blur-md animate-in fade-in z-20 flex-shrink-0"
      >
        <div class="flex items-center gap-2 min-w-0">
          <GitCompare class="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span class="font-medium text-foreground text-xs truncate">
            Review Perubahan: <span class="font-mono text-emerald-300 font-semibold">{{ activeDiffRelPath }}</span>
          </span>
          <span
            v-if="activeDiffStatus"
            :class="[
              'text-[10px] px-1.5 py-0.5 rounded font-mono font-semibold uppercase shrink-0',
              activeDiffStatus.type === 'staged' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
            ]"
          >
            {{ activeDiffStatus.type === 'staged' ? 'Approved (Staged)' : (activeDiffStatus.status || 'Modified') }}
          </span>

          <!-- File Counter (e.g. 1/3) -->
          <span v-if="allDiffFiles.length > 0" class="text-[10px] font-mono text-muted-foreground/80 shrink-0">
            ({{ diffFileIndex.current }}/{{ diffFileIndex.total }})
          </span>

          <!-- Line Changes Stats (+X -Y) -->
          <div
            v-if="diffStats.added > 0 || diffStats.deleted > 0"
            class="flex items-center gap-1.5 font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#181924] border border-border/50 shrink-0"
            title="Baris ditambah (+) dan dihapus (-)"
          >
            <span v-if="diffStats.added > 0" class="text-emerald-400 font-semibold">+{{ diffStats.added }}</span>
            <span v-if="diffStats.deleted > 0" class="text-rose-400 font-semibold">-{{ diffStats.deleted }}</span>
          </div>

          <!-- Hunk Navigation & Action Controls -->
          <div
            v-if="fileHunks.length > 0 && activeDiffStatus?.type !== 'staged'"
            class="flex items-center gap-1 font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#181924] border border-border/60 shrink-0 select-none"
            title="Navigasi dan aksi per-blok perubahan (hunk)"
          >
            <span class="text-muted-foreground font-medium mr-0.5">
              Hunk {{ focusedHunkIndex + 1 }}/{{ fileHunks.length }}
            </span>
            <div class="flex items-center gap-0.5">
              <button
                :disabled="focusedHunkIndex <= 0"
                class="p-0.5 rounded hover:bg-white/10 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                title="Hunk Sebelumnya (Alt+[)"
                @click="goToPrevHunk"
              >
                <ChevronUp class="w-3 h-3" />
              </button>
              <button
                :disabled="focusedHunkIndex >= fileHunks.length - 1"
                class="p-0.5 rounded hover:bg-white/10 text-muted-foreground hover:text-foreground disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                title="Hunk Berikutnya (Alt+])"
                @click="goToNextHunk"
              >
                <ChevronDown class="w-3 h-3" />
              </button>
            </div>
            <div class="h-3 w-px bg-border/60 mx-0.5" />
            <button
              class="flex items-center gap-0.5 px-1 py-0.5 rounded hover:bg-emerald-500/20 text-emerald-400 font-semibold cursor-pointer transition-colors"
              title="Stage Hunk ini saja ke index git (Alt+S)"
              @click="handleStageFocusedHunk"
            >
              <span>Stage Hunk</span>
            </button>
            <button
              class="flex items-center gap-0.5 px-1 py-0.5 rounded hover:bg-rose-500/20 text-rose-400 font-semibold cursor-pointer transition-colors ml-0.5"
              title="Batalkan (Discard) perubahan pada Hunk ini (Alt+D)"
              @click="handleDiscardFocusedHunk"
            >
              <span>Discard Hunk</span>
            </button>
          </div>
        </div>

        <div class="flex items-center gap-1.5 font-sans flex-shrink-0">
          <!-- Prev / Next file navigation -->
          <div v-if="allDiffFiles.length > 1" class="flex items-center bg-[#181924] border border-border/60 rounded p-0.5 mr-1">
            <button
              :disabled="!prevDiffFile"
              class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors"
              title="File perubahan sebelumnya (Alt+←)"
              @click="handlePrevDiff"
            >
              <ChevronLeft class="w-3.5 h-3.5" />
            </button>
            <button
              :disabled="!nextDiffFile"
              class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors"
              title="File perubahan berikutnya (Alt+→)"
              @click="handleNextDiff"
            >
              <ChevronRight class="w-3.5 h-3.5" />
            </button>
          </div>

          <!-- Reject Button (Discard) -->
          <button
            v-if="activeDiffStatus?.type !== 'staged'"
            class="flex items-center gap-1 px-2.5 py-1 rounded bg-rose-950/70 hover:bg-rose-900 border border-rose-700/60 text-rose-200 hover:text-white font-medium text-[11px] transition-all cursor-pointer shadow-xs disabled:opacity-50"
            :disabled="isReviewProcessing"
            title="Tolak / batalkan perubahan file ini (Alt+R)"
            @click="handleRejectDiff"
          >
            <RotateCcw class="w-3 h-3 text-rose-400" />
            <span>Reject</span>
            <kbd class="text-[9px] px-1 py-0.2 rounded bg-rose-900/80 font-mono text-rose-300">Alt+R</kbd>
          </button>

          <!-- Approve Button (Stage) -->
          <button
            v-if="activeDiffStatus?.type !== 'staged'"
            class="flex items-center gap-1 px-2.5 py-1 rounded bg-emerald-950/70 hover:bg-emerald-900 border border-emerald-600/60 text-emerald-300 hover:text-white font-medium text-[11px] transition-all cursor-pointer shadow-xs disabled:opacity-50"
            :disabled="isReviewProcessing"
            title="Setujui perubahan file ini (Alt+A)"
            @click="handleApproveDiff"
          >
            <Check class="w-3.5 h-3.5 text-emerald-400" />
            <span>Approve</span>
            <kbd class="text-[9px] px-1 py-0.2 rounded bg-emerald-900/80 font-mono text-emerald-300">Alt+A</kbd>
          </button>

          <!-- Approve & Next Button (Stage & Jump to Next) -->
          <button
            v-if="activeDiffStatus?.type !== 'staged' && (nextDiffFile || unreviewedDiffFiles.length > 1)"
            class="flex items-center gap-1.5 px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-[11px] transition-all cursor-pointer shadow-xs disabled:opacity-50"
            :disabled="isReviewProcessing"
            title="Setujui dan otomatis buka file perubahan berikutnya (Ctrl+Enter)"
            @click="handleApproveAndNext"
          >
            <CheckCheck class="w-3.5 h-3.5" />
            <span>Approve & Next</span>
            <kbd class="text-[9px] px-1 py-0.2 rounded bg-emerald-700 font-mono text-emerald-100 font-semibold">Ctrl+↵</kbd>
          </button>

          <!-- Unstage Button if already staged -->
          <button
            v-else-if="activeDiffStatus?.type === 'staged'"
            class="flex items-center gap-1 px-2.5 py-1 rounded bg-amber-950/70 hover:bg-amber-900 border border-amber-700/60 text-amber-200 hover:text-white font-medium text-[11px] transition-all cursor-pointer shadow-xs disabled:opacity-50"
            :disabled="isReviewProcessing"
            title="Batalkan approval (unstage file)"
            @click="handleUnstageDiff"
          >
            <RotateCcw class="w-3 h-3 text-amber-400" />
            <span>Unstage</span>
          </button>

          <!-- Diff Mode Toggle (Side-by-Side vs Inline) -->
          <button
            class="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium bg-[#1e202e] hover:bg-[#282a3c] text-foreground border border-border/60 transition-colors ml-1"
            title="Beralih antara Side-by-Side dan Inline Diff"
            @click="renderDiffSideBySide = !renderDiffSideBySide"
          >
            <span>{{ renderDiffSideBySide ? 'Side-by-Side' : 'Inline' }}</span>
          </button>

          <!-- Close Diff Tab Button -->
          <button
            class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors ml-0.5"
            title="Tutup Diff"
            @click="closeFile(activeFile.id)"
          >
            <X class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div id="split-editor-container" class="flex-1 w-full h-full overflow-hidden bg-[#0d0e14] flex flex-row relative">
        <!-- Left / Primary Editor Pane -->
        <div
          :style="{ width: isEditorPaneSplit && resolvedSecondaryFile ? `${splitEditorRatio}%` : '100%' }"
          class="h-full overflow-hidden relative transition-none flex-shrink-0"
        >
          <!-- Lazy Loading State -->
          <div
            v-if="activeFile.needsLoad"
            class="w-full h-full flex items-center justify-center text-xs text-muted-foreground font-mono"
          >
            Memuat {{ activeFile.name }}...
          </div>

          <!-- Monaco Diff Editor Mode -->
          <MonacoDiffEditor
            ref="monacoDiffRef"
            v-else-if="activeFile.isDiff"
            :key="activeFile.id"
            :original-value="activeFile.diffOriginalContent || ''"
            :modified-value="activeFile.content"
            :filename="activeFile.name"
            :readonly="activeDiffStatus?.type === 'staged'"
            :render-side-by-side="renderDiffSideBySide"
            @update:modified-value="updateContent(activeFile.id, $event)"
            @save="saveFile(activeFile.id)"
            @approve="handleApproveDiff"
            @approve-and-next="handleApproveAndNext"
            @reject="handleRejectDiff"
            @prev-diff="handlePrevDiff"
            @next-diff="handleNextDiff"
            @stage-hunk="handleStageHunk"
            @discard-hunk="handleDiscardHunk"
            @stage-focused-hunk="handleStageFocusedHunk"
            @discard-focused-hunk="handleDiscardFocusedHunk"
            @prev-hunk="goToPrevHunk"
            @next-hunk="goToNextHunk"
            @hunks-updated="onHunksUpdated"
            @active-hunk-changed="onActiveHunkChanged"
          />

          <!-- Regular Monaco Editor Mode (with optional Markdown Live Preview) -->
          <div v-else class="flex flex-row h-full w-full overflow-hidden">
            <div :class="[isMarkdownPreviewOpen && isMarkdownFile ? 'w-1/2 border-r border-border' : 'w-full', 'h-full overflow-hidden relative']">
              <MonacoEditor
                ref="monacoRef"
                :model-value="activeFile.content"
                :filename="activeFile.name"
                :file-path="activeFile.path"
                :word-wrap="isWordWrap"
                @update:model-value="updateContent(activeFile.id, $event)"
                @save="saveFile(activeFile.id)"
                @format="handleFormat('primary')"
                @restart-ts="handleRestartTs"
                @toggle-word-wrap="isWordWrap = !isWordWrap"
                @send-context="handleSendContext($event, 'primary')"
                @blur="handleFocusLoss"
              />
            </div>
            <div
              v-if="isMarkdownPreviewOpen && isMarkdownFile"
              class="w-1/2 h-full overflow-y-auto bg-[#0e0f17] p-5 prose prose-invert max-w-none text-foreground select-text"
              v-html="renderedMarkdown"
            />
          </div>
        </div>

        <!-- Draggable Resizer between Left & Right Editor Panes -->
        <div
          v-if="isEditorPaneSplit && resolvedSecondaryFile"
          class="w-1.5 h-full bg-border hover:bg-primary cursor-col-resize flex-shrink-0 transition-colors z-10 select-none flex items-center justify-center group"
          @mousedown="startPaneSplitDrag"
        >
          <div class="w-0.5 h-6 bg-muted-foreground/30 group-hover:bg-primary-foreground rounded-full" />
        </div>

        <!-- Right / Secondary Editor Pane (Split Editor 2 Files) -->
        <template v-if="isEditorPaneSplit && resolvedSecondaryFile">
          <div class="flex-1 h-full overflow-hidden flex flex-col relative bg-[#0b0c10] min-w-0">
            <!-- Secondary Pane Subheader / Selector -->
            <div class="flex items-center justify-between h-7 px-2 bg-[#090a0f] border-b border-border/60 text-xs">
              <select
                :value="resolvedSecondaryFile.id"
                class="bg-transparent border-none text-[11px] font-mono text-muted-foreground hover:text-foreground outline-none cursor-pointer max-w-[160px]"
                @change="secondaryFileId = ($event.target as HTMLSelectElement).value"
              >
                <option
                  v-for="f in nonDiffOpenFiles"
                  :key="f.id"
                  :value="f.id"
                  class="bg-[#12131a] text-foreground"
                >
                  {{ f.name }}
                </option>
              </select>
              <UiTooltip text="Tutup Pane Kanan" side="bottom" class="flex-shrink-0">
                <button
                  class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-foreground text-[10px]"
                  @click="isEditorPaneSplit = false"
                >
                  <X class="w-3 h-3" />
                </button>
              </UiTooltip>
            </div>
            <div class="flex-1 w-full h-full overflow-hidden relative">
              <div
                v-if="resolvedSecondaryFile.needsLoad"
                class="w-full h-full flex items-center justify-center text-xs text-muted-foreground font-mono"
              >
                Memuat {{ resolvedSecondaryFile.name }}...
              </div>
              <MonacoEditor
                v-else
                ref="secondaryMonacoRef"
                :model-value="resolvedSecondaryFile.content"
                :filename="resolvedSecondaryFile.name"
                :file-path="resolvedSecondaryFile.path"
                :word-wrap="isWordWrap"
                @update:model-value="updateContent(resolvedSecondaryFile.id, $event)"
                @save="saveFile(resolvedSecondaryFile.id)"
                @format="handleFormat('secondary')"
                @restart-ts="handleRestartTs"
                @toggle-word-wrap="isWordWrap = !isWordWrap"
                @send-context="handleSendContext($event, 'secondary')"
                @blur="handleFocusLoss"
              />
            </div>
          </div>
        </template>
      </div>
    </template>

    <!-- Breadcrumb Popover -->
    <Teleport to="body">
      <div
        v-if="breadcrumbPopover"
        class="fixed inset-0 z-[99]"
        @click="closeBreadcrumbMenu"
      />
      <div
        v-if="breadcrumbPopover"
        class="fixed z-[100] min-w-[200px] max-w-[300px] max-h-[300px] overflow-y-auto overflow-x-hidden bg-[#14151f] border border-border/80 rounded shadow-xl p-1 text-[11px] font-mono text-foreground animate-in fade-in zoom-in-95 duration-100"
        :style="{ top: `${breadcrumbPopover.top}px`, left: `${breadcrumbPopover.left}px` }"
        @click.stop
      >
        <div v-if="breadcrumbPopover.entries.length === 0" class="px-2 py-1.5 text-muted-foreground italic">
          (Empty folder)
        </div>
        <button
          v-for="{ entry, iconInfo } in breadcrumbPopoverItems"
          :key="entry.path"
          class="w-full flex items-center gap-2 px-2 py-1.5 rounded hover:bg-accent text-left transition-colors truncate"
          @click="handleBreadcrumbItemClick(entry)"
        >
          <template v-if="entry.is_dir">
            <Folder class="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />
            <span class="truncate">{{ entry.name }}</span>
          </template>
          <template v-else-if="iconInfo">
            <component
              :is="iconInfo.icon"
              :class="['w-3.5 h-3.5 flex-shrink-0', iconInfo.color]"
            />
            <span class="truncate">{{ entry.name }}</span>
          </template>
        </button>
      </div>
    </Teleport>

    <!-- Tab Right Click Context Menu -->
    <Teleport to="body">
      <div
        v-if="tabContextMenu.visible && tabContextMenu.file"
        ref="tabContextMenuRef"
        class="fixed z-[100] min-w-[190px] max-h-[calc(100vh-16px)] overflow-y-auto bg-[#14151f] border border-border/80 rounded-lg shadow-2xl p-1 text-xs font-sans text-foreground animate-in fade-in zoom-in-95 duration-100"
        :style="tabContextMenuPos"
        @click.stop
      >
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="saveFile(tabContextMenu.file?.id); closeTabContextMenu()"
        >
          <Save class="w-3.5 h-3.5 text-primary" />
          <span>Save (Ctrl+S)</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="openPathDefault(tabContextMenu.file?.path || ''); closeTabContextMenu()"
        >
          <ExternalLink class="w-3.5 h-3.5 text-sky-400" />
          <span>Buka dengan Aplikasi Bawaan</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="revealInExplorer(tabContextMenu.file?.path || ''); closeTabContextMenu()"
        >
          <FolderOpen class="w-3.5 h-3.5 text-muted-foreground" />
          <span>Buka di File Explorer</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="copyRelativePath(tabContextMenu.file?.path || ''); closeTabContextMenu()"
        >
          <Copy class="w-3.5 h-3.5 text-muted-foreground" />
          <span>Salin Path Relatif</span>
        </button>
        <button
          v-if="!tabContextMenu.file?.isDiff && !tabContextMenu.file?.isScratchpad"
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="reloadFile(tabContextMenu.file?.id); closeTabContextMenu()"
        >
          <RotateCw class="w-3.5 h-3.5 text-muted-foreground" />
          <span>Muat Ulang dari Disk</span>
        </button>
        <button
          v-if="isTabTsOrJs(tabContextMenu.file?.name)"
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors text-blue-300 hover:text-blue-200"
          @click="handleRestartTs(); closeTabContextMenu()"
        >
          <RotateCw class="w-3.5 h-3.5 text-blue-400" />
          <span>Restart TS Server & Sync</span>
        </button>
        <div class="my-1 border-t border-border/50" />
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="closeFile(tabContextMenu.file?.id); closeTabContextMenu()"
        >
          <X class="w-3.5 h-3.5 text-muted-foreground" />
          <span>Tutup</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="closeTabsToTheRight(tabContextMenu.file?.id || ''); closeTabContextMenu()"
        >
          <span>Tutup Tab ke Kanan</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="closeOtherTabs(tabContextMenu.file?.id); closeTabContextMenu()"
        >
          <span>Tutup Tab Lainnya</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-accent text-left transition-colors"
          @click="reopenClosedTab(); closeTabContextMenu()"
        >
          <span>Buka Kembali Tab Ditutup</span>
        </button>
        <button
          class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded hover:bg-destructive/20 text-destructive text-left transition-colors"
          @click="closeAllTabs(); closeTabContextMenu()"
        >
          <span>Tutup Semua Tab</span>
        </button>
      </div>
    </Teleport>

    <!-- Unsaved Changes Modal Confirmation -->
    <Teleport to="body">
      <div
        v-if="unsavedConfirmFile"
        class="fixed inset-0 z-[100] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
      >
        <div class="bg-[#181924] border border-border rounded-lg p-5 max-w-sm w-full shadow-2xl space-y-4 animate-in zoom-in-95">
          <div class="flex items-start gap-3">
            <AlertTriangle class="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
            <div>
              <h4 class="text-sm font-semibold text-foreground">Simpan Perubahan?</h4>
              <p class="text-xs text-muted-foreground mt-1">
                File <span class="text-foreground font-mono font-medium">{{ unsavedConfirmFile.name }}</span> memiliki perubahan yang belum disimpan.
              </p>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2 pt-2">
            <button
              class="px-3 py-1.5 rounded text-xs bg-muted hover:bg-muted/80 text-foreground transition-colors"
              @click="unsavedConfirmFile = null"
            >
              Batal
            </button>
            <button
              class="px-3 py-1.5 rounded text-xs bg-destructive/80 hover:bg-destructive text-destructive-foreground transition-colors"
              @click="discardAndClose"
            >
              Jangan Simpan
            </button>
            <button
              class="px-3 py-1.5 rounded text-xs bg-primary hover:bg-primary/90 text-primary-foreground font-medium transition-colors"
              @click="saveAndClose"
            >
              Simpan
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.no-scrollbar::-webkit-scrollbar {
  display: none;
}
</style>
