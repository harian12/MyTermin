<script setup lang="ts">
import {
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Terminal
} from 'lucide-vue-next'
import type { FileEntry } from '~/types/terminal'
import { getFileIcon } from '~/utils/fileIcons'
import { getParentDirPath } from '~/composables/useProjectExplorer'

interface Props {
  entry: FileEntry
  depth?: number
  rootPath?: string
}

const props = withDefaults(defineProps<Props>(), {
  depth: 0,
  rootPath: ''
})

const emit = defineEmits<{
  (e: 'select-file', entry: FileEntry): void
  (e: 'open-terminal-here', dirPath: string): void
  (e: 'refresh-tree'): void
  (e: 'action-context', payload: { action: string; entry: FileEntry; x: number; y: number }): void
}>()

const {
  gitStatusMap,
  gitStatusMapLower,
  changedFoldersSet,
  readDirectory,
  moveEntryToFolder,
  fileClipboard,
  isFolderExpanded,
  setFolderExpanded,
  explorerRefreshVersion,
  explorerDirtyFolders,
  filterOnlyGitChanges,
  isEntryOrChildrenChanged
} = useProjectExplorer()
const { activeWorkstation } = useWorkspaceStore()
const collapseVersion = useState<number>('explorer-collapse-all-version', () => 0)

const currentRoot = computed(() => props.rootPath || activeWorkstation.value?.folderPath || '')
const rootNorm = computed(() => currentRoot.value.replace(/\\/g, '/').replace(/\/+$/, ''))
const rootLower = computed(() => rootNorm.value.toLowerCase())
const entryNorm = computed(() => props.entry.path.replace(/\\/g, '/'))
const entryRel = computed(() => {
  if (!rootLower.value) return null
  if (!entryNorm.value.toLowerCase().startsWith(`${rootLower.value}/`)) return null
  return entryNorm.value.slice(rootNorm.value.length + 1)
})

const PAGE_SIZE = 200
const visibleLimit = ref(PAGE_SIZE)

const isExpanded = ref(false)
const isLoading = ref(false)
const children = ref<FileEntry[]>([])
const hasLoaded = ref(false)
const isDragOver = ref(false)
let loadSeq = 0

const normalizeLower = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const selfKey = computed(() => normalizeLower(props.entry.path))
const fileIcon = computed(() => getFileIcon(props.entry.name))

const loadFolderChildren = async () => {
  if (!props.entry.is_dir) return
  const seq = ++loadSeq
  isLoading.value = true
  try {
    const entries = await readDirectory(props.entry.path)
    if (seq === loadSeq) {
      children.value = entries
      hasLoaded.value = true
    }
  } finally {
    if (seq === loadSeq) {
      isLoading.value = false
    }
  }
}

// Sinkronkan status buka dari state konfigurasi (persisten lintas sesi)
watch(
  () => (props.entry.is_dir && currentRoot.value ? isFolderExpanded(props.entry.path, currentRoot.value) : false),
  async (expanded) => {
    if (props.entry.is_dir) {
      if (expanded && !isExpanded.value) {
        isExpanded.value = true
        if (!hasLoaded.value) {
          await loadFolderChildren()
        }
      } else if (!expanded && isExpanded.value) {
        isExpanded.value = false
      }
    }
  },
  { immediate: true }
)

// Targeted folder invalidation: hanya folder yang berubah yang di-reload
watch(
  () => (props.entry.is_dir ? (explorerDirtyFolders.value[selfKey.value] || 0) : 0),
  async (ver, prev) => {
    if (!props.entry.is_dir || ver === prev) return
    if (isExpanded.value) {
      await loadFolderChildren()
    } else {
      hasLoaded.value = false
    }
  }
)

// Full refresh (tombol Refresh eksplisit): folder tertutup di-mark stale agar segar saat dibuka lagi
watch(explorerRefreshVersion, async () => {
  if (!props.entry.is_dir) return
  if (isExpanded.value) {
    await loadFolderChildren()
  } else {
    hasLoaded.value = false
  }
})

watch(collapseVersion, () => {
  isExpanded.value = false
})

let dragOverTimer: ReturnType<typeof setTimeout> | null = null

const isCut = computed(() => {
  if (fileClipboard.value?.mode !== 'cut' || !fileClipboard.value?.entry.path) return false
  return normalizeLower(fileClipboard.value.entry.path) === selfKey.value
})

const handleDragStart = (e: DragEvent) => {
  if (e.dataTransfer) {
    e.dataTransfer.setData('text/plain', props.entry.path)
    e.dataTransfer.setData('application/x-mytermin-isdir', props.entry.is_dir ? '1' : '0')
    e.dataTransfer.effectAllowed = 'move'
  }
}

