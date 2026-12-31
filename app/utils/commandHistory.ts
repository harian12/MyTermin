import type { CommandHistoryEntry } from '~/types/terminal'

export function isRecordable(cmd: string): boolean {
  const c = cmd.trim()
  if (!c) return false
  const lower = c.toLowerCase()
  if (['clear', 'cls', 'exit'].includes(lower)) return false
  return true
}

export function clipCommand(cmd: string, max = 500): string {
  const c = cmd.trim()
  if (c.length > max) return c.substring(0, max)
  return c
}

const STRIP_QUOTES_RE = /^["']+|["']+$/g
const WIN_UNC_DEVICE_RE = /^[\\/]{2}[?.][\\/]UNC[\\/]/i
const WIN_DEVICE_RE = /^[\\/]{2}[?.][\\/]/
const UNC_PREFIX_RE = /^\\\\(?!\\)|^\/\/(?!\/)/
const BACKSLASH_RE = /\\/g
const MULTI_SLASH_RE = /\/+/g
const WSL_MNT_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/
const TRAILING_SLASH_RE = /\/+$/
const normCwdCache = new Map<string, string>()

function normCwd(cwd?: string): string {
  if (!cwd) return ''
  const cached = normCwdCache.get(cwd)
  if (cached !== undefined) return cached

  let s = cwd.trim().replace(STRIP_QUOTES_RE, '').trim()
  let result = ''
  if (s) {
    if (WIN_UNC_DEVICE_RE.test(s)) {
      s = '//' + s.slice(8)
    } else if (WIN_DEVICE_RE.test(s)) {
      s = s.slice(4)
    }
    const isUnc = UNC_PREFIX_RE.test(s)
    s = s.replace(BACKSLASH_RE, '/').replace(MULTI_SLASH_RE, '/')
    if (isUnc && !s.startsWith('//')) {
      s = '/' + s
    }
    const wslMatch = WSL_MNT_RE.exec(s)
    if (wslMatch && wslMatch[1]) {
      const rest = (wslMatch[2] || '').replace(TRAILING_SLASH_RE, '')
      s = rest ? `${wslMatch[1]}:/${rest}` : `${wslMatch[1]}:`
    }
    result = s === '/' ? '/' : s.replace(TRAILING_SLASH_RE, '').toLowerCase()
  }

  if (normCwdCache.size > 500) {
    normCwdCache.clear()
  }
  normCwdCache.set(cwd, result)
  return result
}

export function recordInto(
  entries: CommandHistoryEntry[],
  entry: Omit<CommandHistoryEntry, 'id' | 'runCount' | 'at'>,
  cap = 500
): CommandHistoryEntry[] {
  const newEntries = [...entries]
  const targetCwd = normCwd(entry.cwd)
  const existingIdx = newEntries.findIndex(
    (e) => e.cmd === entry.cmd && normCwd(e.cwd) === targetCwd
  )

  const existing = existingIdx !== -1 ? newEntries.splice(existingIdx, 1)[0] : undefined
  if (existing) {
    newEntries.unshift({
      id: existing.id,
      cmd: existing.cmd,
      cwd: entry.cwd || existing.cwd,
      at: Date.now(),
      runCount: existing.runCount + 1,
      shell: entry.shell || existing.shell
    })
  } else {
    newEntries.unshift({
      id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `history-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      cmd: entry.cmd,
      cwd: entry.cwd,
      shell: entry.shell,
      at: Date.now(),
      runCount: 1
    })
  }

  if (newEntries.length > cap) {
    newEntries.length = cap
  }

  return newEntries
}

export function filterByScope(
  entries: CommandHistoryEntry[],
  scope: 'project' | 'all',
  projectFolder: string
): CommandHistoryEntry[] {
  if (scope === 'all') return entries
  const pFolder = normCwd(projectFolder)
  if (!pFolder) return entries
  return entries.filter((e) => {
    if (!e.cwd) return false
    const eCwd = normCwd(e.cwd)
    if (pFolder === '/') return eCwd.startsWith('/') && !eCwd.startsWith('//')
    return eCwd === pFolder || eCwd.startsWith(`${pFolder}/`)
  })
}
