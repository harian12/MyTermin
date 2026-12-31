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
const oscCarryBuffers: Record<string, string> = {}
const compiledRegexCache = new Map<string, RegExp | null>()
const OSC_PREFIX = '\x1B]1337;MyTermin='
const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g
const MAX_REGEX_PATTERN_LEN = 200
const MAX_OSC_CARRY_LEN = 2048
const MAX_RAW_OUTPUT_BUFFER_LEN = 12000
const MAX_CLEAN_OUTPUT_BUFFER_LEN = 4000

// Basic heuristic check to avoid catastrophic backtracking on user-supplied regex rules
const isSafeRegexPattern = (pattern: string): boolean => {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LEN) return false
  // Reject nested quantifiers such as (a+)+, (a*)*, (a|aa)+, (.+){2,}
  if (/\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(pattern)) return false
  if (/\([^()]*\{[^}]+\}[^()]*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(pattern)) return false
  return true
}

const getCompiledRegex = (pattern: string): RegExp | null => {
  if (compiledRegexCache.has(pattern)) {
    return compiledRegexCache.get(pattern) ?? null
  }
  if (compiledRegexCache.size > 200) {
    compiledRegexCache.clear()
  }
  if (!isSafeRegexPattern(pattern)) {
    compiledRegexCache.set(pattern, null)
    return null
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

  // Kumpulkan tail output mentah per terminal (non-reaktif, tanpa regex ANSI per chunk).
  // ANSI baru di-strip secara lazy saat evaluateRules()/getOutputBuffer() dijalankan.
  const trackOutput = (termId: string, chunk: string) => {
    const tail = chunk.length > 16000 ? chunk.slice(-16000) : chunk
    const prev = internalOutputBuffers[termId] || ''
    const combined = prev + tail
    internalOutputBuffers[termId] = combined.length > MAX_RAW_OUTPUT_BUFFER_LEN
      ? combined.slice(-MAX_RAW_OUTPUT_BUFFER_LEN)
      : combined
  }

  const getOutputBuffer = (termId: string): string => {
    const raw = internalOutputBuffers[termId]
    if (!raw) return ''
    return raw.replace(ANSI_ESCAPE_RE, '').slice(-MAX_CLEAN_OUTPUT_BUFFER_LEN)
  }

  const evaluateRules = (
    termId: string,
    termTitle: string,
    status: ShellStatus,
    rules: NotificationRule[],
    enabledGlobally: boolean
  ): string | null => {
    if (!enabledGlobally) return null

    const now = Date.now()
    let output: string | null = null
    let outputLower: string | null = null
    const reasons: string[] = []
    let nextNotifyMap: Record<string, number> | null = null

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
        if (output === null) {
          output = getOutputBuffer(termId)
        }
        if (rule.kind === 'regex') {
          const re = getCompiledRegex(rule.pattern)
          if (re) {
            try {
              matched = re.test(output)
            } catch {
              matched = false
            }
            reason = `pola /${rule.pattern}/`
          } else {
            matched = false
          }
        } else {
          if (outputLower === null) {
            outputLower = output.toLowerCase()
          }
          matched = outputLower.includes(rule.pattern.toLowerCase())
          reason = `"${rule.pattern}"`
        }
      }

      if (!matched) continue

      // Exit code & durasi hanya relevan kalau memang itu yang terjadi;
      // rule keyword boleh tetap berbunyi meski command sukses.
      if (rule.kind === 'keyword' || rule.kind === 'regex') {
        if (!rule.notifyOnSuccess && status.exitCode === 0) continue
      }

      if (!nextNotifyMap) {
        nextNotifyMap = { ...lastNotificationAt.value }
      }
      nextNotifyMap[`${rule.id}:${termId}`] = now
      reasons.push(`${termTitle} — ${reason}`)
    }

    if (nextNotifyMap) {
      lastNotificationAt.value = nextNotifyMap
    }

    return reasons.length > 0 ? reasons.join('\n') : null
  }

  const findPartialOscPrefixTail = (str: string): string => {
    const minStart = Math.max(0, str.length - (OSC_PREFIX.length - 1))
    let escIdx = str.indexOf('\x1B', minStart)
    if (escIdx === -1) return ''
    let next = str.indexOf('\x1B', escIdx + 1)
    while (next !== -1) {
      escIdx = next
      next = str.indexOf('\x1B', escIdx + 1)
    }
    const tail = str.slice(escIdx)
    return OSC_PREFIX.startsWith(tail) ? tail : ''
  }

  const parsePayload = (raw: string, termId?: string): ShellIntegrationPayload | null => {
    const carry = termId ? (oscCarryBuffers[termId] || '') : ''
    const input = carry ? carry + raw : raw

    if (!input.includes('1337;MyTermin=')) {
      if (termId) {
        const partial = findPartialOscPrefixTail(input)
        if (partial) {
          oscCarryBuffers[termId] = partial
        } else {
          delete oscCarryBuffers[termId]
        }
      }
      return null
    }

    // Track incomplete trailing OSC 1337 payload split across PTY chunks
    if (termId) {
      const incompleteMatch = /\x1B\]1337;MyTermin=[A-Za-z0-9+/=]*\x1B?$/.exec(input)
      if (incompleteMatch && incompleteMatch[0].length <= MAX_OSC_CARRY_LEN) {
        oscCarryBuffers[termId] = incompleteMatch[0]
      } else {
        const partial = findPartialOscPrefixTail(input)
        if (partial) {
          oscCarryBuffers[termId] = partial
        } else {
          delete oscCarryBuffers[termId]
        }
      }
    }

    // Cari delimiter OSC 1337 ; MyTermin=<base64> lalu decode match terakhir yang valid.
    const matches = [...input.matchAll(/\x1B\]1337;MyTermin=([A-Za-z0-9+/=]+)(?:\x07|\x1B\\)/g)]
    for (let i = matches.length - 1; i >= 0; i--) {
      const encoded = matches[i]?.[1]
      if (!encoded) continue
      try {
        const json = decodeURIComponent(
          Array.from(atob(encoded), ch =>
            `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`
          ).join('')
        )
        return JSON.parse(json) as ShellIntegrationPayload
      } catch {
        // Try earlier match if trailing match was malformed
      }
    }
    return null
  }

  const clearStatus = (termId: string) => {
    delete internalOutputBuffers[termId]
    delete oscCarryBuffers[termId]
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
