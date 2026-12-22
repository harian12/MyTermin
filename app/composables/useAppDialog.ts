export type AppDialogVariant = 'primary' | 'destructive' | 'warning' | 'info'

export interface DialogState {
  isOpen: boolean
  type: 'alert' | 'confirm' | 'prompt'
  title: string
  message: string
  promptValue: string
  promptPlaceholder: string
  confirmText: string
  cancelText: string
  variant: AppDialogVariant
  resolve: (value: any) => void
}

type QueuedDialog = Omit<DialogState, 'isOpen'>

const dialogQueue: QueuedDialog[] = []

export const useAppDialog = () => {
  const dialog = useState<DialogState>('app-global-dialog-state', () => ({
    isOpen: false,
    type: 'alert',
    title: '',
    message: '',
    promptValue: '',
    promptPlaceholder: '',
    confirmText: 'OK',
    cancelText: 'Batal',
    variant: 'primary',
    resolve: () => {}
  }))

  const presentNext = () => {
    const next = dialogQueue.shift()
    if (!next) {
      dialog.value.isOpen = false
      return
    }
    dialog.value = {
      isOpen: true,
      ...next
    }
  }

  const enqueueDialog = (entry: QueuedDialog) => {
    if (dialog.value.isOpen) {
      dialogQueue.push(entry)
    } else {
      dialog.value = {
        isOpen: true,
        ...entry
      }
    }
  }

  const showAppAlert = (message: string, title = 'Pemberitahuan'): Promise<void> => {
    return new Promise((resolve) => {
      let settled = false
      enqueueDialog({
        type: 'alert',
        title,
        message,
        promptValue: '',
        promptPlaceholder: '',
        confirmText: 'Mengerti',
        cancelText: '',
        variant: 'primary',
        resolve: () => {
          if (settled) return
          settled = true
          resolve()
          presentNext()
        }
      })
    })
  }

  const showAppConfirm = (
    message: string,
    title = 'Konfirmasi',
    variant: AppDialogVariant = 'primary',
    confirmText = 'Lanjutkan',
    cancelText = 'Batal'
  ): Promise<boolean> => {
    return new Promise((resolve) => {
      let settled = false
      enqueueDialog({
        type: 'confirm',
        title,
        message,
        promptValue: '',
        promptPlaceholder: '',
        confirmText,
        cancelText,
        variant,
        resolve: (result: boolean) => {
          if (settled) return
          settled = true
          resolve(result)
          presentNext()
        }
      })
    })
  }

  const showAppPrompt = (
    message: string,
    defaultValue = '',
    placeholder = '',
    title = 'Masukkan Teks',
    confirmText = 'Simpan'
  ): Promise<string | null> => {
    return new Promise((resolve) => {
      let settled = false
      enqueueDialog({
        type: 'prompt',
        title,
        message,
        promptValue: defaultValue,
        promptPlaceholder: placeholder,
        confirmText,
        cancelText: 'Batal',
        variant: 'primary',
        resolve: (result: string | null) => {
          if (settled) return
          settled = true
          resolve(result)
          presentNext()
        }
      })
    })
  }

  return {
    dialog,
    showAppAlert,
    showAppConfirm,
    showAppPrompt
  }
}
