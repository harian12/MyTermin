import { isPathInsideProject } from './pathContainment'

function collapseSlashes(path: string): string {
  return path.replace(/\/+/g, '/')
}

const KNOWN_TITLE_COMMAND_SUFFIX_RE =
  /\s+-\s+(?:windows powershell|powershell|pwsh(?:\.exe)?|cmd(?:\.exe)?|command prompt|git bash|bash|zsh|sh|node|bun|npm|pnpm|yarn|npx|bunx|cargo|rustc|python\d*|pip\d*|go|dotnet|vim|nvim|claude|opencode|codex)(?:\s+.*)?$/i

// Strip shell/command suffixes while preserving folder names such as "My Project - 2026"
export function stripTitleCommandSuffix(title?: string | null): string {
  if (!title) return ''
  let cleaned = title.trim()
  cleaned = cleaned.replace(/\s+[—–|]\s+.*$/, '')
  cleaned = cleaned.replace(KNOWN_TITLE_COMMAND_SUFFIX_RE, '')
  return cleaned.trim()
}

export function msysToWinPath(path?: string | null): string | null {
  if (!path) return null
  const normalized = collapseSlashes(path.trim())
  const match = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(normalized)
  if (!match || match[1] === undefined) return null
  const rest = match[2] ?? ''
  return `${match[1].toUpperCase()}:\\${rest.replace(/\//g, '\\')}`
}

export function wslToWinPath(path?: string | null): string | null {
  if (!path) return null
  const normalized = collapseSlashes(path.trim())
  const match = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(normalized)
  if (!match || match[1] === undefined) return null
  const rest = match[2] ?? ''
  return `${match[1].toUpperCase()}:\\${rest.replace(/\//g, '\\')}`
}

export function isCwdInsideProject(childPath?: string | null, rootPath?: string | null): boolean {
  if (!childPath || !rootPath) return false
  const convertedChild = wslToWinPath(childPath) || msysToWinPath(childPath) || childPath
  const convertedRoot = wslToWinPath(rootPath) || msysToWinPath(rootPath) || rootPath
  return isPathInsideProject(convertedChild, convertedRoot)
}

export function parseMsysTitle(title?: string | null): string | null {
  if (!title || !title.includes('/')) return null
  // Strip trailing command suffixes (without truncating "My Project - 2026") and git branch "(main)"
  let cleaned = stripTitleCommandSuffix(title)
  cleaned = cleaned.replace(/\s+\([^)\r\n]*\)\s*$/, '')
  cleaned = cleaned.trim()
  if (!cleaned || !cleaned.includes('/')) return null

  const tokens = cleaned.split(/\s+/)
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]
    if (!token || /^[A-Za-z]:/.test(token) || token.includes('://')) continue
    const idx = token.search(/\/[a-zA-Z](?:\/|$)/)
    if (idx < 0) continue
    if (idx > 0 && /[A-Za-z0-9_.]/.test(token.charAt(idx - 1))) continue
    const candidate = collapseSlashes(tokens.slice(i).join(' ').slice(idx)).trim()
    // Reject short flag-like patterns such as "/v/1" or "/f/0"
    if (/^\/[a-zA-Z]\/\d+$/.test(candidate)) continue
    // Reject trailing slash-only junk after single char when preceded by flag context
    if (i > 0 && /^(?:cmd|powershell|pwsh|curl|grep|rg|sed|awk)$/i.test(tokens[i - 1] || '') && /^\/[a-zA-Z](?:\/[^/]{1,2})?$/.test(candidate)) {
      continue
    }
    return candidate
  }
  return null
}

export function matchMsysPrompt(buffer?: string | null): string | null {
  if (!buffer) return null
  const match =
    /(?:^|(?<=\s))(\/[a-zA-Z](?:\/[^\r\n]*?)?)(?:[ \t]+\([^)\r\n]*\))?[ \t]*\r?\n[$#][ \t]*$/.exec(
      buffer
    )
  return match?.[1] ? collapseSlashes(match[1]) : null
}

// Path Windows -> path WSL (C:\src\app -> /mnt/c/src/app).
// WSL otomatis mount drive Windows di /mnt/<drive>, kecuali drive sudah
// dikonfigurasi lewat /etc/wsl.conf — kasus itu biarkan user yang adjusts.
export function winPathToWsl(path?: string | null): string | null {
  if (!path) return null
  let cleaned = path.trim().replace(/^["']+|["']+$/g, '').trim()
  if (/^[\\/]{2}[?.][\\/]/.test(cleaned) && !/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(cleaned)) {
    cleaned = cleaned.slice(4)
  }
  const match = /^([a-zA-Z]):(?:[\\/](.*))?$/.exec(cleaned)
  if (!match || match[1] === undefined) return null
  const rest = collapseSlashes((match[2] || '').replace(/\\/g, '/')).replace(/^\/+|\/+$/g, '')
  return `/mnt/${match[1].toLowerCase()}${rest ? `/${rest}` : ''}`
}
