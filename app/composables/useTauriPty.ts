import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { ShellOption, PtyStats } from '~/types/terminal'

export const useTauriPty = () => {
  const isTauri = computed(() => {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
  })

  const getAvailableShells = async (): Promise<ShellOption[]> => {
    if (!isTauri.value) {
      return [
        { name: 'PowerShell (Web Mock)', path: 'powershell.exe', icon: 'powershell' },
        { name: 'Command Prompt (Web Mock)', path: 'cmd.exe', icon: 'terminal' }
      ]
    }
    try {
      return await invoke<ShellOption[]>('get_available_shells')
    } catch (e) {
      console.error('Failed to get shells:', e)
      return [{ name: 'PowerShell', path: 'powershell.exe', icon: 'powershell' }]
    }
  }

  const getAllPtyStats = async (): Promise<Record<string, PtyStats>> => {
    if (!isTauri.value) return {}
    try {
      return await invoke<Record<string, PtyStats>>('get_all_pty_stats')
    } catch (e) {
      return {}
    }
  }

  const getPtyCwd = async (id: string): Promise<string | null> => {
    if (!isTauri.value) return null
    try {
      return await invoke<string | null>('get_pty_cwd', { id })
    } catch (e) {
      return null
    }
  }

  const setPtyCwd = async (id: string, cwd: string): Promise<void> => {
    if (!isTauri.value) return
    try {
      await invoke('set_pty_cwd', { id, cwd })
    } catch (e) {
      // Silent
    }
  }

  const createPty = async (
    id: string,
    shell?: string,
    cwd?: string,
    cols: number = 80,
    rows: number = 24,
    env?: Record<string, string>,
    shellIntegration?: boolean
  ) => {
    if (!isTauri.value) {
      console.log(`[Mock PTY] Created session ${id} with shell ${shell}`)
      return
    }
    await invoke('create_pty', {
      id,
      shell: shell || null,
      cwd: cwd || null,
      cols,
      rows,
      env: env || null,
      shellIntegration: shellIntegration ?? null
    })
  }

  const writePty = async (id: string, data: string) => {
    if (!isTauri.value) {
      return
    }
    try {
      await invoke('write_pty', { id, data })
    } catch (_) {
      // Ignore: pipe closed or session ended
    }
  }

  const resizePty = async (id: string, cols: number, rows: number) => {
    if (!isTauri.value) return
    try {
      await invoke('resize_pty', { id, cols, rows })
    } catch (_) {
      // Ignore: pipe closed or session ended
    }
  }

  const killPty = async (id: string) => {
    if (!isTauri.value) return
    try {
      await invoke('kill_pty', { id })
    } catch (_) {
      // Ignore: session already closed
    }
  }

  const onPtyData = async (id: string, callback: (data: string) => void): Promise<UnlistenFn> => {
    if (!isTauri.value) {
      // Mock echo for browser testing
      return () => {}
    }
    return await listen<string>(`pty-data-${id}`, (event) => {
      callback(event.payload)
    })
  }

  const onPtyExit = async (id: string, callback: () => void): Promise<UnlistenFn> => {
    if (!isTauri.value) return () => {}
    return await listen(`pty-exit-${id}`, () => {
      callback()
    })
  }

  const MAX_TEMP_FILE_BYTES = 50 * 1024 * 1024 // 50 MB cap to prevent OOM freeze

  const saveTempImage = async (bytes: number[] | Uint8Array, ext = 'png'): Promise<string> => {
    if (!isTauri.value) return ''
    if (bytes.length > MAX_TEMP_FILE_BYTES) {
      console.error(`Temp image exceeds ${MAX_TEMP_FILE_BYTES} bytes limit (${bytes.length})`)
      return ''
    }
    try {
      const byteArray = Array.isArray(bytes) ? bytes : Array.from(bytes)
      return await invoke<string>('save_temp_image', { bytes: byteArray, ext })
    } catch (e) {
      console.error('Failed to save temp clipboard image:', e)
      return ''
    }
  }

  const saveTempFile = async (bytes: number[] | Uint8Array, filename: string): Promise<string> => {
    if (!isTauri.value) return ''
    if (bytes.length > MAX_TEMP_FILE_BYTES) {
      console.error(`Temp file exceeds ${MAX_TEMP_FILE_BYTES} bytes limit (${bytes.length})`)
      return ''
    }
    try {
      const byteArray = Array.isArray(bytes) ? bytes : Array.from(bytes)
      return await invoke<string>('save_temp_file', { bytes: byteArray, filename })
    } catch (e) {
      console.error('Failed to save temp file:', e)
      return ''
    }
  }

  const pasteFromClipboard = async (id: string): Promise<void> => {
    if (!isTauri.value) return
    try {
      await invoke('paste_from_clipboard', { id })
    } catch (e) {
      console.error('Failed to paste from native clipboard:', e)
    }
  }

  const getClipboardFiles = async (): Promise<string[]> => {
    if (!isTauri.value) return []
    try {
      return await invoke<string[]>('get_clipboard_files')
    } catch (e) {
      return []
    }
  }

  const copyToClipboard = async (text: string): Promise<void> => {
    if (!text) return
    if (isTauri.value) {
      try {
        await invoke('copy_to_clipboard', { text })
        return
      } catch (e) {
        console.warn('Native clipboard copy failed, falling back to navigator:', e)
      }
    }
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
    } catch (e) {
      console.error('Failed to copy to clipboard:', e)
    }
  }

  const openUrl = async (url: string) => {
    if (!isTauri.value) {
      window.open(url, '_blank', 'noopener,noreferrer')
      return
    }
    try {
      await invoke('open_url', { url })
    } catch (e) {
      console.error('Failed to open url:', e)
    }
  }

  const killProcess = async (pid: number, tree = true) => {
    if (!isTauri.value) return
    try {
      await invoke('kill_process_by_pid', { pid, tree })
    } catch (e) {
      console.error('Failed to kill process:', e)
      throw e
    }
  }

  return {
    isTauri,
    getAvailableShells,
    getAllPtyStats,
    getPtyCwd,
    setPtyCwd,
    createPty,
    writePty,
    resizePty,
    killPty,
    onPtyData,
    onPtyExit,
    saveTempImage,
    saveTempFile,
    pasteFromClipboard,
    getClipboardFiles,
    copyToClipboard,
    openUrl,
    killProcess
  }
}

