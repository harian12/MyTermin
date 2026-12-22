import * as monaco from 'monaco-editor'

const MAX_EXTRA_LIBS = 150
const registeredExtraLibs = new Map<string, monaco.IDisposable>()
const registeredJsExtraLibs = new Map<string, monaco.IDisposable>()
const missingImportCache = new Set<string>()
let isDefaultsInitialized = false
let lastLoadedProjectRoot = ''
let lastLoadedTsConfigSummary = 'default (bundler / ESNext)'
let cachedTsBaseUrl: string | null = null
let cachedTsPaths: Record<string, string[]> | null = null

const normalizeKeyPath = (p: string): string =>
  p.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\\/g, '/').toLowerCase()

const disposeExtraLibEntry = (key: string) => {
  const tsDisp = registeredExtraLibs.get(key)
  if (tsDisp) {
    try { tsDisp.dispose() } catch {}
    registeredExtraLibs.delete(key)
  }
  const jsDisp = registeredJsExtraLibs.get(key)
  if (jsDisp) {
    try { jsDisp.dispose() } catch {}
    registeredJsExtraLibs.delete(key)
  }
}

export function clearExtraLibs() {
  for (const d of registeredExtraLibs.values()) {
    try { d.dispose() } catch {}
  }
  registeredExtraLibs.clear()
  for (const d of registeredJsExtraLibs.values()) {
    try { d.dispose() } catch {}
  }
  registeredJsExtraLibs.clear()
  missingImportCache.clear()
}

export function invalidateMissingImport(filePath?: string) {
  if (!filePath) {
    missingImportCache.clear()
    return
  }
  const targetNorm = normalizeKeyPath(filePath).replace(/\/+$/, '')
  const stemNorm = targetNorm.replace(/\.(d\.ts|ts|tsx|js|jsx|mts|cts|mjs|cjs)$/i, '')
  for (const cached of Array.from(missingImportCache)) {
    const cachedNorm = normalizeKeyPath(cached)
    if (
      cachedNorm === targetNorm ||
      cachedNorm.startsWith(`${targetNorm}/`) ||
      cachedNorm.startsWith(`${stemNorm}.`) ||
      cachedNorm === stemNorm
    ) {
      missingImportCache.delete(cached)
    }
  }
}

/**
 * Resolusi path relatif (., ..) secara aman untuk path Windows maupun POSIX
 */
export function resolveRelativePath(baseDir: string, relativeSpecifier: string): string {
  const normBase = baseDir.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\\/g, '/')
  const useBackslash = baseDir.includes('\\') || /^[A-Za-z]:/.test(normBase)

  let prefix = ''
  let restBase = normBase
  const driveMatch = normBase.match(/^([A-Za-z]:)(?:\/(.*))?$/)
  if (driveMatch) {
    prefix = driveMatch[1]!
    restBase = driveMatch[2] || ''
  } else if (normBase.startsWith('/')) {
    prefix = ''
    restBase = normBase.slice(1)
  }

  const stack = restBase.split('/').filter(Boolean)
  const relParts = relativeSpecifier.replace(/\\/g, '/').split('/')

  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0) stack.pop()
    } else {
      stack.push(part)
    }
  }

  const joined = driveMatch
    ? `${prefix}/${stack.join('/')}`
    : normBase.startsWith('/')
      ? `/${stack.join('/')}`
      : stack.join('/')

  return useBackslash ? joined.replace(/\//g, '\\') : joined
}

/**
 * Menghitung kandidat base path dari compilerOptions.paths / baseUrl serta fallback Nuxt 4 app/
 */
