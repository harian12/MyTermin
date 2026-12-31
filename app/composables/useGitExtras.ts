import { computed, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitAheadBehind, GitGraphNode, GitStashEntry, GitWorktreeEntry } from '~/types/terminal'

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const normRepo = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

let stashSeq = 0
let tagSeq = 0
let wtSeq = 0
let abSeq = 0
let isRepoWatcherRegistered = false

// Operasi Git yang belum tersedia di useProjectExplorer: fetch, ahead/behind,
// stash, amend, cherry-pick, tag, dan worktree.
export const useGitExtras = () => {
  const { activeWorkstation, showSaveNotification } = useWorkspaceStore()
  const aheadBehind = useState<GitAheadBehind | null>('git-ahead-behind', () => null)
  const stashList = useState<GitStashEntry[]>('git-stash-list', () => [])
  const tagList = useState<string[]>('git-tag-list', () => [])
  const worktreeList = useState<GitWorktreeEntry[]>('git-worktree-list', () => [])
  const busyCount = useState<number>('git-extras-busy-count', () => 0)
  const lastError = useState<string | null>('git-extras-last-error', () => null)
  const isBusy = computed(() => busyCount.value > 0)
  const { refreshGitStatus } = useProjectExplorer()

  const root = () => activeWorkstation.value?.folderPath

  if (!isRepoWatcherRegistered) {
    isRepoWatcherRegistered = true
    watch(
      () => normRepo(root() || ''),
      (nextRepo, prevRepo) => {
        if (nextRepo === prevRepo) return
        stashSeq++
        tagSeq++
        wtSeq++
        abSeq++
        aheadBehind.value = null
        stashList.value = []
        tagList.value = []
        worktreeList.value = []
        lastError.value = null
      }
    )
  }

  const run = async <T>(
    capturedRepo: string,
    fn: () => Promise<T>,
    successMsg?: string,
    afterSuccess?: () => Promise<unknown>
  ): Promise<T | null> => {
    if (!isTauri()) return null
    busyCount.value++
    lastError.value = null
    try {
      const result = await fn()
      if (successMsg) {
        showSaveNotification(successMsg, 2200)
      }
      if (afterSuccess && normRepo(root() || '') === normRepo(capturedRepo)) {
        await afterSuccess()
      }
      return result
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      lastError.value = message
      showSaveNotification(`Git: ${message.split('\n')[0]}`, 4000)
      return null
    } finally {
      busyCount.value = Math.max(0, busyCount.value - 1)
    }
  }

  const fetchAll = () => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_fetch', { repoPath: repo }),
      'Fetch selesai',
      async () => {
        await refreshAheadBehind()
        await refreshGitStatus()
      }
    )
  }

  const refreshAheadBehind = async () => {
    const repo = root()
    const seq = ++abSeq
    if (!repo || !isTauri()) {
      aheadBehind.value = null
      return null
    }
    try {
      const result = await invoke<GitAheadBehind>('git_ahead_behind', { repoPath: repo })
      if (seq !== abSeq || normRepo(root() || '') !== normRepo(repo)) return null
      aheadBehind.value = result
      return result
    } catch {
      if (seq !== abSeq || normRepo(root() || '') !== normRepo(repo)) return null
      aheadBehind.value = null
      return null
    }
  }

  const refreshStashList = async () => {
    const repo = root()
    const seq = ++stashSeq
    if (!repo || !isTauri()) {
      stashList.value = []
      return []
    }
    try {
      const result = await invoke<GitStashEntry[]>('git_stash_list', { repoPath: repo })
      if (seq !== stashSeq || normRepo(root() || '') !== normRepo(repo)) return []
      stashList.value = result
      return result
    } catch {
      if (seq !== stashSeq || normRepo(root() || '') !== normRepo(repo)) return []
      stashList.value = []
      return []
    }
  }

  const stashSave = (message?: string) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_stash_save', { repoPath: repo, message: message || null }),
      'Perubahan disimpan ke stash',
      async () => {
        await refreshStashList()
        await refreshGitStatus()
      }
    )
  }

  const stashApply = (selector: string, pop = false) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_stash_apply', { repoPath: repo, selector, pop }),
      pop ? 'Stash di-pop' : 'Stash di-apply',
      async () => {
        await refreshStashList()
        await refreshGitStatus()
      }
    )
  }

  const stashDrop = (selector: string) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_stash_drop', { repoPath: repo, selector }),
      'Stash dihapus',
      async () => {
        await refreshStashList()
      }
    )
  }

  const stashShow = async (selector: string): Promise<string | null> => {
    const repo = root()
    if (!repo || !isTauri()) return null
    try {
      return await invoke<string>('git_stash_show', { repoPath: repo, selector })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      lastError.value = message
      showSaveNotification(`Git stash show gagal: ${message.split('\n')[0]}`, 4000)
      return null
    }
  }

  const amendCommit = (message?: string) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_amend', { repoPath: repo, message: message || null }),
      'Commit terakhir di-amend',
      async () => {
        await refreshAheadBehind()
        await refreshGitStatus()
      }
    )
  }

  const undoLastCommit = () => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      async () => {
        const recent = await invoke<GitGraphNode[]>('git_get_graph', { repoPath: repo, limit: 2 })
        if (!recent || recent.length === 0) {
          throw new Error('Repositori belum memiliki commit untuk dibatalkan.')
        }
        if (recent.length === 1) {
          throw new Error('Commit pertama (root commit) tidak dapat dibatalkan dengan HEAD~1.')
        }
        return await invoke<string>('git_reset_to_commit', { repoPath: repo, commitHash: 'HEAD~1', mode: 'soft' })
      },
      'Commit terakhir dibatalkan (perubahan tersimpan di staging)',
      async () => {
        await refreshAheadBehind()
        await refreshGitStatus()
      }
    )
  }

  const cherryPick = (commitHash: string) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_cherry_pick', { repoPath: repo, commitHash }),
      'Cherry-pick selesai',
      async () => {
        await refreshAheadBehind()
        await refreshGitStatus()
      }
    )
  }

  const refreshTags = async () => {
    const repo = root()
    const seq = ++tagSeq
    if (!repo || !isTauri()) {
      tagList.value = []
      return []
    }
    try {
      const result = await invoke<string[]>('git_get_tags', { repoPath: repo })
      if (seq !== tagSeq || normRepo(root() || '') !== normRepo(repo)) return []
      tagList.value = result
      return result
    } catch {
      if (seq !== tagSeq || normRepo(root() || '') !== normRepo(repo)) return []
      tagList.value = []
      return []
    }
  }

  const createTag = (name: string, message?: string) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_create_tag', { repoPath: repo, tagName: name, message: message || null }),
      `Tag ${name} dibuat`,
      async () => {
        await refreshTags()
      }
    )
  }

  const refreshWorktrees = async () => {
    const repo = root()
    const seq = ++wtSeq
    if (!repo || !isTauri()) {
      worktreeList.value = []
      return []
    }
    try {
      const result = await invoke<GitWorktreeEntry[]>('git_worktree_list', { repoPath: repo })
      if (seq !== wtSeq || normRepo(root() || '') !== normRepo(repo)) return []
      worktreeList.value = result
      return result
    } catch {
      if (seq !== wtSeq || normRepo(root() || '') !== normRepo(repo)) return []
      worktreeList.value = []
      return []
    }
  }

  const addWorktree = (path: string, branch: string, newBranch = false) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_worktree_add', { repoPath: repo, path, branch, newBranch }),
      `Worktree "${branch}" dibuat`,
      async () => {
        await refreshWorktrees()
        await refreshGitStatus()
      }
    )
  }

  const removeWorktree = (worktreePath: string, force = false) => {
    const repo = root()
    if (!repo) return Promise.resolve(null)
    return run(
      repo,
      () => invoke<string>('git_worktree_remove', { repoPath: repo, worktreePath, force }),
      'Worktree dihapus',
      async () => {
        await refreshWorktrees()
        await refreshGitStatus()
      }
    )
  }

  return {
    aheadBehind,
    stashList,
    tagList,
    worktreeList,
    isBusy,
    lastError,
    fetchAll,
    refreshAheadBehind,
    refreshStashList,
    stashSave,
    stashApply,
    stashDrop,
    stashShow,
    amendCommit,
    undoLastCommit,
    cherryPick,
    refreshTags,
    createTag,
    refreshWorktrees,
    addWorktree,
    removeWorktree
  }
}
