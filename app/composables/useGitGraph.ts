import { watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitGraphNode, GitGraphVisualNode, GitCommitDetail, GitFileDiffContent, GitCommitDiffFile } from '~/types/terminal'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'

export interface GitGraphVisualRoute {
  fromLane: number
  toLane: number
  toY: number
  color: string
  d: string
}

export interface GitGraphVisualNodeWithPaths extends Omit<GitGraphVisualNode, 'routes'> {
  routes: GitGraphVisualRoute[]
}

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

let graphSeq = 0
let detailSeq = 0
let diffSeq = 0
let isRepoWatcherRegistered = false

export const useGitGraph = () => {
  const { activeWorkstation, activeTerminal } = useWorkspaceStore()

  const rawNodes = useState<GitGraphNode[]>('git-graph-raw-nodes', () => [])
  const visualNodes = useState<GitGraphVisualNodeWithPaths[]>('git-graph-visual-nodes', () => [])
  const selectedCommit = useState<GitCommitDetail | null>('git-graph-selected-commit', () => null)
  const isLoading = useState<boolean>('git-graph-loading', () => false)
  const isDetailsLoading = useState<boolean>('git-graph-details-loading', () => false)
  const errorMsg = useState<string | null>('git-graph-error', () => null)
  const detailError = useState<string | null>('git-graph-detail-error', () => null)
  const maxLanes = useState<number>('git-graph-max-lanes', () => 1)

  const activeDiffFile = useState<GitCommitDiffFile | null>('git-graph-active-diff-file', () => null)
  const fileDiff = useState<GitFileDiffContent | null>('git-graph-file-diff', () => null)
  const isFileDiffLoading = useState<boolean>('git-graph-file-diff-loading', () => false)
  const fileDiffError = useState<string | null>('git-graph-file-diff-error', () => null)

  // Ambil path repo aktif: workstation folderPath atau fallback ke CWD terminal aktif
  const getRepoRoot = () => {
    return activeWorkstation.value?.folderPath || activeTerminal.value?.cwd || ''
  }

  const clearFileDiff = () => {
    diffSeq++
    activeDiffFile.value = null
    fileDiff.value = null
    fileDiffError.value = null
    isFileDiffLoading.value = false
  }

  const clearSelection = () => {
    detailSeq++
    selectedCommit.value = null
    detailError.value = null
    isDetailsLoading.value = false
    clearFileDiff()
  }

  const cancelPending = () => {
    graphSeq++
    detailSeq++
    diffSeq++
    isLoading.value = false
    isDetailsLoading.value = false
    isFileDiffLoading.value = false
  }

  if (!isRepoWatcherRegistered) {
    isRepoWatcherRegistered = true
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
  }

  // Compute visual graph layout (Lanes, colors, routes, precomputed SVG paths)
  const computeGraphLayout = (nodes: GitGraphNode[]) => {
    const lanes: (string | null)[] = []
    const result: GitGraphVisualNodeWithPaths[] = []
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
      const routes: GitGraphVisualRoute[] = []

      // 2. Map parent connections
      if (node.parents.length === 0) {
        // Root commit, lane is freed
        lanes[lane] = null
      } else {
        // First parent inherits current lane ONLY if not already tracked in another lane (merge converges)
        const firstParent = node.parents[0] ?? null
        if (firstParent) {
          const existingFirstLane = lanes.indexOf(firstParent)
          if (existingFirstLane !== -1 && existingFirstLane !== lane) {
            lanes[lane] = null
          } else {
            lanes[lane] = firstParent
          }
        } else {
          lanes[lane] = null
        }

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

    // 3. Second pass: Calculate routing lines and precomputed SVG path strings
    const hashToRow = new Map<string, { x: number; y: number; lane: number }>()
    result.forEach((vNode) => {
      hashToRow.set(vNode.hash, { x: vNode.x, y: vNode.y, lane: vNode.lane })
    })

    result.forEach((vNode) => {
      vNode.parents.forEach((pHash) => {
        const pTarget = hashToRow.get(pHash)
        if (pTarget) {
          const targetX = startX + pTarget.lane * laneWidth
          const midY = (vNode.y + pTarget.y) / 2
          vNode.routes.push({
            fromLane: vNode.lane,
            toLane: pTarget.lane,
            toY: pTarget.y,
            color: vNode.color,
            d: `M ${vNode.x} ${vNode.y} C ${vNode.x} ${midY}, ${targetX} ${midY}, ${targetX} ${pTarget.y}`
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
    detailError.value = null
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
      detailError.value = e?.message || String(e)
      selectedCommit.value = null
    } finally {
      if (seq === detailSeq) {
        isDetailsLoading.value = false
      }
    }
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

  const checkoutCommit = async (target: string, explicitRepoPath?: string): Promise<{ success: boolean; error?: string }> => {
    const root = explicitRepoPath || getRepoRoot()
    if (!root || !target) return { success: false, error: 'Path repo atau target tidak valid' }
    try {
      await invoke('git_checkout_commit', {
        repoPath: root,
        target
      })
      if (normRepo(getRepoRoot()) === normRepo(root)) {
        await fetchGraph()
      }
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      return { success: false, error: err }
    }
  }

  const revertCommit = async (
    commitHash: string,
    mainline?: number,
    explicitRepoPath?: string
  ): Promise<{ success: boolean; error?: string }> => {
    const root = explicitRepoPath || getRepoRoot()
    if (!root || !commitHash) return { success: false, error: 'Path repo tidak valid' }
    try {
      await invoke('git_revert_commit', {
        repoPath: root,
        commitHash,
        mainline: mainline ?? null
      })
      if (normRepo(getRepoRoot()) === normRepo(root)) {
        await fetchGraph()
      }
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      return { success: false, error: err }
    }
  }

  const resetToCommit = async (
    commitHash: string,
    mode: 'soft' | 'mixed' | 'hard' = 'mixed',
    explicitRepoPath?: string
  ): Promise<{ success: boolean; error?: string }> => {
    const root = explicitRepoPath || getRepoRoot()
    if (!root || !commitHash) return { success: false, error: 'Path repo tidak valid' }
    try {
      await invoke('git_reset_to_commit', {
        repoPath: root,
        commitHash,
        mode
      })
      if (normRepo(getRepoRoot()) === normRepo(root)) {
        await fetchGraph()
      }
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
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
    detailError,
    maxLanes,
    activeDiffFile,
    fileDiff,
    isFileDiffLoading,
    fileDiffError,
    cancelPending,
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