export function resolveImportCandidateBases(
  specifier: string,
  currentDir: string,
  projectRoot?: string
): string[] {
  const bases: string[] = []
  const addUnique = (p: string) => {
    if (!p) return
    const norm = normalizeKeyPath(p)
    if (!bases.some((b) => normalizeKeyPath(b) === norm)) {
      bases.push(p)
    }
  }

  if (specifier.startsWith('.')) {
    if (currentDir) {
      addUnique(resolveRelativePath(currentDir, specifier))
    }
    return bases
  }

  if (!projectRoot) return bases

  const root = projectRoot.replace(/[/\\]+$/, '')

  // 1. compilerOptions.paths
  if (cachedTsPaths) {
    const baseDir = cachedTsBaseUrl ? resolveRelativePath(root, cachedTsBaseUrl) : root
    for (const [pattern, targets] of Object.entries(cachedTsPaths)) {
      const starIdx = pattern.indexOf('*')
      if (starIdx === -1) {
        if (specifier === pattern && Array.isArray(targets)) {
          for (const t of targets) {
            addUnique(resolveRelativePath(baseDir, t))
          }
        }
      } else {
        const before = pattern.slice(0, starIdx)
        const after = pattern.slice(starIdx + 1)
        if (specifier.startsWith(before) && specifier.endsWith(after)) {
          const matched = specifier.slice(before.length, specifier.length - after.length)
          if (Array.isArray(targets)) {
            for (const t of targets) {
              addUnique(resolveRelativePath(baseDir, t.replace('*', matched)))
            }
          }
        }
      }
    }
  }

  // 2. Alias umum @/ dan ~/ (+ fallback Nuxt 4 app/)
  if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const sub = specifier.substring(2)
    addUnique(resolveRelativePath(root, sub))
    addUnique(resolveRelativePath(root, `app/${sub}`))
    addUnique(resolveRelativePath(root, `src/${sub}`))
  } else if (specifier.startsWith('@@/') || specifier.startsWith('~~/')) {
    const sub = specifier.substring(3)
    addUnique(resolveRelativePath(root, sub))
  } else if (cachedTsBaseUrl && !specifier.startsWith('/')) {
    const baseDir = resolveRelativePath(root, cachedTsBaseUrl)
    addUnique(resolveRelativePath(baseDir, specifier))
  }

  return bases
}

/**
 * Akses modul TypeScript Monaco yang kompatibel dengan runtime ESM maupun AMD
 */
export function getTsModule(): any {
  if (typeof monaco === 'undefined') return null
  return (monaco as any).typescript || (monaco as any).languages?.typescript || null
}

/**
 * Hapus komentar single-line //, multi-line /* *\/ dan trailing commas dari file JSONC
 * secara string-aware (tidak merusak // atau /* di dalam string literal).
 */
export function stripJsonComments(json: string): string {
  let out = ''
  let i = 0
  let inString = false
  let escaped = false

  while (i < json.length) {
    const ch = json[i]!
    const next = json[i + 1]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < json.length && json[i] !== '\n') i++
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < json.length && !(json[i] === '*' && json[i + 1] === '/')) i++
      i += 2
      continue
    }

    out += ch
    i++
  }

  // Hapus trailing comma di luar string
  let cleaned = ''
  i = 0
  inString = false
  escaped = false
  while (i < out.length) {
    const ch = out[i]!
    if (inString) {
      cleaned += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      cleaned += ch
      i++
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j]!)) j++
      if (out[j] === '}' || out[j] === ']') {
        i++
        continue
      }
    }
    cleaned += ch
    i++
  }
  return cleaned
}

export function mapScriptTarget(target?: string): number {
  const ts = getTsModule()
  const fallback = ts?.ScriptTarget?.ESNext ?? 99
  if (!target) return fallback
  const t = target.toLowerCase()
  if (t === 'es3') return ts?.ScriptTarget?.ES3 ?? 0
  if (t === 'es5') return ts?.ScriptTarget?.ES5 ?? 1
  if (t === 'es2015' || t === 'es6') return ts?.ScriptTarget?.ES2015 ?? 2
  if (t === 'es2016') return ts?.ScriptTarget?.ES2016 ?? 3
  if (t === 'es2017') return ts?.ScriptTarget?.ES2017 ?? 4
  if (t === 'es2018') return ts?.ScriptTarget?.ES2018 ?? 5
  if (t === 'es2019') return ts?.ScriptTarget?.ES2019 ?? 6
  if (t === 'es2020') return ts?.ScriptTarget?.ES2020 ?? 7
  if (t === 'es2021') return ts?.ScriptTarget?.ES2021 ?? 8
  if (t === 'es2022') return ts?.ScriptTarget?.ES2022 ?? 9
  return fallback
}

