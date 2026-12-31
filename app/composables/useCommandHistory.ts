import { shallowRef } from 'vue'
import type { CommandHistoryEntry } from '~/types/terminal'
import { isRecordable, clipCommand, recordInto } from '~/utils/commandHistory'

const STORAGE_KEY = 'mytermin_command_history_v1'
let initialized = false
let saveHistoryTimer: ReturnType<typeof setTimeout> | null = null
const entries = shallowRef<CommandHistoryEntry[]>([])

export const useCommandHistory = () => {
  const isPaletteOpen = useState<boolean>('command-history-palette-open', () => false)

  const initFromStorage = () => {
    if (typeof window === 'undefined' || initialized) return
    initialized = true
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          entries.value = parsed
        }
      }
    } catch (e) {
      console.error('Failed to load command history:', e)
    }
  }

  const doSaveToStorage = () => {
    if (typeof window === 'undefined') return
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(entries.value))
    } catch (e) {
      console.error('Failed to save command history:', e)
    }
  }

  const saveToStorage = (immediate = false) => {
    if (typeof window === 'undefined') return
    if (saveHistoryTimer) {
      clearTimeout(saveHistoryTimer)
      saveHistoryTimer = null
    }
    if (immediate) {
      doSaveToStorage()
      return
    }
    saveHistoryTimer = setTimeout(() => {
      saveHistoryTimer = null
      doSaveToStorage()
    }, 250)
  }

  const recordCommand = (cmd: string, cwd?: string, shell?: string) => {
    if (!isRecordable(cmd)) return

    const safeCmd = clipCommand(cmd)
    
    // Resolve cwd if not provided
    let safeCwd = cwd
    if (!safeCwd) {
      const { activeWorkstation } = useWorkspaceStore()
      safeCwd = activeWorkstation.value.folderPath || ''
    }

    entries.value = recordInto(entries.value, { cmd: safeCmd, cwd: safeCwd, shell })
    saveToStorage()
  }

  const clearHistory = () => {
    entries.value = []
    saveToStorage(true)
  }

  const removeEntry = (id: string) => {
    entries.value = entries.value.filter(e => e.id !== id)
    saveToStorage()
  }

  const openPalette = () => {
    isPaletteOpen.value = true
  }

  const closePalette = () => {
    isPaletteOpen.value = false
  }

  const togglePalette = () => {
    isPaletteOpen.value = !isPaletteOpen.value
  }

  const flushHistorySave = () => {
    if (saveHistoryTimer) {
      clearTimeout(saveHistoryTimer)
      saveHistoryTimer = null
      doSaveToStorage()
    }
  }

  // Load once on client (module-level guard prevents re-reading localStorage when empty)
  if (typeof window !== 'undefined' && !initialized) {
    initFromStorage()
  }

  return {
    entries,
    isPaletteOpen,
    recordCommand,
    clearHistory,
    removeEntry,
    flushHistorySave,
    openPalette,
    closePalette,
    togglePalette
  }
}
