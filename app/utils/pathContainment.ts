function resolveDotSegments(parts: string[], isAbsoluteDrive: boolean, isUnc: boolean): string[] {
  const stack: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    if (!seg || seg === '.') continue
    if (seg === '..') {
      // Jangan pop melewati root drive (C:) atau server+share UNC (\\server\share)
      const minLen = isUnc ? 2 : isAbsoluteDrive ? 1 : 0
      if (stack.length > minLen) {
        stack.pop()
      } else if (!isAbsoluteDrive && !isUnc) {
        stack.push('..')
      }
      continue
    }
    stack.push(seg)
  }
  return stack
}

export function normalizePath(p?: string | null): string {
  if (!p) return ''
  let cleaned = p
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim()

  if (!cleaned) return ''

  // Strip Windows verbatim / device prefixes and detect UNC BEFORE collapsing repeated slashes
  let isUnc = false
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(cleaned)) {
    cleaned = '\\\\' + cleaned.slice(8)
    isUnc = true
  } else if (/^[\\/]{2}[?.][\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(4)
  } else if (/^\\\\(?!\\)/.test(cleaned) || /^\/\/(?!\/)/.test(cleaned)) {
    isUnc = true
  }

  cleaned = cleaned.replace(/[\\/]+/g, '\\')

  // Preserve leading single slash for POSIX-style paths or double backslash for UNC
  if (isUnc) {
    cleaned = cleaned.replace(/^\\+/, '')
  }
  const hasLeadingSlash = !isUnc && cleaned.startsWith('\\')
  const rawParts = cleaned.split('\\').filter(Boolean)
  const isAbsoluteDrive = !isUnc && rawParts.length > 0 && /^[a-zA-Z]:$/.test(rawParts[0] || '')
  const resolved = resolveDotSegments(rawParts, isAbsoluteDrive, isUnc)

  let result = resolved.join('\\').replace(/\\+$/, '')
  if (isUnc) {
    result = '\\\\' + result
  } else if (hasLeadingSlash) {
    result = '\\' + result
  }
  return result.toLowerCase()
}

export function normalizeWinPath(p?: string | null): string {
  return normalizePath(p)
}

export function isSamePath(a?: string | null, b?: string | null): boolean {
  const normA = normalizePath(a)
  const normB = normalizePath(b)
  if (!normA || !normB) return false
  return normA === normB
}

export function isPathInsideProject(childPath?: string | null, rootPath?: string | null): boolean {
  const root = normalizePath(rootPath)
  if (!root) return false

  const child = normalizePath(childPath)
  if (!child) return false

  if (child === root) return true

  // Avoid turning root "\" into UNC prefix "\\"
  if (root === '\\') {
    return child.startsWith('\\') && !child.startsWith('\\\\')
  }

  const prefix = root.endsWith('\\') ? root : root + '\\'
  return child.startsWith(prefix)
}