export function mapModuleKind(mod?: string): number {
  const ts = getTsModule()
  const fallback = ts?.ModuleKind?.ESNext ?? 99
  if (!mod) return fallback
  const m = mod.toLowerCase()
  if (m === 'none') return ts?.ModuleKind?.None ?? 0
  if (m === 'commonjs') return ts?.ModuleKind?.CommonJS ?? 1
  if (m === 'amd') return ts?.ModuleKind?.AMD ?? 2
  if (m === 'umd') return ts?.ModuleKind?.UMD ?? 3
  if (m === 'system') return ts?.ModuleKind?.System ?? 4
  if (m === 'es2015' || m === 'es6') return ts?.ModuleKind?.ES2015 ?? 5
  if (m === 'es2020') return ts?.ModuleKind?.ES2020 ?? 7
  if (m === 'node16') return 100
  if (m === 'nodenext') return 199
  return fallback
}

export function mapModuleResolution(res?: string): number {
  const ts = getTsModule()
  if (!res) return 100 // Modern Bundler
  const r = res.toLowerCase()
  if (r === 'classic') return ts?.ModuleResolutionKind?.Classic ?? 1
  if (r === 'node' || r === 'nodejs' || r === 'node10') return ts?.ModuleResolutionKind?.NodeJs ?? 2
  if (r === 'node16') return 3
  if (r === 'nodenext') return 99
  if (r === 'bundler') return 100
  return 100
}

export function mapJsxEmit(jsx?: string): number {
  const ts = getTsModule()
  const fallback = ts?.JsxEmit?.ReactJSX ?? 4
  if (!jsx) return fallback
  const j = jsx.toLowerCase()
  if (j === 'preserve') return ts?.JsxEmit?.Preserve ?? 1
  if (j === 'react') return ts?.JsxEmit?.React ?? 2
  if (j === 'react-native') return ts?.JsxEmit?.ReactNative ?? 3
  if (j === 'react-jsx') return ts?.JsxEmit?.ReactJSX ?? 4
  if (j === 'react-jsxdev') return ts?.JsxEmit?.ReactJSXDev ?? 5
  return fallback
}

/**
 * Inisialisasi opsi default TypeScript dan JavaScript di Monaco
 */
