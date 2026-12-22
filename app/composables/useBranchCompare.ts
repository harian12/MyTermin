import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitBranchCompareData } from '~/types/terminal'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useProjectExplorer } from '~/composables/useProjectExplorer'

const normRepo = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export const useBranchCompare = () => {
  const { activeWorkstation, activeTerminal } = useWorkspaceStore()
  const { gitBranch, gitBranchesList } = useProjectExplorer()

  const baseBranch = ref('')
  const compareBranch = ref('')
  const compareData = ref<GitBranchCompareData | null>(null)
  const isLoading = ref(false)
  const isMerging = ref(false)
  const errorMsg = ref<string | null>(null)

  // Side-by-side diff state
  const activeDiffFile = ref<string | null>(null)
  const baseFileContent = ref('')
  const compareFileContent = ref('')
  const isDiffLoading = ref(false)

  let compareSeq = 0
  let diffSeq = 0

  const getRepoRoot = () => {
    return activeWorkstation.value?.folderPath || activeTerminal.value?.cwd || ''
  }

  const resetCompareState = () => {
    compareSeq++
    diffSeq++
    baseBranch.value = ''
    compareBranch.value = ''
    compareData.value = null
    errorMsg.value = null
    activeDiffFile.value = null
    baseFileContent.value = ''
    compareFileContent.value = ''
    isLoading.value = false
    isDiffLoading.value = false
  }

  watch(
    () => normRepo(getRepoRoot()),
    (newRoot, oldRoot) => {
      if (newRoot === oldRoot) return
      resetCompareState()
    }
  )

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
      activeDiffFile.value = null
      baseFileContent.value = ''
      compareFileContent.value = ''
      diffSeq++
    } catch (e: any) {
      if (seq !== compareSeq) return
      errorMsg.value = e?.message || String(e)
      compareData.value = null
      activeDiffFile.value = null
      baseFileContent.value = ''
      compareFileContent.value = ''
    } finally {
      if (seq === compareSeq) {
        isLoading.value = false
      }
    }
  }

  const loadFileDiff = async (filePath: string) => {
    const root = getRepoRoot()
    if (!root || !filePath) return

    const seq = ++diffSeq
    activeDiffFile.value = filePath
    baseFileContent.value = ''
    compareFileContent.value = ''
    isDiffLoading.value = true
    try {
      const [baseText, compareText] = await Promise.all([
        invoke<string>('git_get_file_at_ref', {
          repoPath: root,
          gitRef: baseBranch.value,
          relPath: filePath
        }),
        invoke<string>('git_get_file_at_ref', {
          repoPath: root,
          gitRef: compareBranch.value,
          relPath: filePath
        })
      ])
      if (seq !== diffSeq || normRepo(getRepoRoot()) !== normRepo(root)) return
      baseFileContent.value = baseText || ''
      compareFileContent.value = compareText || ''
    } catch (e: any) {
      if (seq !== diffSeq) return
      baseFileContent.value = ''
      compareFileContent.value = ''
      errorMsg.value = e?.message || String(e)
      console.error('Failed to load file diff:', e)
    } finally {
      if (seq === diffSeq) {
        isDiffLoading.value = false
      }
    }
  }

  const mergeCompareBranch = async (): Promise<{ success: boolean; error?: string }> => {
    const root = getRepoRoot()
    if (!root || !compareBranch.value || !baseBranch.value) return { success: false, error: 'Branch tidak valid' }

    isMerging.value = true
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
      await runCompare()
      return { success: true }
    } catch (e: any) {
      const err = e?.message || String(e)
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
    resetCompareState,
    syncBranchesWithList,
    runCompare,
    loadFileDiff,
    mergeCompareBranch
  }
}
