// Module-level stack for topmost modal/dialog Escape handling
const modalStack: Array<{ id: string; onClose: () => void }> = []

export const useModalStack = () => {
  const pushModal = (id: string, onClose: () => void) => {
    const idx = modalStack.findIndex(m => m.id === id)
    if (idx !== -1) {
      modalStack.splice(idx, 1)
    }
    modalStack.push({ id, onClose })
  }

  const removeModal = (id: string) => {
    const idx = modalStack.findIndex(m => m.id === id)
    if (idx !== -1) {
      modalStack.splice(idx, 1)
    }
  }

  const isTopModal = (id: string) => {
    const top = modalStack[modalStack.length - 1]
    return !!top && top.id === id
  }

  const hasAnyModal = () => modalStack.length > 0

  return {
    pushModal,
    removeModal,
    isTopModal,
    hasAnyModal
  }
}
