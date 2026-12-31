// Singleton modal open state so heavy Git modals mount once in app.vue
export const useGitModals = () => {
  const showGitBranchModal = useState<boolean>('modal-git-branch', () => false)
  const gitBranchModalTab = useState<'branches' | 'worktrees'>('modal-git-branch-tab', () => 'branches')
  const showGitGraphModal = useState<boolean>('modal-git-graph', () => false)
  const showGitStashModal = useState<boolean>('modal-git-stash', () => false)
  const showBranchCompareModal = useState<boolean>('modal-branch-compare', () => false)
  const showGitActionsModal = useState<boolean>('modal-git-actions', () => false)

  const openBranchModal = (tab: 'branches' | 'worktrees' = 'branches') => {
    gitBranchModalTab.value = tab
    showGitBranchModal.value = true
  }

  return {
    showGitBranchModal,
    gitBranchModalTab,
    showGitGraphModal,
    showGitStashModal,
    showBranchCompareModal,
    showGitActionsModal,
    openBranchModal
  }
}
