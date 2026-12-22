import type { NotificationRule, ShellStatus } from '~/types/terminal'

interface ShellIntegrationPayload {
  exit?: number
  ms?: number
  cwd?: string
  branch?: string
}

// Status command per terminal. Diisi dari OSC 1337 ; MyTermin=<base64 json>
// yang dikirim prompt PowerShell/bash, jadi xterm.js tidak perlu parses ANSI prompt.
// Gunakan plain object non-reaktif untuk buffer output mentah agar tidak memicu
// render ulang Vue pada tiap chunk PTY data yang masuk.
const internalOutputBuffers: Record<string, string> = {}
const compiledRegexCache = new Map<string, RegExp | null>()

const getCompiledRegex = (pattern: string): RegExp | null => {
  if (compiledRegexCache.has(pattern)) {
    return compiledRegexCache.get(pattern) ?? null
  }
  if (compiledRegexCache.size > 200) {
    compiledRegexCache.clear()
  }
  try {
    const re = new RegExp(pattern, 'i')
    compiledRegexCache.set(pattern, re)
    return re
  } catch {
    compiledRegexCache.set(pattern, null)
    return null
  }
}

export const useShellIntegration = () => {
  const statuses = useState<Record<string, ShellStatus>>('shell-integration-status', () => ({}))
  const lastNotificationAt = useState<Record<string, number>>('shell-integration-last-notify', () => ({}))

  const getStatus = (termId: string): ShellStatus | null => statuses.value[termId] || null

  const reportIdle = (termId: string, payload: ShellIntegrationPayload) => {
    const prev = statuses.value[termId]
    statuses.value = {
      ...statuses.value,
      [termId]: {
        termId,
        exitCode: payload.exit ?? 0,
        durationMs: payload.ms ?? 0,
        branch: payload.branch ?? prev?.branch ?? '',
        cwd: payload.cwd ?? prev?.cwd ?? '',
        updatedAt: Date.now()
      }
    }
  }

  // Kumpulkan output terakhir per terminal supaya rule keyword/regex punya bahan (non-reaktif).
  const trackOutput = (termId: string, chunk: string) => {
    const tail = chunk.length > 16000 ? chunk.slice(-16000) : chunk
    const clean = tail.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    const prev = internalOutputBuffers[termId] || ''
    internalOutputBuffers[termId] = (prev + clean).slice(-4000)
  }

  const getOutputBuffer = (termId: string): string => internalOutputBuffers[termId] || ''

  const evaluateRules = (
    termId: string,
    termTitle: string,
    status: ShellStatus,
    rules: NotificationRule[],
    enabledGlobally: boolean
  ): string | null => {
    if (!enabledGlobally) return null

    const now = Date.now()
    const output = getOutputBuffer(termId)

    for (const rule of rules) {
      if (!rule.enabled) continue

      // Cooldown mencegah spam saat terminal berjalan beruntun.
      const lastHit = lastNotificationAt.value[`${rule.id}:${termId}`] || 0
      if (rule.cooldownSec > 0 && now - lastHit < rule.cooldownSec * 1000) continue

      let matched = false
      let reason = ''

      if (rule.kind === 'exit-code') {
        matched = status.exitCode !== 0
        reason = `exit code ${status.exitCode}`
      } else if (rule.kind === 'terminal-name') {
        const needle = rule.pattern.toLowerCase()
        matched = needle.length > 0 && termTitle.toLowerCase().includes(needle)
        reason = `terminal "${termTitle}"`
      } else if (rule.kind === 'duration') {
        const threshold = Number(rule.pattern) || 0
        if (threshold <= 0) continue
        matched = status.durationMs >= threshold * 1000
        reason = `durasi ${(status.durationMs / 1000).toFixed(1)}s`
      } else if (rule.pattern) {
        if (rule.kind === 'regex') {
          const re = getCompiledRegex(rule.pattern)
          if (re) {
            matched = re.test(output)
            reason = `pola /${rule.pattern}/`
          } else {
            matched = false
          }
        } else {
          matched = output.toLowerCase().includes(rule.pattern.toLowerCase())
          reason = `"${rule.pattern}"`
        }
      }

      if (!matched) continue

      // Exit code & durasi hanya relevan kalau memang itu yang terjadi;
      // rule keyword boleh tetap berbunyi meski command sukses.
      if (rule.kind === 'keyword' || rule.kind === 'regex') {
        if (!rule.notifyOnSuccess && status.exitCode === 0) continue
      }

      lastNotificationAt.value = { ...lastNotificationAt.value, [`${rule.id}:${termId}`]: now }
      return `${termTitle} — ${reason}`
    }

    return null
  }

  const parsePayload = (raw: string): ShellIntegrationPayload | null => {
    // Cari delimiter OSC 1337 ; MyTermin=<base64> lalu decode JSON-nya.
    const match = raw.match(/\x1B\]1337;MyTermin=([A-Za-z0-9+/=]+)(?:\x07|\x1B\\)/)
    if (!match || !match[1]) return null
    try {
      const json = decodeURIComponent(
        Array.from(atob(match[1]), ch =>
          `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
        ).join('')
      )
      return JSON.parse(json) as ShellIntegrationPayload
    } catch {
      return null
    }
  }

  const clearStatus = (termId: string) => {
    delete internalOutputBuffers[termId]
    const suffix = `:${termId}`
    let notifyChanged = false
    const notifyCopy = { ...lastNotificationAt.value }
    for (const key of Object.keys(notifyCopy)) {
      if (key.endsWith(suffix)) {
        delete notifyCopy[key]
        notifyChanged = true
      }
    }
    if (notifyChanged) {
      lastNotificationAt.value = notifyCopy
    }
    if (statuses.value[termId]) {
      const copy = { ...statuses.value }
      delete copy[termId]
      statuses.value = copy
    }
  }

  const formatDuration = (ms: number): string => {
    if (ms < 1000) return `${ms}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    const minutes = Math.floor(ms / 60_000)
    const seconds = Math.round((ms % 60_000) / 1000)
    return `${minutes}m${seconds.toString().padStart(2, '0')}s`
  }

  return {
    statuses,
    getStatus,
    reportIdle,
    trackOutput,
    getOutputBuffer,
    evaluateRules,
    parsePayload,
    clearStatus,
    formatDuration
  }
}
