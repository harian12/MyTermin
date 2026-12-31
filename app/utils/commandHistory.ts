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

function normCwd(cwd?: string): string {
  let s = (cwd || '').trim().replace(/^["']+|["']+$/g, '').trim()
  if (!s) return ''
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(s)) {
    s = '//' + s.slice(8)
  } else if (/^[\\/]{2}[?.][\\/]/.test(s)) {
    s = s.slice(4)
  }
  const isUnc = /^\\\\(?!\\)/.test(s) || /^\/\/(?!\/)/.test(s)
  s = s.replace(/\\/g, '/').replace(/\/+/g, '/')
  if (isUnc && !s.startsWith('//')) {
    s = '/' + s
  }
  const wslMatch = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(s)
  if (wslMatch && wslMatch[1]) {
    const rest = (wslMatch[2] || '').replace(/\/+$/, '')
    s = rest ? `${wslMatch[1]}:/${rest}` : `${wslMatch[1]}:`
  }
  if (s === '/') return '/'
  return s.replace(/\/+$/, '').toLowerCase()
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
