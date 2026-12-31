<script setup lang="ts">
import { ref, computed } from 'vue'
import {
  Folder,
  FolderOpen,
  ChevronRight,
  ChevronDown,
  Plus,
  Minus,
  Check,
  RotateCcw,
  Trash2
} from 'lucide-vue-next'
import { getFileIcon } from '~/utils/fileIcons'

export interface GitTreeNode {
  name: string
  path: string
  isDir: boolean
  status?: string
  isStaged?: boolean
  isUntracked?: boolean
  children?: GitTreeNode[]
}

interface Props {
  node: GitTreeNode
  depth?: number
  mode: 'staged' | 'unstaged'
}

const props = withDefaults(defineProps<Props>(), {
  depth: 0
})

const emit = defineEmits<{
  (e: 'open-diff', path: string): void
  (e: 'stage', path: string): void
  (e: 'unstage', path: string): void
  (e: 'discard', payload: { path: string; isUntracked: boolean }): void
  (e: 'stage-folder', files: string[]): void
  (e: 'unstage-folder', files: string[]): void
  (e: 'discard-folder', payload: { folderName: string; files: { path: string; isUntracked: boolean }[] }): void
}>()

const PAGE_SIZE = 200
const visibleLimit = ref(PAGE_SIZE)

// Hitung jumlah file dengan early-exit agar folder raksasa tidak membebani render awal
const countLeafFiles = (treeNode: GitTreeNode, cap = 101): number => {
  let count = 0
  const stack: GitTreeNode[] = [treeNode]
  while (stack.length > 0 && count < cap) {
    const item = stack.pop()!
    if (item.isDir) {
      if (item.children) {
        for (let i = item.children.length - 1; i >= 0; i--) {
          stack.push(item.children[i]!)
        }
      }
    } else {
      count++
    }
  }
  return count
}

// Collect all leaf files inside folder node
const collectFolderFiles = (treeNode: GitTreeNode): { path: string; isUntracked: boolean }[] => {
  const result: { path: string; isUntracked: boolean }[] = []
  const traverse = (item: GitTreeNode) => {
    if (item.isDir) {
      if (item.children) {
        item.children.forEach(traverse)
      }
    } else {
      result.push({
        path: item.path,
        isUntracked: Boolean(item.isUntracked)
      })
    }
  }
  traverse(treeNode)
  return result
}

const handleFolderStage = () => {
  const files = collectFolderFiles(props.node).map(f => f.path)
  if (files.length > 0) {
    emit('stage-folder', files)
  }
}

const handleFolderUnstage = () => {
  const files = collectFolderFiles(props.node).map(f => f.path)
  if (files.length > 0) {
    emit('unstage-folder', files)
  }
}

const handleFolderDiscard = () => {
  const files = collectFolderFiles(props.node)
  if (files.length > 0) {
    emit('discard-folder', {
      folderName: props.node.name,
      files
    })
  }
}

// Auto-collapse subtree yang sangat besar (>100 file) agar tidak membekukan DOM
const isExpanded = ref(props.node.isDir ? countLeafFiles(props.node, 101) <= 100 : false)
const fileIcon = computed(() => getFileIcon(props.node.name))

const visibleChildren = computed(() => {
  const list = props.node.children || []
  return list.slice(0, visibleLimit.value)
})

const remainingChildrenCount = computed(() => {
  const total = props.node.children?.length || 0
  return Math.max(0, total - visibleLimit.value)
})

const showMoreChildren = () => {
  visibleLimit.value += PAGE_SIZE
}

const toggleExpand = () => {
  if (props.node.isDir) {
    isExpanded.value = !isExpanded.value
  }
}
</script>