const handleDragOver = (e: DragEvent) => {
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'move'
  }
  isDragOver.value = true

  // Auto-expand folder jika di-hover selama 500ms
  if (props.entry.is_dir && !isExpanded.value && !dragOverTimer) {
    dragOverTimer = setTimeout(() => {
      if (isDragOver.value && !isExpanded.value) {
        toggleExpand()
      }
    }, 500)
  }
}

const handleDragLeave = (e: DragEvent) => {
  const current = e.currentTarget as HTMLElement | null
  const related = e.relatedTarget as Node | null
  if (current && related && current.contains(related)) return
  isDragOver.value = false
  if (dragOverTimer) {
    clearTimeout(dragOverTimer)
    dragOverTimer = null
  }
}

const handleDrop = async (e: DragEvent) => {
  e.preventDefault()
  e.stopPropagation()
  isDragOver.value = false
  if (dragOverTimer) {
    clearTimeout(dragOverTimer)
    dragOverTimer = null
  }

  const isDirRaw = e.dataTransfer?.getData('application/x-mytermin-isdir')
  if (isDirRaw !== '1' && isDirRaw !== '0') return

  const sourcePath = e.dataTransfer?.getData('text/plain')
  if (!sourcePath || normalizeLower(sourcePath) === selfKey.value) return
  const sourceIsDir = isDirRaw === '1'

  const targetDir = props.entry.is_dir
    ? props.entry.path
    : getParentDirPath(props.entry.path)
  if (!targetDir) return

  const sourceParent = getParentDirPath(sourcePath)
  const ok = await moveEntryToFolder(sourcePath, targetDir, sourceIsDir)
  if (ok) {
    const rootKey = normalizeLower(currentRoot.value)
    if (
      rootKey &&
      (normalizeLower(sourceParent) === rootKey || normalizeLower(targetDir) === rootKey)
    ) {
      emit('refresh-tree')
    }
  }
}

onBeforeUnmount(() => {
  if (dragOverTimer) {
    clearTimeout(dragOverTimer)
    dragOverTimer = null
  }
})

const currentGitStatus = computed(() => {
  if (!rootLower.value) return props.entry.gitStatus
  const rel = entryRel.value
  if (!rel) return undefined
  return gitStatusMap.value[rel] ?? gitStatusMapLower.value[rel.toLowerCase()]
})

const folderHasGitChanges = computed(() => {
  if (!props.entry.is_dir || !rootLower.value) return false
  const rel = entryRel.value
  if (!rel) return false
  return changedFoldersSet.value.has(rel.toLowerCase())
})

const displayedChildren = computed(() => {
  if (!filterOnlyGitChanges.value || !currentRoot.value) {
    return children.value
  }
  return children.value.filter((child) => isEntryOrChildrenChanged(child, currentRoot.value))
})

const paginatedChildren = computed(() => displayedChildren.value.slice(0, visibleLimit.value))
const remainingChildrenCount = computed(() => Math.max(0, displayedChildren.value.length - visibleLimit.value))
const showMoreChildren = () => {
  visibleLimit.value += PAGE_SIZE
}

// Hindari cascade readDirectory massal: hanya auto-expand dangkal saat perubahan sedikit
watch(
  () => filterOnlyGitChanges.value,
  async (onlyGit) => {
    if (
      onlyGit &&
      props.entry.is_dir &&
      props.depth < 2 &&
      folderHasGitChanges.value &&
      changedFoldersSet.value.size <= 10 &&
      !isExpanded.value
    ) {
      isExpanded.value = true
      if (!hasLoaded.value) {
        await loadFolderChildren()
      }
    }
  }
)

const toggleExpand = async () => {
  if (!props.entry.is_dir) {
    emit('select-file', props.entry)
    return
  }

  const nextState = !isExpanded.value
  isExpanded.value = nextState
  setFolderExpanded(props.entry.path, nextState, currentRoot.value)

  if (nextState && !hasLoaded.value) {
    await loadFolderChildren()
  }
}

const refreshFolder = async () => {
  if (props.entry.is_dir) {
    if (isExpanded.value) {
      await loadFolderChildren()
    } else {
      hasLoaded.value = false
    }
  }
}

defineExpose({ refreshFolder })

const getGitStatusColor = (status?: string) => {
  if (!status) return ''
  const s = status.trim().toUpperCase()
  if (s.includes('M')) return 'text-amber-400 font-medium'
  if (s.includes('?') || s.includes('U')) return 'text-emerald-400 font-medium'
  if (s.includes('A')) return 'text-green-400 font-medium'
  if (s.includes('D')) return 'text-rose-400 font-medium'
  return 'text-sky-400 font-medium'
}

const getGitBadgeLabel = (status?: string) => {
  if (!status) return null
  const s = status.trim().toUpperCase()
  if (s.includes('M')) return 'M'
  if (s.includes('?') || s.includes('U')) return 'U'
  if (s.includes('A')) return 'A'
  if (s.includes('D')) return 'D'
  return s.charAt(0) || '•'
}

