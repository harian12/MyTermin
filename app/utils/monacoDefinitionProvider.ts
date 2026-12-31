import * as monaco from 'monaco-editor'
import { invoke } from '@tauri-apps/api/core'
import {
  resolveImportCandidateBases,
  isImportBaseMissing,
  markImportBaseMissing
} from '~/utils/monacoTypeScriptManager'
import { toMonacoUri } from '~/utils/monacoModelManager'

const MAX_FILE_SCAN_BYTES = 500_000
const MAX_LINE_LENGTH = 2000

const IGNORED_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'do', 'switch', 'case', 'default', 'break', 'continue', 'import', 'export',
  'from', 'class', 'interface', 'type', 'extends', 'implements', 'public',
  'private', 'protected', 'static', 'readonly', 'async', 'await', 'try',
  'catch', 'finally', 'throw', 'new', 'this', 'super', 'typeof', 'instanceof',
  'in', 'of', 'void', 'null', 'undefined', 'true', 'false', 'string', 'number',
  'boolean', 'any', 'unknown', 'never', 'symbol', 'bigint', 'object', 'def',
  'fn', 'struct', 'enum', 'trait', 'impl', 'pub', 'mut', 'self', 'match',
  'func', 'package',
  // Obvious built-in globals (avoid workspace-wide IPC scans)
  'console', 'window', 'document', 'globalThis', 'process', 'module', 'exports',
  'require', 'Math', 'JSON', 'Object', 'Array', 'String', 'Number', 'Boolean',
  'Promise', 'Error', 'Date', 'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'Symbol', 'URL', 'fetch', 'setTimeout', 'setInterval', 'clearTimeout',
  'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Infinity', 'NaN', 'Buffer',
  'Uint8Array', 'ArrayBuffer', 'AbortController', 'Event', 'CustomEvent',
  'HTMLElement', 'Node', 'KeyboardEvent', 'MouseEvent', 'PointerEvent',
  'ResizeObserver', 'IntersectionObserver', 'MutationObserver',
  'localStorage', 'sessionStorage', 'navigator', 'location', 'history'
])

const CASE_INSENSITIVE_LANGS = new Set(['php', 'sql', 'ini', 'bat'])
const NON_CODE_ASSET_EXT_RE = /\.(css|scss|less|sass|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|mp4|mp3|pdf|zip)$/i

const escapeRegExp = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const findWordColumn = (lineContent: string, word: string, caseInsensitive = false): number => {
  const re = new RegExp(`\\b${escapeRegExp(word)}\\b`, caseInsensitive ? 'i' : '')
  const match = re.exec(lineContent)
  return match ? match.index : -1
}

export function getDeclarationRegex(word: string, caseInsensitive = false): RegExp {
  const escaped = escapeRegExp(word)
  return new RegExp(
    `(?:` +
    `(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s+${escaped}\\b|` +
    `(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*[:=]|` +
    `(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?(?:class|interface|enum)\\s+${escaped}\\b|` +
    `(?:export\\s+)?type\\s+${escaped}\\s*=|` +
    `def\\s+${escaped}\\s*\\(|` +
    `class\\s+${escaped}\\s*[:\\(]|` +
    `(?:pub(?:\\([^)]+\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type)\\s+${escaped}\\b|` +
    `func\\s+(?:\\([^)]+\\)\\s+)?${escaped}\\b|` +
    `^\\s*(?:(?:public|private|protected|static|override|readonly|async)\\s+)*${escaped}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?::\\s*[^{;=]+)?\\{|` +
    `^\\s*${escaped}\\s*:\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>` +
    `)`,
    caseInsensitive ? 'i' : ''
  )
}

export interface ImportSymbolInfo {
  path: string
  exportedName: string
  isNamespace?: boolean
  isDefault?: boolean
}