<template>
  <div class="select-none font-mono text-xs">
    <!-- Folder Node -->
    <div
      v-if="node.isDir"
      :title="node.path"
      class="group flex items-center justify-between py-1 px-1.5 rounded hover:bg-[#181924] cursor-pointer text-muted-foreground hover:text-foreground transition-colors"
      :style="{ paddingLeft: `${depth * 12 + 6}px` }"
      @click="toggleExpand"
    >
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <component
          :is="isExpanded ? ChevronDown : ChevronRight"
          class="w-3 h-3 text-muted-foreground/70 flex-shrink-0"
        />
        <component
          :is="isExpanded ? FolderOpen : Folder"
          class="w-3.5 h-3.5 text-primary/80 flex-shrink-0"
        />
        <span class="truncate text-[11px] font-medium text-foreground/90">{{ node.name }}</span>
      </div>

      <!-- Folder Hover Actions -->
      <div class="hidden group-hover:flex items-center gap-1 flex-shrink-0">
        <!-- Actions for Staged Folder -->
        <button
          v-if="mode === 'staged'"
          title="Unstage Seluruh Folder (-)"
          class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          @click.stop="handleFolderUnstage"
        >
          <Minus class="w-3 h-3" />
        </button>

        <!-- Actions for Unstaged Folder -->
        <template v-else>
          <button
            title="Stage Seluruh Folder (+)"
            class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-primary transition-colors cursor-pointer"
            @click.stop="handleFolderStage"
          >
            <Plus class="w-3 h-3" />
          </button>
          <button
            title="Discard Semua Perubahan di Folder Ini"
            class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
            @click.stop="handleFolderDiscard"
          >
            <RotateCcw class="w-3 h-3" />
          </button>
        </template>
      </div>
    </div>

    <!-- File Node -->
    <div
      v-else
      :title="`Klik untuk Diff: ${node.path}`"
      class="group flex items-center justify-between py-1 px-1.5 rounded hover:bg-[#181924] cursor-pointer transition-colors"
      :style="{ paddingLeft: `${depth * 12 + 16}px` }"
      @click="emit('open-diff', node.path)"
    >
      <div class="flex items-center gap-1.5 min-w-0 flex-1">
        <component
          :is="fileIcon.icon"
          :class="['w-3.5 h-3.5 flex-shrink-0', fileIcon.color]"
        />
        <span
          class="truncate text-[11px]"
          :class="node.isUntracked ? 'text-emerald-400' : 'text-foreground'"
        >
          {{ node.name }}
        </span>
      </div>

      <!-- Status Badge & Action Buttons -->
      <div class="relative flex items-center justify-end min-w-[24px] flex-shrink-0">
        <!-- Badge Status (Shown by default, hidden when row is hovered) -->
        <span
          v-if="node.isStaged"
          class="text-[9px] font-bold px-1 rounded bg-green-500/20 text-green-400 group-hover:hidden"
        >
          {{ node.status }}
        </span>
        <span
          v-else-if="node.isUntracked"
          class="text-[9px] font-bold px-1 rounded bg-emerald-400/20 text-emerald-400 group-hover:hidden"
        >
          U
        </span>
        <span
          v-else
          class="text-[9px] font-bold px-1 rounded bg-amber-400/20 text-amber-400 group-hover:hidden"
        >
          {{ node.status }}
        </span>

        <!-- Actions (Hidden by default, shown on group-hover) -->
        <div class="hidden group-hover:flex items-center gap-1">
          <!-- Actions for Staged -->
          <button
            v-if="node.isStaged"
            title="Batalkan Approve (Unstage)"
            class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            @click.stop="emit('unstage', node.path)"
          >
            <Minus class="w-3 h-3" />
          </button>

          <!-- Actions for Unstaged / Untracked -->
          <template v-else>
            <button
              title="Approve Perubahan (Stage)"
              class="p-0.5 hover:bg-accent rounded text-muted-foreground hover:text-emerald-400 transition-colors cursor-pointer"
              @click.stop="emit('stage', node.path)"
            >
              <Check class="w-3 h-3" />
            </button>
            <button
              v-if="!node.isUntracked"
              title="Reject Perubahan (Discard)"
              class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
              @click.stop="emit('discard', { path: node.path, isUntracked: false })"
            >
              <RotateCcw class="w-3 h-3" />
            </button>
            <button
              v-else
              title="Reject (Hapus File Untracked)"
              class="p-0.5 hover:bg-destructive/20 rounded text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
              @click.stop="emit('discard', { path: node.path, isUntracked: true })"
            >
              <Trash2 class="w-3 h-3" />
            </button>
          </template>
        </div>
      </div>
    </div>

    <!-- Recursive Children (capped per page) -->
    <div v-if="node.isDir && isExpanded && visibleChildren.length > 0">
      <GitFileTreeItem
        v-for="child in visibleChildren"
        :key="child.path"
        :node="child"
        :depth="depth + 1"
        :mode="mode"
        @open-diff="emit('open-diff', $event)"
        @stage="emit('stage', $event)"
        @unstage="emit('unstage', $event)"
        @discard="emit('discard', $event)"
        @stage-folder="emit('stage-folder', $event)"
        @unstage-folder="emit('unstage-folder', $event)"
        @discard-folder="emit('discard-folder', $event)"
      />
      <button
        v-if="remainingChildrenCount > 0"
        class="w-full text-left py-1 text-[10px] text-primary hover:underline cursor-pointer"
        :style="{ paddingLeft: `${(depth + 1) * 12 + 16}px` }"
        @click.stop="showMoreChildren"
      >
        Tampilkan lebih banyak... ({{ remainingChildrenCount }} lagi)
      </button>
    </div>
  </div>
</template>