const handleContextMenu = (e: MouseEvent) => {
  e.preventDefault()
  e.stopPropagation()
  emit('action-context', {
    action: 'context',
    entry: props.entry,
    x: e.clientX,
    y: e.clientY
  })
}
</script>

<template>
  <div class="select-none text-xs">
    <!-- Row Item -->
    <div
      :title="entry.path"
      :class="[
        'flex items-center gap-1.5 py-1 px-1.5 rounded-sm hover:bg-[#1e1f2b] cursor-pointer group transition-colors relative',
        entry.is_dir ? 'text-foreground font-medium' : 'text-muted-foreground hover:text-foreground',
        isDragOver ? 'ring-1 ring-primary bg-primary/20' : '',
        isCut ? 'opacity-40 italic' : '',
        getGitStatusColor(currentGitStatus)
      ]"
      :style="{ paddingLeft: `${depth * 14 + 6}px` }"
      :draggable="true"
      @dragstart="handleDragStart"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
      @click="toggleExpand"
      @contextmenu="handleContextMenu"
    >
      <!-- Folder Arrow -->
      <span v-if="entry.is_dir" class="w-3.5 h-3.5 flex items-center justify-center flex-shrink-0 text-muted-foreground">
        <ChevronDown v-if="isExpanded" class="w-3 h-3" />
        <ChevronRight v-else class="w-3 h-3" />
      </span>
      <span v-else class="w-3.5 h-3.5 flex-shrink-0" />

      <!-- Node Icon -->
      <template v-if="entry.is_dir">
        <FolderOpen v-if="isExpanded" class="w-3.5 h-3.5 text-primary flex-shrink-0" />
        <Folder v-else :class="['w-3.5 h-3.5 flex-shrink-0', folderHasGitChanges ? 'text-amber-400' : 'text-primary/80']" />
      </template>
      <template v-else>
        <component
          :is="fileIcon.icon"
          :class="['w-3.5 h-3.5 flex-shrink-0', fileIcon.color]"
        />
      </template>

      <!-- Node Name -->
      <span :class="['truncate min-w-0 flex-1 font-mono text-[11px]', getGitStatusColor(currentGitStatus)]">
        {{ entry.name }}
      </span>

      <!-- Folder Modified Dot Indicator -->
      <span
        v-if="entry.is_dir && folderHasGitChanges && !isExpanded"
        title="Folder memiliki file yang diubah"
        class="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0"
      />

      <!-- Git Status Badge -->
      <span
        v-if="currentGitStatus && getGitBadgeLabel(currentGitStatus)"
        :class="[
          'text-[9px] font-bold px-1 rounded font-mono flex-shrink-0 ml-1',
          currentGitStatus.includes('M') ? 'bg-amber-400/20 text-amber-400' :
          currentGitStatus.includes('?') ? 'bg-emerald-400/20 text-emerald-400' :
          currentGitStatus.includes('D') ? 'bg-rose-400/20 text-rose-400' : 'bg-primary/20 text-primary'
        ]"
      >
        {{ getGitBadgeLabel(currentGitStatus) }}
      </span>

      <!-- Quick Action: Buka Terminal di Folder ini (Hover) -->
      <button
        v-if="entry.is_dir"
        title="Buka Terminal di Direktori Ini"
        class="hidden group-hover:flex items-center justify-center p-0.5 hover:bg-primary/20 text-muted-foreground hover:text-primary rounded ml-1 transition-colors"
        @click.stop="emit('open-terminal-here', entry.path)"
      >
        <Terminal class="w-3 h-3" />
      </button>
    </div>

    <!-- Children Nodes -->
    <div v-if="entry.is_dir && isExpanded">
      <div v-if="isLoading" class="py-1 text-[11px] text-muted-foreground/60" :style="{ paddingLeft: `${(depth + 1) * 14 + 6}px` }">
        Memuat...
      </div>
      <div v-else-if="displayedChildren.length === 0" class="py-1 text-[11px] text-muted-foreground/50 italic" :style="{ paddingLeft: `${(depth + 1) * 14 + 6}px` }">
        Folder kosong
      </div>
      <FileTreeNode
        v-for="child in paginatedChildren"
        :key="child.path"
        :entry="child"
        :depth="depth + 1"
        :root-path="rootPath"
        @select-file="(f) => emit('select-file', f)"
        @open-terminal-here="(p) => emit('open-terminal-here', p)"
        @refresh-tree="emit('refresh-tree')"
        @action-context="(payload) => emit('action-context', payload)"
      />
      <button
        v-if="remainingChildrenCount > 0"
        class="w-full text-left py-1 text-[10px] text-primary hover:underline cursor-pointer"
        :style="{ paddingLeft: `${(depth + 1) * 14 + 20}px` }"
        @click.stop="showMoreChildren"
      >
        Tampilkan lebih banyak... ({{ remainingChildrenCount }} lagi)
      </button>
    </div>
  </div>
</template>