export function initTypeScriptDefaults() {
  if (typeof window === 'undefined' || typeof monaco === 'undefined') return
  if (isDefaultsInitialized) return

  try {
    const ts = getTsModule()
    if (!ts || !ts.typescriptDefaults) return
    isDefaultsInitialized = true

    // Aktifkan eager model sync agar model antar file sinkron ke worker
    if (typeof ts.typescriptDefaults.setEagerModelSync === 'function') {
      ts.typescriptDefaults.setEagerModelSync(true)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setEagerModelSync === 'function') {
      ts.javascriptDefaults.setEagerModelSync(true)
    }

    const defaultCompilerOptions: any = {
      target: mapScriptTarget('esnext'),
      module: mapModuleKind('esnext'),
      moduleResolution: 100, // Bundler
      allowSyntheticDefaultImports: true,
      esModuleInterop: true,
      allowJs: true,
      checkJs: false,
      jsx: mapJsxEmit('react-jsx'),
      allowNonTsExtensions: true,
      resolveJsonModule: true,
      isolatedModules: true,
      skipLibCheck: true
    }

    if (typeof ts.typescriptDefaults.setCompilerOptions === 'function') {
      ts.typescriptDefaults.setCompilerOptions(defaultCompilerOptions)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setCompilerOptions === 'function') {
      ts.javascriptDefaults.setCompilerOptions(defaultCompilerOptions)
    }

    // Abaikan error missing module deklarasi untuk paket eksternal agar tidak merah semua
    const defaultDiagnostics = {
      noSemanticValidation: false,
      noSyntaxValidation: false,
      diagnosticCodesToIgnore: [
        2792, // Cannot find module ... Did you mean to set 'moduleResolution' to 'nodenext'...
        2307, // Cannot find module ... or its corresponding type declarations
        7016  // Could not find declaration file for module
      ]
    }

    if (typeof ts.typescriptDefaults.setDiagnosticsOptions === 'function') {
      ts.typescriptDefaults.setDiagnosticsOptions(defaultDiagnostics)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setDiagnosticsOptions === 'function') {
      ts.javascriptDefaults.setDiagnosticsOptions(defaultDiagnostics)
    }
  } catch (err) {
    console.warn('[Monaco] initTypeScriptDefaults warning:', err)
  }
}

/**
 * Baca dan terapkan compilerOptions dari tsconfig.json / jsconfig.json pada folder proyek
 */
export async function syncTsConfig(projectRoot?: string, force = false): Promise<{ found: boolean; info: string }> {
  if (typeof window === 'undefined' || typeof monaco === 'undefined' || !projectRoot) {
    return { found: false, info: 'Folder project tidak tersedia' }
  }

  const normProjectRoot = normalizeKeyPath(projectRoot).replace(/\/+$/, '')
  const lastNormRoot = normalizeKeyPath(lastLoadedProjectRoot).replace(/\/+$/, '')

  if (!force && lastNormRoot === normProjectRoot) {
    return { found: true, info: lastLoadedTsConfigSummary }
  }

  // Bersihkan extraLibs & cache jika project root berubah
  if (lastNormRoot && lastNormRoot !== normProjectRoot) {
    clearExtraLibs()
    cachedTsBaseUrl = null
    cachedTsPaths = null
  }

  initTypeScriptDefaults()

  const ts = getTsModule()
  if (!ts || !ts.typescriptDefaults) {
    return { found: false, info: 'TypeScript language service tidak tersedia' }
  }

  const normRoot = projectRoot.replace(/[/\\]+$/, '')
  const tsConfigPaths = [
    `${normRoot}\\tsconfig.json`,
    `${normRoot}/tsconfig.json`,
    `${normRoot}\\jsconfig.json`,
    `${normRoot}/jsconfig.json`
  ]

  let content = ''
  let foundPath = ''

  try {
    const { invoke } = await import('@tauri-apps/api/core')
    for (const p of tsConfigPaths) {
      try {
        const text = await invoke<string>('read_file_content', { path: p })
        if (text && text.trim()) {
          content = text
          foundPath = p
          break
        }
      } catch {
        // Lanjutkan
      }
    }

    if (!content) {
      cachedTsBaseUrl = null
      cachedTsPaths = null
      lastLoadedProjectRoot = projectRoot
      lastLoadedTsConfigSummary = 'default (bundler / ESNext)'
      return { found: false, info: 'tsconfig.json tidak ditemukan, menggunakan standar bundler ESNext' }
    }

    const clean = stripJsonComments(content)
    const parsed = JSON.parse(clean)
    const rawOpts = parsed.compilerOptions || {}

    cachedTsBaseUrl = typeof rawOpts.baseUrl === 'string' ? rawOpts.baseUrl : null
    cachedTsPaths = rawOpts.paths && typeof rawOpts.paths === 'object' ? rawOpts.paths : null

    const existingOpts = ts.typescriptDefaults.getCompilerOptions ? ts.typescriptDefaults.getCompilerOptions() : {}
    const mergedOpts: any = {
      ...existingOpts,
      target: mapScriptTarget(rawOpts.target),
      module: mapModuleKind(rawOpts.module),
      moduleResolution: mapModuleResolution(rawOpts.moduleResolution),
      jsx: mapJsxEmit(rawOpts.jsx),
      allowSyntheticDefaultImports: rawOpts.allowSyntheticDefaultImports ?? true,
      esModuleInterop: rawOpts.esModuleInterop ?? true,
      allowJs: rawOpts.allowJs ?? true,
      checkJs: rawOpts.checkJs ?? false,
      resolveJsonModule: rawOpts.resolveJsonModule ?? true,
      isolatedModules: rawOpts.isolatedModules ?? true,
      skipLibCheck: rawOpts.skipLibCheck ?? true,
      strict: rawOpts.strict ?? false
    }

    if (rawOpts.baseUrl) mergedOpts.baseUrl = rawOpts.baseUrl
    if (rawOpts.paths) mergedOpts.paths = rawOpts.paths

    if (typeof ts.typescriptDefaults.setCompilerOptions === 'function') {
      ts.typescriptDefaults.setCompilerOptions(mergedOpts)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setCompilerOptions === 'function') {
      ts.javascriptDefaults.setCompilerOptions(mergedOpts)
    }

    lastLoadedProjectRoot = projectRoot
    const resName = rawOpts.moduleResolution || 'bundler'
    const targetName = rawOpts.target || 'ESNext'
    lastLoadedTsConfigSummary = `${resName} / ${targetName}`

    const filename = foundPath.replace(/\\/g, '/').split('/').pop() || 'tsconfig.json'
    return {
      found: true,
      info: `${filename} aktif (${lastLoadedTsConfigSummary})`
    }
  } catch (err: any) {
    return {
      found: false,
      info: `Gagal mem-parsing tsconfig.json: ${err?.message || err}`
    }
  }
}

