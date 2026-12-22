import * as monaco from 'monaco-editor'
import { resolveRelativePath, resolveImportCandidateBases } from '~/utils/monacoTypeScriptManager'

const IGNORED_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while',
  'do', 'switch', 'case', 'default', 'break', 'continue', 'import', 'export',
  'from', 'class', 'interface', 'type', 'extends', 'implements', 'public',
  'private', 'protected', 'static', 'readonly', 'async', 'await', 'try',
  'catch', 'finally', 'throw', 'new', 'this', 'super', 'typeof', 'instanceof',
  'in', 'of', 'void', 'null', 'undefined', 'true', 'false', 'string', 'number',
  'boolean', 'any', 'unknown', 'never', 'symbol', 'bigint', 'object', 'def',
  'fn', 'struct', 'enum', 'trait', 'impl', 'pub', 'mut', 'self', 'match',
  'func', 'package'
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
    // JS/TS: function foo, async function foo, export function foo
    `(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s+${escaped}\\b|` +
    // JS/TS: const foo =, let foo =, var foo =
    `(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*[:=]|` +
    // JS/TS/PHP/Java/C++: class foo, interface foo, type foo =
    `(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?(?:class|interface|enum)\\s+${escaped}\\b|` +
    `(?:export\\s+)?type\\s+${escaped}\\s*=|` +
    // Python: def foo(, class foo(
    `def\\s+${escaped}\\s*\\(|` +
    `class\\s+${escaped}\\s*[:\\(]|` +
    // Rust: fn foo(, pub fn foo(, struct foo, enum foo, trait foo
    `(?:pub(?:\\([^)]+\\))?\\s+)?(?:async\\s+)?(?:fn|struct|enum|trait|type)\\s+${escaped}\\b|` +
    // Go: func foo(, func (x *Y) foo(
    `func\\s+(?:\\([^)]+\\)\\s+)?${escaped}\\b|` +
    // Method shorthand: wajib diikuti '{' agar tidak cocok dengan call site foo(bar)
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