function parseImportClauseForSymbol(clause: string, modPath: string, word: string): ImportSymbolInfo | null {
  const trimmed = clause.trim()
  if (!trimmed) return null

  const nsMatch = trimmed.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)
  if (nsMatch && nsMatch[1] === word) {
    return { path: modPath, exportedName: word, isNamespace: true }
  }

  const braceStart = trimmed.indexOf('{')
  const braceEnd = braceStart >= 0 ? trimmed.indexOf('}', braceStart + 1) : -1
  if (braceStart >= 0 && braceEnd > braceStart) {
    const inner = trimmed.slice(braceStart + 1, braceEnd)
    const specs = inner.split(',').map((s) => s.trim()).filter(Boolean)
    for (const spec of specs) {
      const cleanSpec = spec.replace(/^type\s+/, '').trim()
      const aliasMatch = cleanSpec.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/)
      if (aliasMatch && aliasMatch[2] === word) {
        return { path: modPath, exportedName: aliasMatch[1]! }
      }
      if (cleanSpec === word) {
        return { path: modPath, exportedName: word }
      }
    }
  }

  const defaultPart = trimmed
    .replace(/\{[^}]*\}/, '')
    .replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '')
    .replace(/,/g, '')
    .trim()
  if (defaultPart === word) {
    return { path: modPath, exportedName: word, isDefault: true }
  }
  return null
}

/**
 * Linear-time import statement scanner (no unbounded [\s\S]*? backtracking).
 */
export function getImportInfoForSymbol(content: string, word: string): ImportSymbolInfo | null {
  if (!content || !word || content.length > MAX_FILE_SCAN_BYTES) return null

  // 1. Scan ES module `import ... from '...'` using bounded keyword/quote search
  let searchPos = 0
  while (searchPos < content.length) {
    const impIdx = content.indexOf('import', searchPos)
    if (impIdx === -1) break
    searchPos = impIdx + 6

    // Ensure word boundary before/after `import`
    const prev = impIdx > 0 ? content[impIdx - 1]! : '\n'
    const next = content[impIdx + 6] || ''
    if (/[\w$]/.test(prev) || !/\s/.test(next)) continue

    // Find bounded `from` within at most 1500 chars (prevents scanning whole file)
    const windowEnd = Math.min(content.length, impIdx + 1500)
    const slice = content.slice(impIdx + 6, windowEnd)
    const semiIdx = slice.indexOf(';')
    const bounded = semiIdx >= 0 ? slice.slice(0, semiIdx) : slice

    // Quick reject: skip if symbol word doesn't even appear in this import statement
    if (!bounded.includes(word)) continue

    const fromMatch = /\bfrom\s+['"]([^'"\r\n]+)['"]/.exec(bounded)
    if (!fromMatch || !fromMatch[1]) continue

    let clause = bounded.slice(0, fromMatch.index).trim()
    if (clause.startsWith('type ')) {
      clause = clause.slice(5).trim()
    }
    const found = parseImportClauseForSymbol(clause, fromMatch[1], word)
    if (found) return found
  }

  // 2. CommonJS require: const Foo = require('...') / const { Orig: Foo } = require('...')
  const requireRe = /(?:const|let|var)\s+(\{[^}\r\n]{0,500}\}|[A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"\r\n]+)['"]\s*\)/g
  let m: RegExpExecArray | null
  while ((m = requireRe.exec(content)) !== null) {
    const binding = m[1]!.trim()
    const modPath = m[2]!
    if (!binding.includes(word)) continue

    if (binding === word) {
      return { path: modPath, exportedName: word, isDefault: true }
    }
    if (binding.startsWith('{') && binding.endsWith('}')) {
      const inner = binding.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean)
      for (const spec of inner) {
        const aliasMatch = spec.match(/^([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)$/)
        if (aliasMatch && aliasMatch[2] === word) {
          return { path: modPath, exportedName: aliasMatch[1]! }
        }
        if (spec === word) {
          return { path: modPath, exportedName: word }
        }
      }
    }
  }

  return null
}

export function getImportPathForSymbol(content: string, word: string): string | null {
  return getImportInfoForSymbol(content, word)?.path ?? null
}