/**
 * Pindai berkas lokal yang di-import relatif dalam file dan daftarkan ke Monaco extraLibs
 */
export async function resolveFileImports(
  filePath: string,
  content: string,
  projectRoot?: string
): Promise<number> {
  if (typeof window === 'undefined' || typeof monaco === 'undefined' || !filePath || !content) {
    return 0
  }

  initTypeScriptDefaults()

  const ts = getTsModule()
  if (!ts || !ts.typescriptDefaults) return 0

  const normCurrent = filePath.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\//g, '\\')
  const lastSlash = Math.max(normCurrent.lastIndexOf('\\'), normCurrent.lastIndexOf('/'))
  const currentDir = lastSlash > 0 ? normCurrent.substring(0, lastSlash) : ''

  const importRegex = /(?:import\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?|export\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?|require\s*\(\s*)['"]([^'"]+)['"]/g
  const matchedImports: string[] = []
  let match: RegExpExecArray | null
  while ((match = importRegex.exec(content)) !== null) {
    if (match[1]) matchedImports.push(match[1])
  }

  if (matchedImports.length === 0) return 0

  const exts = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx', '\\index.ts', '\\index.tsx', '\\index.js']
  let resolvedCount = 0

  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const tasks: Promise<number>[] = matchedImports.map(async (specifier): Promise<number> => {
      // Lewati aset/SFC non-TS agar tidak memicu probe gagal per import
      if (/\.(vue|svelte|css|scss|less|sass|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|json|mp4|mp3|pdf|zip)$/i.test(specifier)) {
        return 0
      }

      const candidateBases = resolveImportCandidateBases(specifier, currentDir, projectRoot)
      if (candidateBases.length === 0) return 0

      for (const candidateBase of candidateBases) {
        for (const ext of exts) {
          const fullCandidate = `${candidateBase}${ext}`
          if (missingImportCache.has(fullCandidate)) continue
          const fileUri = monaco.Uri.file(fullCandidate)
          const fileUriStr = fileUri.toString()

          if (monaco.editor.getModel(fileUri) || registeredExtraLibs.has(fileUriStr)) {
            return 1
          }

          try {
            const fileContent = await invoke<string>('read_file_content', { path: fullCandidate })
            if (fileContent !== undefined && fileContent !== null) {
              // Terapkan batas jumlah extraLibs agar memori tidak membengkak
              if (registeredExtraLibs.size >= MAX_EXTRA_LIBS) {
                const oldestKey = registeredExtraLibs.keys().next().value
                if (oldestKey) disposeExtraLibEntry(oldestKey)
              }

              if (typeof ts.typescriptDefaults.addExtraLib === 'function') {
                const disposable = ts.typescriptDefaults.addExtraLib(fileContent, fileUriStr)
                registeredExtraLibs.set(fileUriStr, disposable)
              }

              if (ts.javascriptDefaults && typeof ts.javascriptDefaults.addExtraLib === 'function') {
                const jsDisposable = ts.javascriptDefaults.addExtraLib(fileContent, fileUriStr)
                registeredJsExtraLibs.set(fileUriStr, jsDisposable)
              }
              return 1
            }
          } catch {
            if (missingImportCache.size > 500) missingImportCache.clear()
            missingImportCache.add(fullCandidate)
          }
        }
      }
      return 0
    })

    const counts = await Promise.all(tasks)
    resolvedCount = counts.reduce<number>((acc, n) => acc + n, 0)
  } catch {
    // Abaikan kegagalan invoke
  }

  return resolvedCount
}

