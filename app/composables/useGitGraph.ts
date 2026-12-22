import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitGraphNode, GitGraphVisualNode, GitCommitDetail, GitFileDiffContent, GitCommitDiffFile } from '~/types/terminal'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'

const BRANCH_COLORS = [
  '#38bdf8', // sky-400
  '#818cf8', // indigo-400
  '#c084fc', // purple-400
  '#f472b6', // pink-400
  '#fb7185', // rose-400
  '#fb923c', // orange-400
  '#facc15', // amber-400
  '#4ade80', // green-400
  '#2dd4bf'  // teal-400
]

const normRepo = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export const useGitGraph = () => {
  const { activeWorkstation, activeTerminal } = useWorkspaceStore()

  const rawNodes = ref<GitGraphNode[]>([])
  const visualNodes = ref<GitGraphVisualNode[]>([])
  const selectedCommit = ref<GitCommitDetail | null>(null)
  const isLoading = ref(false)
  const isDetailsLoading = ref(false)
  const errorMsg = ref<string | null>(null)
  const maxLanes = ref(1)

  let graphSeq = 0
  let detailSeq = 0
  let diffSeq = 0

  // Ambil path repo aktif: workstation folderPath atau fallback ke CWD terminal aktif
  const getRepoRoot = () => {
    return activeWorkstation.value?.folderPath || activeTerminal.value?.cwd || ''
  }

  const clearSelection = () => {
    detailSeq++
    selectedCommit.value = null
    isDetailsLoading.value = false
    clearFileDiff()
  }

  watch(
    () => normRepo(getRepoRoot()),
    (newRoot, oldRoot) => {
      if (newRoot === oldRoot) return
      graphSeq++
      rawNodes.value = []
      visualNodes.value = []
      errorMsg.value = null
      isLoading.value = false
      clearSelection()
    }
  )

  // Compute visual graph layout (Lanes, colors, routes)
  const computeGraphLayout = (nodes: GitGraphNode[]) => {
    const lanes: (string | null)[] = []
    const result: GitGraphVisualNode[] = []
    const rowHeight = 36
    const laneWidth = 18
    const startX = 16

    let highestLane = 0

    nodes.forEach((node, rowIdx) => {
      // 1. Find existing lane for this commit hash, or find first free lane
      let lane = lanes.indexOf(node.hash)
      if (lane === -1) {
        lane = lanes.indexOf(null)
        if (lane === -1) {
          lane = lanes.length
          lanes.push(node.hash)
        } else {
          lanes[lane] = node.hash
        }
      }

      highestLane = Math.max(highestLane, lane)
      const color = BRANCH_COLORS[lane % BRANCH_COLORS.length] ?? '#38bdf8'
      const routes: GitGraphVisualNode['routes'] = []

      // 2. Map parent connections
      if (node.parents.length === 0) {
        // Root commit, lane is freed
        lanes[lane] = null
      } else {
        // First parent inherits current lane
        const firstParent = node.parents[0]
        lanes[lane] = firstParent ?? null

        // Additional parents (merge)
        for (let pIdx = 1; pIdx < node.parents.length; pIdx++) {
          const pHash = node.parents[pIdx]
          if (!pHash) continue
          let pLane = lanes.indexOf(pHash)
          if (pLane === -1) {
            pLane = lanes.indexOf(null)
            if (pLane === -1) {
              pLane = lanes.length
              lanes.push(pHash)
            } else {
              lanes[pLane] = pHash
            }
          }
          highestLane = Math.max(highestLane, pLane)
        }
      }

      // Compact empty trailing lanes
      while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
        lanes.pop()
      }

      result.push({
        ...node,
        lane,
        color,
        x: startX + lane * laneWidth,
        y: rowIdx * rowHeight + rowHeight / 2,
        routes
      })
    })

    // 3. Second pass: Calculate routing lines between commit and its parent row
    const hashToRow = new Map<string, { x: number; y: number; lane: number }>()
    result.forEach((vNode) => {
      hashToRow.set(vNode.hash, { x: vNode.x, y: vNode.y, lane: vNode.lane })
    })

    result.forEach((vNode) => {
      vNode.parents.forEach((pHash) => {
        const pTarget = hashToRow.get(pHash)
        if (pTarget) {
          vNode.routes.push({
            fromLane: vNode.lane,
            toLane: pTarget.lane,
            toY: pTarget.y,
            color: vNode.color
          })
        }
      })
    })

    maxLanes.value = highestLane + 1
    visualNodes.value = result
  }

  const fetchGraph = async (limit = 120) => {
    const root = getRepoRoot()
    const seq = ++graphSeq
    if (!root) {
      rawNodes.value = []
      visualNodes.value = []
      clearSelection()
      errorMsg.value = 'Buka folder project terlebih dahulu.'
      isLoading.value = false
      return
    }

    isLoading.value = true
    errorMsg.value = null
    try {
      const data = await invoke<GitGraphNode[]>('git_get_graph', {
        repoPath: root,
        limit
      })
      if (seq !== graphSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      rawNodes.value = data || []
      computeGraphLayout(rawNodes.value)

      // Auto select first commit if none selected or previous commit not in current repo
      const hasSelected = selectedCommit.value && rawNodes.value.some(n => n.hash === selectedCommit.value?.hash)
      if (rawNodes.value.length > 0 && !hasSelected) {
        const firstNode = rawNodes.value[0]
        if (firstNode) selectCommit(firstNode.hash)
      } else if (rawNodes.value.length === 0) {
        clearSelection()
      }
    } catch (e: any) {
      if (seq !== graphSeq) return
      errorMsg.value = e?.message || String(e)
      rawNodes.value = []
      visualNodes.value = []
      clearSelection()
    } finally {
      if (seq === graphSeq) {
        isLoading.value = false
      }
    }
  }

  const selectCommit = async (hash: string) => {
    const root = getRepoRoot()
    if (!root || !hash) return

    const seq = ++detailSeq
    clearFileDiff()
    isDetailsLoading.value = true
    try {
      const detail = await invoke<GitCommitDetail>('git_get_commit_detail', {
        repoPath: root,
        commitHash: hash
      })
      if (seq !== detailSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      selectedCommit.value = detail
    } catch (e: any) {
      if (seq !== detailSeq) return
      console.error('Failed to get commit detail:', e)
    } finally {
      if (seq === detailSeq) {
        isDetailsLoading.value = false
      }
    }
  }

  const activeDiffFile = ref<GitCommitDiffFile | null>(null)
  const fileDiff = ref<GitFileDiffContent | null>(null)
  const isFileDiffLoading = ref(false)
  const fileDiffError = ref<string | null>(null)

  const clearFileDiff = () => {
    diffSeq++
    activeDiffFile.value = null
    fileDiff.value = null
    fileDiffError.value = null
    isFileDiffLoading.value = false
  }

  const loadCommitFileDiff = async (file: GitCommitDiffFile) => {
    const root = getRepoRoot()
    const commitHash = selectedCommit.value?.hash
    if (!root || !commitHash) return

    const seq = ++diffSeq
    activeDiffFile.value = file
    fileDiffError.value = null
    isFileDiffLoading.value = true
    try {
      const content = await invoke<GitFileDiffContent>('git_get_commit_file_diff', {
        repoPath: root,
        commitHash,
        filePath: file.path,
        oldPath: file.old_path ?? null
      })
      if (seq !== diffSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      fileDiff.value = content
    } catch (e: any) {
      if (seq !== diffSeq) return
      fileDiff.value = null
      fileDiffError.value = e?.message || String(e)
    } finally {
      if (seq === diffSeq) {
        isFileDiffLoading.value = false
      }
    }
  }

  const checkoutCommit = async (target: string): Promise<{ success: boolean; error?: string }> => {
    const root = getRepoRoot()
    if (!root || !target) return { success: false, error: 'Path repo atau target tidak valid' }
    try {
      await invoke('git_checkout_commit', {
        repoPath: root,
        target
      })
      await fetchGraph()
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      console.error('Failed to checkout commit:', err)
      return { success: false, error: err }
    }
  }

  const revertCommit = async (commitHash: string): Promise<{ success: boolean; error?: string }> => {
    const root = getRepoRoot()
    if (!root || !commitHash) return { success: false, error: 'Path repo tidak valid' }
    try {
      await invoke('git_revert_commit', {
        repoPath: root,
        commitHash
      })
      await fetchGraph()
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      console.error('Failed to revert commit:', err)
      return { success: false, error: err }
    }
  }

  const resetToCommit = async (commitHash: string, mode: 'soft' | 'mixed' | 'hard' = 'mixed'): Promise<{ success: boolean; error?: string }> => {
    const root = getRepoRoot()
    if (!root || !commitHash) return { success: false, error: 'Path repo tidak valid' }
    try {
      await invoke('git_reset_to_commit', {
        repoPath: root,
        commitHash,
        mode
      })
      await fetchGraph()
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      console.error('Failed to reset to commit:', err)
      return { success: false, error: err }
    }
  }

  return {
    rawNodes,
    visualNodes,
    selectedCommit,
    isLoading,
    isDetailsLoading,
    errorMsg,
    maxLanes,
    activeDiffFile,
    fileDiff,
    isFileDiffLoading,
    fileDiffError,
    clearSelection,
    clearFileDiff,
    loadCommitFileDiff,
    fetchGraph,
    selectCommit,
    checkoutCommit,
    revertCommit,
    resetToCommit
  }
}
