import { ref, shallowRef } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { ListeningPortInfo } from '~/types/terminal'
import { useTauriPty } from '~/composables/useTauriPty'

// Modul-level singleton agar daftar port dan timer dibagi bersama oleh seluruh modal/footer
const portsList = shallowRef<ListeningPortInfo[]>([])
const isLoading = ref(false)
const isKilling = ref(false)
const errorMsg = ref<string | null>(null)
const activeConsumers = new Map<string, number>()
let pollInterval: ReturnType<typeof setInterval> | null = null
let activeIntervalMs: number | null = null
let fetchSeq = 0
let lastPortsSig = ''

const computePortsSig = (list: ListeningPortInfo[]): string => {
  if (list.length === 0) return ''
  let sig = ''
  for (let i = 0; i < list.length; i++) {
    const p = list[i]!
    sig += `${p.port}:${p.pid}:${p.process_name}|`
  }
  return sig
}

const setPortsIfChanged = (next: ListeningPortInfo[]) => {
  const sig = computePortsSig(next)
  if (sig !== lastPortsSig) {
    lastPortsSig = sig
    portsList.value = next
  }
}

export const usePortManager = () => {
  const { isTauri } = useTauriPty()

  const fetchPorts = async (force = false) => {
    if (!force && isLoading.value) return
    const seq = ++fetchSeq
    isLoading.value = true

    if (!isTauri.value) {
      // Web fallback mock ports
      if (seq === fetchSeq) {
        setPortsIfChanged([
          { protocol: 'TCP', local_address: '127.0.0.1:3000', port: 3000, pid: 14200, process_name: 'node.exe' },
          { protocol: 'TCP', local_address: '127.0.0.1:5173', port: 5173, pid: 9840, process_name: 'vite.exe' },
          { protocol: 'TCP', local_address: '127.0.0.1:8080', port: 8080, pid: 1120, process_name: 'python.exe' }
        ])
        isLoading.value = false
      }
      return
    }

    if (!force && typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) {
      if (seq === fetchSeq) {
        isLoading.value = false
      }
      return
    }

    try {
      const data = await invoke<ListeningPortInfo[]>('get_listening_ports')
      if (seq === fetchSeq) {
        setPortsIfChanged(data || [])
        errorMsg.value = null
      }
    } catch (e: any) {
      if (seq === fetchSeq) {
        errorMsg.value = e?.message || String(e)
      }
    } finally {
      if (seq === fetchSeq) {
        isLoading.value = false
      }
    }
  }

  // tree = true memakai taskkill /T sehingga proses anak (node, vite, cargo)
  // ikut mati. Tanpa ini port sering masih "bekas" karena parent sudah tapi child hidup.
  const killProcess = async (pid: number, tree = true): Promise<boolean> => {
    if (!isTauri.value) {
      setPortsIfChanged(portsList.value.filter(p => p.pid !== pid))
      return true
    }

    isKilling.value = true
    errorMsg.value = null
    try {
      await invoke('kill_process_by_pid', { pid, tree })
      await fetchPorts(true)
      return true
    } catch (e: any) {
      console.error('Failed to kill process by PID:', e)
      errorMsg.value = e?.message || String(e)
      return false
    } finally {
      isKilling.value = false
    }
  }

  const openPortUrl = async (port: number) => {
    const url = `http://localhost:${port}`
    if (isTauri.value) {
      try {
        // Backend memakai cmd /C start supaya handler http:// tetap opened browser default.
        await invoke('open_url', { url })
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  const syncPollTimer = () => {
    if (activeConsumers.size === 0) {
      if (pollInterval) {
        clearInterval(pollInterval)
        pollInterval = null
      }
      activeIntervalMs = null
      return
    }

    const minInterval = Math.min(...activeConsumers.values())
    if (pollInterval && activeIntervalMs === minInterval) {
      return
    }

    if (pollInterval) {
      clearInterval(pollInterval)
    }
    activeIntervalMs = minInterval
    pollInterval = setInterval(() => {
      fetchPorts(false)
    }, minInterval)
  }

  const startPolling = (intervalMs = 10000, consumerId = 'default') => {
    const isNewConsumer = !activeConsumers.has(consumerId)
    const wasIdle = activeConsumers.size === 0
    activeConsumers.set(consumerId, Math.max(500, intervalMs))
    syncPollTimer()
    if (wasIdle || isNewConsumer) {
      fetchPorts(false)
    }
  }

  const stopPolling = (consumerId = 'default') => {
    activeConsumers.delete(consumerId)
    syncPollTimer()
  }

  return {
    portsList,
    isLoading,
    isKilling,
    errorMsg,
    fetchPorts,
    killProcess,
    openPortUrl,
    startPolling,
    stopPolling
  }
}
