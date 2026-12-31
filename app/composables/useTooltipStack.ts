import { shallowRef } from 'vue'

export interface ActiveTooltipEntry {
  id: symbol
  hide: () => void
  reposition: () => void
}

export interface PendingTooltipEntry {
  id: symbol
  cancel: () => void
}

// Harus di module terpisah, bukan di dalam <script setup> UiTooltip: kode
// top-level <script setup> dieksekusi per-instance, jadi state yang disimpan
// di sana tidak pernah dibagi antar tooltip. Akibatnya tooltip anak tidak
// pernah menutup tooltip induknya dan keduanya tampil bertumpuk.
export const activeTooltipId = shallowRef<symbol | null>(null)

let activeTooltip: ActiveTooltipEntry | null = null
let pendingTooltip: PendingTooltipEntry | null = null
let rafId: number | null = null
let listenersAttached = false

const cancelRaf = () => {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
}

const scheduleReposition = () => {
  if (!activeTooltip || rafId !== null) return
  rafId = requestAnimationFrame(() => {
    rafId = null
    activeTooltip?.reposition()
  })
}

const handleGlobalScroll = () => {
  if (pendingTooltip) {
    const pending = pendingTooltip
    pendingTooltip = null
    pending.cancel()
  }
  if (activeTooltip) {
    scheduleReposition()
  } else {
    syncGlobalListeners()
  }
}

const handleGlobalResize = () => {
  if (activeTooltip) {
    scheduleReposition()
  }
}

const syncGlobalListeners = () => {
  if (typeof window === 'undefined') return
  const shouldAttach = activeTooltip !== null || pendingTooltip !== null
  if (shouldAttach && !listenersAttached) {
    window.addEventListener('scroll', handleGlobalScroll, true)
    window.addEventListener('resize', handleGlobalResize)
    listenersAttached = true
  } else if (!shouldAttach && listenersAttached) {
    window.removeEventListener('scroll', handleGlobalScroll, true)
    window.removeEventListener('resize', handleGlobalResize)
    cancelRaf()
    listenersAttached = false
  }
}

export const registerPendingTooltip = (entry: PendingTooltipEntry) => {
  if (pendingTooltip && pendingTooltip.id !== entry.id) {
    pendingTooltip.cancel()
  }
  pendingTooltip = entry
  syncGlobalListeners()
}

export const clearPendingTooltip = (id: symbol) => {
  if (pendingTooltip?.id === id) {
    pendingTooltip = null
    syncGlobalListeners()
  }
}

export const registerActiveTooltip = (entry: ActiveTooltipEntry) => {
  if (pendingTooltip?.id === entry.id) {
    pendingTooltip = null
  }
  const prev = activeTooltip
  activeTooltip = entry
  activeTooltipId.value = entry.id
  if (prev && prev.id !== entry.id) {
    prev.hide()
  }
  syncGlobalListeners()
}

export const clearActiveTooltip = (id: symbol) => {
  if (activeTooltip?.id === id) {
    activeTooltip = null
    activeTooltipId.value = null
    cancelRaf()
    syncGlobalListeners()
  }
}