/**
 * Restart TypeScript Language Server Worker & Sync Config + Imports
 */
export async function restartTypeScriptServer(
  projectRoot?: string,
  currentFilePath?: string,
  currentContent?: string
): Promise<{ success: boolean; message: string }> {
  if (typeof window === 'undefined' || typeof monaco === 'undefined') {
    return { success: false, message: 'Monaco Editor belum dimuat' }
  }

  try {
    initTypeScriptDefaults()

    const ts = getTsModule()
    if (!ts || !ts.typescriptDefaults) {
      return { success: false, message: 'TypeScript service tidak ditemukan di editor' }
    }

    // 1. Bersihkan TS & JS extraLibs cache
    clearExtraLibs()

    // 2. Sinkronkan tsconfig.json dari project root
    let configMsg = ''
    if (projectRoot) {
      const tsSync = await syncTsConfig(projectRoot, true)
      configMsg = tsSync.info
    }

    // 3. Muat ulang impor lokal file saat ini
    let resolvedImportsCount = 0
    if (currentFilePath && currentContent) {
      resolvedImportsCount = await resolveFileImports(currentFilePath, currentContent, projectRoot)
    }

    // 4. Force restart TS Worker & recompute diagnostics
    if (typeof ts.typescriptDefaults.getCompilerOptions === 'function' && typeof ts.typescriptDefaults.setCompilerOptions === 'function') {
      const currentOpts = ts.typescriptDefaults.getCompilerOptions()
      ts.typescriptDefaults.setCompilerOptions({ ...currentOpts })
      if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setCompilerOptions === 'function') {
        ts.javascriptDefaults.setCompilerOptions({ ...currentOpts })
      }
    }

    const parts = [
      'TypeScript Server direstart',
      configMsg || 'bundler mode',
      resolvedImportsCount > 0 ? `${resolvedImportsCount} modul lokal disinkronkan` : ''
    ].filter(Boolean)

    return {
      success: true,
      message: parts.join(' • ')
    }
  } catch (err: any) {
    return {
      success: false,
      message: `Gagal restart TypeScript Server: ${err?.message || err}`
    }
  }
}

export function getTsServerStatus() {
  return {
    summary: lastLoadedTsConfigSummary,
    projectRoot: lastLoadedProjectRoot,
    extraLibsCount: registeredExtraLibs.size
  }
}
