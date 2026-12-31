export interface ConflictBlock {
  startLine: number
  midLine: number
  endLine: number
  currentText?: string
  incomingText?: string
  incomingBranch: string
}

const CONFLICT_START_RE = /^<{7}(?: |$)/
const CONFLICT_BASE_RE = /^\|{7}(?: |$)/
const CONFLICT_MID_RE = /^={7}$/
const CONFLICT_END_RE = /^>{7}(?: |$)/

export function detectConflicts(content: string, includeText = false): ConflictBlock[] {
  if (!content || !content.includes('<<<<<<<')) return []
  const eol = includeText ? (content.includes('\r\n') ? '\r\n' : '\n') : '\n'
  const lines = content.split(/\r?\n/)
  const conflicts: ConflictBlock[] = []

  let inConflict = false
  let startIdx = -1
  let baseIdx = -1
  let midIdx = -1
  let incomingBranch = ''

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!inConflict && CONFLICT_START_RE.test(line)) {
      inConflict = true
      startIdx = i
      baseIdx = -1
      midIdx = -1
      incomingBranch = ''
    } else if (inConflict && CONFLICT_BASE_RE.test(line) && baseIdx === -1 && midIdx === -1) {
      baseIdx = i
    } else if (inConflict && CONFLICT_MID_RE.test(line) && midIdx === -1) {
      midIdx = i
    } else if (inConflict && CONFLICT_END_RE.test(line)) {
      if (midIdx !== -1) {
        incomingBranch = line.substring(7).trim() || 'Incoming'
        const block: ConflictBlock = {
          startLine: startIdx + 1,
          midLine: midIdx + 1,
          endLine: i + 1,
          incomingBranch
        }
        if (includeText) {
          const currentEnd = baseIdx !== -1 ? baseIdx : midIdx
          block.currentText = lines.slice(startIdx + 1, currentEnd).join(eol)
          block.incomingText = lines.slice(midIdx + 1, i).join(eol)
        }
        conflicts.push(block)
      }
      inConflict = false
      startIdx = -1
      baseIdx = -1
      midIdx = -1
    }
  }

  return conflicts
}

export function resolveAllConflicts(
  content: string,
  choice: 'current' | 'incoming' | 'both'
): string {
  const conflicts = detectConflicts(content, false)
  if (conflicts.length === 0) return content

  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)
  // Selesaikan dari bawah ke atas agar index baris tidak bergeser
  for (let i = conflicts.length - 1; i >= 0; i--) {
    const c = conflicts[i]!
    const start = c.startLine - 1
    const end = c.endLine - 1
    const mid = c.midLine - 1

    let currentLines = lines.slice(start + 1, mid)
    const baseLineRel = currentLines.findIndex(l => CONFLICT_BASE_RE.test(l))
    if (baseLineRel !== -1) {
      currentLines = currentLines.slice(0, baseLineRel)
    }

    let replacement: string[] = []
    if (choice === 'current') {
      replacement = currentLines
    } else if (choice === 'incoming') {
      replacement = lines.slice(mid + 1, end)
    } else if (choice === 'both') {
      replacement = [
        ...currentLines,
        ...lines.slice(mid + 1, end)
      ]
    }

    lines.splice(start, end - start + 1, ...replacement)
  }

  return lines.join(eol)
}
