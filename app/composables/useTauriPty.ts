import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { ShellOption, PtyStats } from '~/types/terminal'

export const MAX_TEMP_FILE_BYTES = 50 * 1024 * 1024 // 50 MB cap to prevent OOM freeze

const isAllowedExternalUrl = (rawUrl: string): boolean => {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed || /[\x00-\x1F\x7F]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:'
  } catch {
    return false
  }
}

const sanitizeHeaderFilename = (filename: string): string => {
  return encodeURIComponent(filename || 'file.bin')
}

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
    } catch (e) {
      const msg = String(e || '')
      if (msg.toLowerCase().includes('penuh') || msg.toLowerCase().includes('full')) {
        console.warn('PTY input buffer full:', msg)
      }
      // Otherwise ignore: pipe closed or session ended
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

  const saveTempImage = async (bytes: number[] | Uint8Array, ext = 'png'): Promise<string> => {
    if (!isTauri.value) return ''
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    if (raw.byteLength > MAX_TEMP_FILE_BYTES) {
      console.error(`Temp image exceeds ${MAX_TEMP_FILE_BYTES} bytes limit (${raw.byteLength})`)
      return ''
    }
    try {
      return await invoke<string>('save_temp_file_raw', raw, {
        headers: {
          'x-filename': sanitizeHeaderFilename(ext || 'png'),
          'x-is-image': '1'
        }
      })
    } catch (e) {
      console.error('Failed to save temp clipboard image:', e)
      return ''
    }
  }

  const saveTempFile = async (bytes: number[] | Uint8Array, filename: string): Promise<string> => {
    if (!isTauri.value) return ''
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
    if (raw.byteLength > MAX_TEMP_FILE_BYTES) {
      console.error(`Temp file exceeds ${MAX_TEMP_FILE_BYTES} bytes limit (${raw.byteLength})`)
      return ''
    }
    try {
      return await invoke<string>('save_temp_file_raw', raw, {
        headers: {
          'x-filename': sanitizeHeaderFilename(filename || 'file.bin'),
          'x-is-image': '0'
        }
      })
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
    if (!isAllowedExternalUrl(url)) {
      console.warn('Blocked disallowed external URL:', url)
      return
    }
    const trimmed = url.trim()
    if (!isTauri.value) {
      window.open(trimmed, '_blank', 'noopener,noreferrer')
      return
    }
    try {
      await invoke('open_url', { url: trimmed })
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

