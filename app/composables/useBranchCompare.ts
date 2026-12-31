import { watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitBranchCompareData } from '~/types/terminal'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useProjectExplorer } from '~/composables/useProjectExplorer'

interface GitBlobChecked {
  content: string
  is_binary: boolean
  is_truncated: boolean
}

const normRepo = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

let compareSeq = 0
let diffSeq = 0
let isRepoWatcherRegistered = false

export const useBranchCompare = () => {
  const { activeWorkstation, activeTerminal } = useWorkspaceStore()
  const { gitBranch, gitBranchesList } = useProjectExplorer()

  const baseBranch = useState<string>('branch-compare-base', () => '')
  const compareBranch = useState<string>('branch-compare-target', () => '')
  const compareData = useState<GitBranchCompareData | null>('branch-compare-data', () => null)
  const isLoading = useState<boolean>('branch-compare-loading', () => false)
  const isMerging = useState<boolean>('branch-compare-merging', () => false)
  const errorMsg = useState<string | null>('branch-compare-error', () => null)

  // Side-by-side diff state
  const activeDiffFile = useState<string | null>('branch-compare-active-diff-file', () => null)
  const baseFileContent = useState<string>('branch-compare-base-content', () => '')
  const compareFileContent = useState<string>('branch-compare-target-content', () => '')
  const isDiffLoading = useState<boolean>('branch-compare-diff-loading', () => false)
  const isDiffBinary = useState<boolean>('branch-compare-diff-binary', () => false)
  const isDiffTruncated = useState<boolean>('branch-compare-diff-truncated', () => false)

  const getRepoRoot = () => {
    return activeWorkstation.value?.folderPath || activeTerminal.value?.cwd || ''
  }

  const clearDiffState = () => {
    diffSeq++
    activeDiffFile.value = null
    baseFileContent.value = ''
    compareFileContent.value = ''
    isDiffLoading.value = false
    isDiffBinary.value = false
    isDiffTruncated.value = false
  }

  const cancelPending = () => {
    compareSeq++
    diffSeq++
    isLoading.value = false
    isDiffLoading.value = false
  }

  const resetCompareState = () => {
    compareSeq++
    baseBranch.value = ''
    compareBranch.value = ''
    compareData.value = null
    errorMsg.value = null
    isLoading.value = false
    clearDiffState()
  }

  if (!isRepoWatcherRegistered) {
    isRepoWatcherRegistered = true
    watch(
      () => normRepo(getRepoRoot()),
      (newRoot, oldRoot) => {
        if (newRoot === oldRoot) return
        resetCompareState()
      }
    )
  }

  const syncBranchesWithList = () => {
    const branches = gitBranchesList.value
    if (branches.length === 0) return

    if (!compareBranch.value || !branches.includes(compareBranch.value)) {
      compareBranch.value = (gitBranch.value && branches.includes(gitBranch.value))
        ? gitBranch.value
        : (branches[0] || '')
    }
    if (!baseBranch.value || !branches.includes(baseBranch.value)) {
      baseBranch.value = branches.find(b => b === 'main' || b === 'master') || branches[0] || ''
    }
  }

  const runCompare = async (base?: string, target?: string) => {
    const root = getRepoRoot()
    if (!root) {
      resetCompareState()
      errorMsg.value = 'Buka folder project terlebih dahulu.'
      return
    }

    if (base) baseBranch.value = base
    if (target) compareBranch.value = target

    syncBranchesWithList()

    if (!compareBranch.value) {
      compareBranch.value = gitBranch.value || 'main'
    }
    if (!baseBranch.value) {
      baseBranch.value = 'main'
    }

    const seq = ++compareSeq
    isLoading.value = true
    errorMsg.value = null
    try {
      const res = await invoke<GitBranchCompareData>('git_compare_branches', {
        repoPath: root,
        baseBranch: baseBranch.value,
        compareBranch: compareBranch.value
      })
      if (seq !== compareSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      compareData.value = res
      clearDiffState()
    } catch (e: any) {
      if (seq !== compareSeq) return
      errorMsg.value = e?.message || String(e)
      compareData.value = null
      clearDiffState()
    } finally {
      if (seq === compareSeq) {
        isLoading.value = false
      }
    }
  }

  const loadFileDiff = async (filePath: string, oldPath?: string) => {
    const root = getRepoRoot()
    if (!root || !filePath) return

    const seq = ++diffSeq
    activeDiffFile.value = filePath
    baseFileContent.value = ''
    compareFileContent.value = ''
    isDiffBinary.value = false
    isDiffTruncated.value = false
    isDiffLoading.value = true
    errorMsg.value = null
    try {
      const [baseBlob, compareBlob] = await Promise.all([
        invoke<GitBlobChecked>('git_get_file_at_ref_checked', {
          repoPath: root,
          gitRef: baseBranch.value,
          relPath: oldPath || filePath
        }),
        invoke<GitBlobChecked>('git_get_file_at_ref_checked', {
          repoPath: root,
          gitRef: compareBranch.value,
          relPath: filePath
        })
      ])
      if (seq !== diffSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      isDiffBinary.value = Boolean(baseBlob?.is_binary || compareBlob?.is_binary)
      isDiffTruncated.value = Boolean(baseBlob?.is_truncated || compareBlob?.is_truncated)
      baseFileContent.value = baseBlob?.is_binary ? '' : (baseBlob?.content || '')
      compareFileContent.value = compareBlob?.is_binary ? '' : (compareBlob?.content || '')
    } catch (e: any) {
      if (seq !== diffSeq) return
      baseFileContent.value = ''
      compareFileContent.value = ''
      isDiffBinary.value = false
      isDiffTruncated.value = false
      errorMsg.value = e?.message || String(e)
    } finally {
      if (seq === diffSeq) {
        isDiffLoading.value = false
      }
    }
  }

  const mergeCompareBranch = async (explicitRepoPath?: string): Promise<{ success: boolean; error?: string }> => {
    const root = explicitRepoPath || getRepoRoot()
    if (!root || !compareBranch.value || !baseBranch.value) return { success: false, error: 'Branch tidak valid' }

    isMerging.value = true
    errorMsg.value = null
    try {
      // Pastikan repo berada di baseBranch sebelum merge
      if (gitBranch.value !== baseBranch.value) {
        await invoke('git_switch_branch', {
          repoPath: root,
          branchName: baseBranch.value
        })
      }

      await invoke('git_merge_branch', {
        repoPath: root,
        sourceBranch: compareBranch.value
      })
      if (normRepo(getRepoRoot()) === normRepo(root)) {
        await runCompare()
      }
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
      errorMsg.value = err
      return { success: false, error: err }
    } finally {
      isMerging.value = false
    }
  }

  return {
    baseBranch,
    compareBranch,
    compareData,
    isLoading,
    isMerging,
    errorMsg,
    activeDiffFile,
    baseFileContent,
    compareFileContent,
    isDiffLoading,
    isDiffBinary,
    isDiffTruncated,
    cancelPending,
    resetCompareState,
    syncBranchesWithList,
    runCompare,
    loadFileDiff,
    mergeCompareBranch
  }
}