interface SearchResultItem {
  file_path: string
  rel_path: string
  line_number: number
  line_content: string
  col_start: number
  col_end: number
}

type FileOpenerCallback = (filePath: string, line: number, col: number) => void

let activeFileOpener: FileOpenerCallback | null = null
let isOpenerRegistered = false
let isProviderRegistered = false

export function setGlobalFileOpener(opener: FileOpenerCallback) {
  activeFileOpener = opener
  if (!isOpenerRegistered && typeof monaco !== 'undefined') {
    monaco.editor.registerEditorOpener({
      openCodeEditor(_source, resource, selectionOrPosition) {
        if (resource.scheme !== 'file') return false
        let filePath = resource.fsPath || resource.path
        if (filePath.startsWith('/') && filePath.length >= 3 && filePath[2] === ':') {
          filePath = filePath.substring(1)
        }
        filePath = filePath.replace(/\//g, '\\')

        const line =
          (selectionOrPosition as any)?.startLineNumber ||
          (selectionOrPosition as any)?.lineNumber ||
          1
        const col =
          (selectionOrPosition as any)?.startColumn ||
          (selectionOrPosition as any)?.column ||
          1

        if (activeFileOpener) {
          activeFileOpener(filePath, line, col)
          return true
        }
        return false
      }
    })
    isOpenerRegistered = true
  }
}

export function registerUniversalDefinitionProvider(
  getProjectRoot?: () => string | undefined
) {
  if (isProviderRegistered || typeof monaco === 'undefined') return

  const definitionProvider: monaco.languages.DefinitionProvider = {
    async provideDefinition(model, position, token) {
      if (model.uri.scheme !== 'file') return null
      if (model.getValueLength() > MAX_FILE_SCAN_BYTES) return null

      const wordInfo = model.getWordAtPosition(position)
      if (!wordInfo || !wordInfo.word) return null
      const word = wordInfo.word.trim()
      if (word.length < 2 || IGNORED_KEYWORDS.has(word)) return null

      const langId = model.getLanguageId ? model.getLanguageId() : ''
      const caseInsensitive = CASE_INSENSITIVE_LANGS.has(langId)
      const declRegex = getDeclarationRegex(word, caseInsensitive)

      // 1. Cari deklarasi di file yang sama (batasi 10.000 baris & lewati baris >2000 char)
      const lineCount = Math.min(model.getLineCount(), 10000)
      for (let i = 1; i <= lineCount; i++) {
        if (token?.isCancellationRequested) return null
        if (i === position.lineNumber) continue
        const lineContent = model.getLineContent(i)
        if (lineContent.length > MAX_LINE_LENGTH) continue
        if (declRegex.test(lineContent)) {
          const col = findWordColumn(lineContent, word, caseInsensitive)
          return {
            uri: model.uri,
            range: new monaco.Range(
              i,
              col >= 0 ? col + 1 : 1,
              i,
              col >= 0 ? col + 1 + word.length : lineContent.length + 1
            )
          }
        }
      }

      if (token?.isCancellationRequested) return null

      // 2. Periksa apakah simbol di-import dari file relatif / alias
      const currentFilePath = model.uri.fsPath || model.uri.path || ''
      const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
      if (isTauri) {
        const fullContent = model.getValue()
        const importInfo = getImportInfoForSymbol(fullContent, word)

        if (importInfo && currentFilePath && !NON_CODE_ASSET_EXT_RE.test(importInfo.path)) {
          try {
            if (token?.isCancellationRequested) return null

            const normCurrent = currentFilePath.replace(/^[/\\]+([A-Za-z]:)/, '$1')
            const useBackslash = normCurrent.includes('\\') || /^[A-Za-z]:/.test(normCurrent)
            const sep = useBackslash ? '\\' : '/'
            const lastSlash = Math.max(normCurrent.lastIndexOf('\\'), normCurrent.lastIndexOf('/'))
            const currentDir = lastSlash > 0 ? normCurrent.substring(0, lastSlash) : ''

            const root = getProjectRoot ? getProjectRoot() : undefined
            const candidateBases = resolveImportCandidateBases(importInfo.path, currentDir, root)
            const uncachedBases = candidateBases.filter((b) => !isImportBaseMissing(b))
            const exts = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.vue', `${sep}index.ts`, `${sep}index.tsx`, `${sep}index.js`]

            if (uncachedBases.length > 0) {
              const targetFile = await invoke<string | null>('resolve_import_path', {
                basePaths: uncachedBases,
                extensions: exts
              })
              if (token?.isCancellationRequested) return null

              if (!targetFile) {
                for (const b of uncachedBases) {
                  markImportBaseMissing(b)
                }
              } else {
                const targetUri = toMonacoUri(targetFile)
                if (!importInfo.isNamespace) {
                  try {
                    const targetContent = await invoke<string>('read_file_content', { path: targetFile })
                    if (token?.isCancellationRequested) return null
                    if (typeof targetContent === 'string' && targetContent.length > 0 && targetContent.length <= MAX_FILE_SCAN_BYTES) {
                      const targetSymbol = importInfo.exportedName || word
                      const targetDeclRegex = getDeclarationRegex(targetSymbol, caseInsensitive)
                      const lines = targetContent.split('\n')
                      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                        const lineText = lines[lineIdx]!
                        if (lineText.length > MAX_LINE_LENGTH) continue
                        if (targetDeclRegex.test(lineText)) {
                          const col = findWordColumn(lineText, targetSymbol, caseInsensitive)
                          return {
                            uri: targetUri,
                            range: new monaco.Range(
                              lineIdx + 1,
                              col >= 0 ? col + 1 : 1,
                              lineIdx + 1,
                              col >= 0 ? col + 1 + targetSymbol.length : lineText.length + 1
                            )
                          }
                        }
                      }
                    }
                  } catch {
                    // Fallback to line 1
                  }
                }
                return {
                  uri: targetUri,
                  range: new monaco.Range(1, 1, 1, 1)
                }
              }
            }
          } catch {
            // Lanjutkan ke pencarian global workspace
          }
        }

        // 3. Fallback pencarian deklarasi di seluruh workspace proyek
        if (getProjectRoot && !token?.isCancellationRequested) {
          const rootPath = getProjectRoot()
          if (rootPath) {
            try {
              if (token?.isCancellationRequested) return null
              const searchResults = await invoke<SearchResultItem[]>('search_in_files', {
                rootPath,
                query: word,
                matchCase: !caseInsensitive,
                maxResults: 30
              })
              if (token?.isCancellationRequested) return null

              const matchingLocations: monaco.languages.Location[] = []

              for (const item of searchResults) {
                if (item.line_content.length > MAX_LINE_LENGTH) continue
                if (declRegex.test(item.line_content)) {
                  const col = findWordColumn(item.line_content, word, caseInsensitive)
                  const fallbackCol = typeof item.col_start === 'number' ? item.col_start : 0
                  const startCol = col >= 0 ? col : fallbackCol
                  matchingLocations.push({
                    uri: toMonacoUri(item.file_path),
                    range: new monaco.Range(
                      item.line_number,
                      startCol + 1,
                      item.line_number,
                      startCol + 1 + word.length
                    )
                  })
                }
              }

              if (matchingLocations.length > 0) {
                return matchingLocations.length === 1 ? matchingLocations[0]! : matchingLocations
              }
            } catch {
              // Abaikan jika pencarian gagal
            }
          }
        }
      }

      return null
    }
  }

  const SUPPORTED_LANGUAGES = [
    'typescript',
    'javascript',
    'vue',
    'html',
    'python',
    'rust',
    'go',
    'php',
    'c',
    'cpp',
    'csharp',
    'java',
    'ruby',
    'shell',
    'powershell',
    'sql',
    'json',
    'yaml',
    'ini'
  ]

  for (const lang of SUPPORTED_LANGUAGES) {
    monaco.languages.registerDefinitionProvider(lang, definitionProvider)
  }

  isProviderRegistered = true
}