export function getImportInfoForSymbol(content: string, word: string): ImportSymbolInfo | null {
  const escaped = escapeRegExp(word)

  // Match ES module import statements including:
  // - import { Foo } from '...'
  // - import type { Foo, Bar as Baz } from '...'
  // - import Foo from '...'
  // - import Default, { Foo, Bar as Baz } from '...'
  // - import * as Foo from '...'
  // - import type Foo from '...'
  const importStatementRe = /import\s+(?:type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = importStatementRe.exec(content)) !== null) {
    const clause = m[1]!.trim()
    const modPath = m[2]!

    // Namespace import: * as Foo
    const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/)
    if (nsMatch && nsMatch[1] === word) {
      return { path: modPath, exportedName: word, isNamespace: true }
    }

    // Named imports: { Foo, Bar as Baz, type Qux }
    const bracesMatch = clause.match(/\{([^}]*)\}/)
    if (bracesMatch && bracesMatch[1]) {
      const specs = bracesMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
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

    // Default import (possibly combined with named/namespace): Default, { Foo }
    const defaultPart = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, '').replace(/,/g, '').trim()
    if (defaultPart === word) {
      return { path: modPath, exportedName: word, isDefault: true }
    }
  }

  // CommonJS require: const Foo = require('...') / const { Orig: Foo } = require('...')
  const requireRe = new RegExp(
    `(?:const|let|var)\\s+(\\{[^}]*\\}|[A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*['"]([^'"]+)['"]\\s*\\)`,
    'g'
  )
  while ((m = requireRe.exec(content)) !== null) {
    const binding = m[1]!.trim()
    const modPath = m[2]!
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

  // Simple fallback match for edge cases
  const simpleRe = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*?\\b${escaped}\\b[^}]*?\\}\\s+from\\s+['"]([^'"]+)['"]`)
  const simpleMatch = simpleRe.exec(content)
  if (simpleMatch && simpleMatch[1]) {
    return { path: simpleMatch[1], exportedName: word }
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
    async provideDefinition(model, position, _token) {
      const wordInfo = model.getWordAtPosition(position)
      if (!wordInfo || !wordInfo.word) return null
      const word = wordInfo.word.trim()
      if (word.length < 2 || IGNORED_KEYWORDS.has(word)) return null

      const langId = model.getLanguageId ? model.getLanguageId() : ''
      const caseInsensitive = CASE_INSENSITIVE_LANGS.has(langId)
      const declRegex = getDeclarationRegex(word, caseInsensitive)

      // 1. Cari deklarasi di file yang sama (batasi 10.000 baris agar tidak freeze)
      const lineCount = Math.min(model.getLineCount(), 10000)
      for (let i = 1; i <= lineCount; i++) {
        if (_token?.isCancellationRequested) return null
        if (i === position.lineNumber) continue
        const lineContent = model.getLineContent(i)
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

      if (_token?.isCancellationRequested) return null

      // 2. Periksa apakah simbol di-import dari file relatif / alias
      const currentFilePath = model.uri.fsPath || model.uri.path || ''
      const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
      if (isTauri) {
        const fullContent = model.getValue()
        const importInfo = getImportInfoForSymbol(fullContent, word)

        if (importInfo && currentFilePath && !NON_CODE_ASSET_EXT_RE.test(importInfo.path)) {
          try {
            const { invoke } = await import('@tauri-apps/api/core')
            const normCurrent = currentFilePath.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\//g, '\\')
            const lastSlash = Math.max(normCurrent.lastIndexOf('\\'), normCurrent.lastIndexOf('/'))
            const currentDir = lastSlash > 0 ? normCurrent.substring(0, lastSlash) : ''

            const root = getProjectRoot ? getProjectRoot() : undefined
            const candidateBases = resolveImportCandidateBases(importInfo.path, currentDir, root)
            const targetSymbol = importInfo.exportedName || word
            const targetDeclRegex = getDeclarationRegex(targetSymbol, caseInsensitive)
            const exts = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx', '.vue', '\\index.ts', '\\index.tsx', '\\index.js']

            for (const candidateBase of candidateBases) {
              for (const ext of exts) {
                if (_token?.isCancellationRequested) return null
                const targetFile = `${candidateBase}${ext}`
                try {
                  const targetContent = await invoke<string>('read_file_content', { path: targetFile })
                  if (typeof targetContent === 'string' && targetContent.length > 0) {
                    const targetUri = monaco.Uri.file(targetFile)
                    if (!importInfo.isNamespace) {
                      const lines = targetContent.split('\n')
                      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                        const lineText = lines[lineIdx]!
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
                    // File valid di-import; arahkan ke baris 1 tanpa membocorkan model permanen
                    return {
                      uri: targetUri,
                      range: new monaco.Range(1, 1, 1, 1)
                    }
                  }
                } catch {
                  // Lanjutkan ke ekstensi berikutnya
                }
              }
            }
          } catch {
            // Lanjutkan ke pencarian global workspace
          }
        }

        // 3. Fallback pencarian deklarasi di seluruh workspace proyek
        if (getProjectRoot && !_token?.isCancellationRequested) {
          const rootPath = getProjectRoot()
          if (rootPath) {
            try {
              const { invoke } = await import('@tauri-apps/api/core')
              if (_token?.isCancellationRequested) return null
              const searchResults = await invoke<SearchResultItem[]>('search_in_files', {
                rootPath,
                query: word,
                matchCase: !caseInsensitive,
                maxResults: 30
              })

              const matchingLocations: monaco.languages.Location[] = []

              for (const item of searchResults) {
                if (declRegex.test(item.line_content)) {
                  const col = findWordColumn(item.line_content, word, caseInsensitive)
                  const fallbackCol = typeof item.col_start === 'number' ? item.col_start : 0
                  const startCol = col >= 0 ? col : fallbackCol
                  matchingLocations.push({
                    uri: monaco.Uri.file(item.file_path),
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
                // Jangan membuat puluhan ITextModel permanen untuk hasil pencarian;
                // patchMonacoTextModelService akan memuat konten secara lazy saat user membuka/peek.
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
