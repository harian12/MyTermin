import * as monaco from 'monaco-editor'
import { invoke } from '@tauri-apps/api/core'
import { toMonacoUri } from '~/utils/monacoModelManager'

const MAX_EXTRA_LIBS = 150
const MAX_MISSING_CACHE = 2000
const MAX_RESOLVED_IMPORT_CACHE = 1000
const MAX_TSCONFIG_EXTENDS_DEPTH = 5

const registeredExtraLibs = new Map<string, monaco.IDisposable>()
const registeredJsExtraLibs = new Map<string, monaco.IDisposable>()
const missingImportCache = new Set<string>()
const resolvedImportCache = new Map<string, string | null>()
const failedConfigRoots = new Set<string>()
const syncTsConfigInFlight = new Map<string, Promise<{ found: boolean; info: string }>>()

let projectGeneration = 0
let isDefaultsInitialized = false
let lastLoadedProjectRoot = ''
let lastLoadedTsConfigSummary = 'default (bundler / ESNext)'
let cachedTsBaseUrl: string | null = null
let cachedTsPaths: Record<string, string[]> | null = null

const normalizeKeyPath = (p: string): string =>
  p.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export function isImportBaseMissing(candidatePath: string): boolean {
  const key = normalizeKeyPath(candidatePath)
  if (!missingImportCache.has(key)) return false
  // LRU touch
  missingImportCache.delete(key)
  missingImportCache.add(key)
  return true
}

export function markImportBaseMissing(candidatePath: string) {
  const key = normalizeKeyPath(candidatePath)
  if (missingImportCache.has(key)) {
    missingImportCache.delete(key)
  } else if (missingImportCache.size >= MAX_MISSING_CACHE) {
    const oldest = missingImportCache.values().next().value
    if (oldest !== undefined) {
      missingImportCache.delete(oldest)
    }
  }
  missingImportCache.add(key)
}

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

const getResolvedImportCacheKey = (currentDir: string, specifier: string): string =>
  `${normalizeKeyPath(currentDir)}|${specifier}`

const getResolvedImportCached = (key: string): string | null | undefined => {
  if (!resolvedImportCache.has(key)) return undefined
  const val = resolvedImportCache.get(key) ?? null
  resolvedImportCache.delete(key)
  resolvedImportCache.set(key, val)
  return val
}

const setResolvedImportCached = (key: string, value: string | null) => {
  if (resolvedImportCache.has(key)) {
    resolvedImportCache.delete(key)
  } else if (resolvedImportCache.size >= MAX_RESOLVED_IMPORT_CACHE) {
    const oldest = resolvedImportCache.keys().next().value
    if (oldest !== undefined) {
      resolvedImportCache.delete(oldest)
    }
  }
  resolvedImportCache.set(key, value)
}

export function clearExtraLibs() {
  projectGeneration++
  for (const d of registeredExtraLibs.values()) {
    try { d.dispose() } catch {}
  }
  registeredExtraLibs.clear()
  for (const d of registeredJsExtraLibs.values()) {
    try { d.dispose() } catch {}
  }
  registeredJsExtraLibs.clear()
  missingImportCache.clear()
  resolvedImportCache.clear()
}

export function invalidateMissingImport(filePath?: string) {
  if (!filePath) {
    missingImportCache.clear()
    resolvedImportCache.clear()
    return
  }
  const targetNorm = normalizeKeyPath(filePath)
  const stemNorm = targetNorm.replace(/\.(d\.ts|ts|tsx|js|jsx|mts|cts|mjs|cjs|vue)$/i, '')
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
  for (const [cacheKey, resolved] of Array.from(resolvedImportCache.entries())) {
    if (resolved === null) {
      resolvedImportCache.delete(cacheKey)
      continue
    }
    const resNorm = normalizeKeyPath(resolved)
    if (
      resNorm === targetNorm ||
      resNorm.startsWith(`${targetNorm}/`) ||
      resNorm.startsWith(`${stemNorm}.`) ||
      resNorm === stemNorm
    ) {
      resolvedImportCache.delete(cacheKey)
    }
  }
}

/**
 * Resolusi path relatif (., ..) secara aman untuk path Windows, UNC, maupun POSIX
 */
export function resolveRelativePath(baseDir: string, relativeSpecifier: string): string {
  const normRaw = baseDir.replace(/^[/\\]+([A-Za-z]:)/, '$1').replace(/\\/g, '/')
  const useBackslash = baseDir.includes('\\') || /^[A-Za-z]:/.test(normRaw) || normRaw.startsWith('//')

  let prefix = ''
  let restBase = normRaw
  let minStackDepth = 0

  const uncMatch = normRaw.match(/^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/)
  const driveMatch = !uncMatch ? normRaw.match(/^([A-Za-z]:)(?:\/(.*))?$/) : null

  if (uncMatch) {
    prefix = uncMatch[1]!
    restBase = uncMatch[2] || ''
    minStackDepth = 0
  } else if (driveMatch) {
    prefix = driveMatch[1]!
    restBase = driveMatch[2] || ''
    minStackDepth = 0
  } else if (normRaw.startsWith('/')) {
    prefix = ''
    restBase = normRaw.slice(1)
  }

  const stack = restBase.split('/').filter(Boolean)
  const relParts = relativeSpecifier.replace(/\\/g, '/').split('/')

  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > minStackDepth) stack.pop()
    } else {
      stack.push(part)
    }
  }

  let joined: string
  if (uncMatch) {
    joined = stack.length > 0 ? `${prefix}/${stack.join('/')}` : prefix
  } else if (driveMatch) {
    joined = `${prefix}/${stack.join('/')}`
  } else if (normRaw.startsWith('/')) {
    joined = `/${stack.join('/')}`
  } else {
    joined = stack.join('/')
  }

  return useBackslash ? joined.replace(/\//g, '\\') : joined
}

const matchesTsPathPattern = (specifier: string): boolean => {
  if (!cachedTsPaths) return false
  for (const pattern of Object.keys(cachedTsPaths)) {
    const starIdx = pattern.indexOf('*')
    if (starIdx === -1) {
      if (specifier === pattern) return true
    } else {
      const before = pattern.slice(0, starIdx)
      const after = pattern.slice(starIdx + 1)
      if (
        specifier.length >= before.length + after.length &&
        specifier.startsWith(before) &&
        specifier.endsWith(after)
      ) {
        return true
      }
    }
  }
  return false
}

export function isLocalImportSpecifier(specifier: string): boolean {
  if (!specifier) return false
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('@/') ||
    specifier.startsWith('~/') ||
    specifier.startsWith('@@/') ||
    specifier.startsWith('~~/')
  ) {
    return true
  }
  return matchesTsPathPattern(specifier)
}

/**
 * Menghitung kandidat base path dari compilerOptions.paths serta fallback Nuxt 4 app/
 * Melewati bare npm specifiers kecuali cocok dengan compilerOptions.paths.
 */
export function resolveImportCandidateBases(
  specifier: string,
  currentDir: string,
  projectRoot?: string
): string[] {
  const bases: string[] = []
  const seen = new Set<string>()
  const addUnique = (p: string) => {
    if (!p) return
    const norm = normalizeKeyPath(p)
    if (!seen.has(norm)) {
      seen.add(norm)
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
      if (!Array.isArray(targets)) continue
      const starIdx = pattern.indexOf('*')
      if (starIdx === -1) {
        if (specifier === pattern) {
          for (const t of targets) {
            addUnique(resolveRelativePath(baseDir, t))
          }
        }
      } else {
        const before = pattern.slice(0, starIdx)
        const after = pattern.slice(starIdx + 1)
        if (
          specifier.length >= before.length + after.length &&
          specifier.startsWith(before) &&
          specifier.endsWith(after)
        ) {
          const matched = specifier.slice(before.length, specifier.length - after.length)
          for (const t of targets) {
            addUnique(resolveRelativePath(baseDir, t.replace('*', matched)))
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
  if (!res) return 100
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

function getDefaultCompilerOptions(): any {
  return {
    target: mapScriptTarget('esnext'),
    module: mapModuleKind('esnext'),
    moduleResolution: 100,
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

    if (typeof ts.typescriptDefaults.setEagerModelSync === 'function') {
      ts.typescriptDefaults.setEagerModelSync(true)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setEagerModelSync === 'function') {
      ts.javascriptDefaults.setEagerModelSync(true)
    }

    const defaultCompilerOptions = getDefaultCompilerOptions()
    if (typeof ts.typescriptDefaults.setCompilerOptions === 'function') {
      ts.typescriptDefaults.setCompilerOptions(defaultCompilerOptions)
    }
    if (ts.javascriptDefaults && typeof ts.javascriptDefaults.setCompilerOptions === 'function') {
      ts.javascriptDefaults.setCompilerOptions(defaultCompilerOptions)
    }

    const defaultDiagnostics = {
      noSemanticValidation: false,
      noSyntaxValidation: false,
      diagnosticCodesToIgnore: [2792, 2307, 7016]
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

type TauriInvoke = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>

async function readTsConfigCompilerOptions(
  configPath: string,
  invoke: TauriInvoke,
  visited: Set<string>,
  depth = 0
): Promise<Record<string, any>> {
  if (depth > MAX_TSCONFIG_EXTENDS_DEPTH) return {}
  const normKey = normalizeKeyPath(configPath)
  if (visited.has(normKey)) return {}
  visited.add(normKey)

  const content = await invoke<string>('read_file_content', { path: configPath })
  if (!content || !content.trim()) return {}

  const parsed = JSON.parse(stripJsonComments(content))
  let baseOpts: Record<string, any> = {}

  if (typeof parsed?.extends === 'string' && parsed.extends.startsWith('.')) {
    const lastSlash = Math.max(configPath.lastIndexOf('\\'), configPath.lastIndexOf('/'))
    const configDir = lastSlash > 0 ? configPath.slice(0, lastSlash) : ''
    const extTarget = resolveRelativePath(configDir, parsed.extends)
    const extCandidates = extTarget.toLowerCase().endsWith('.json')
      ? [extTarget]
      : [extTarget, `${extTarget}.json`]

    const resolvedExt = await invoke<string | null>('resolve_import_path', {
      basePaths: extCandidates,
      extensions: []
    }).catch(() => null)

    if (resolvedExt) {
      try {
        baseOpts = await readTsConfigCompilerOptions(resolvedExt, invoke, visited, depth + 1)
      } catch {
        // Ignore broken base config
      }
    }
  }

  const ownOpts = parsed?.compilerOptions && typeof parsed.compilerOptions === 'object'
    ? parsed.compilerOptions
    : {}

  const merged: Record<string, any> = { ...baseOpts, ...ownOpts }
  if (baseOpts.paths || ownOpts.paths) {
    merged.paths = { ...(baseOpts.paths || {}), ...(ownOpts.paths || {}) }
  }
  return merged
}

/**
 * Baca dan terapkan compilerOptions dari tsconfig.json / jsconfig.json pada folder proyek
 */
export async function syncTsConfig(projectRoot?: string, force = false): Promise<{ found: boolean; info: string }> {
  if (typeof window === 'undefined' || typeof monaco === 'undefined' || !projectRoot) {
    return { found: false, info: 'Folder project tidak tersedia' }
  }

  const normProjectRoot = normalizeKeyPath(projectRoot)
  const lastNormRoot = normalizeKeyPath(lastLoadedProjectRoot)

  if (!force && lastNormRoot === normProjectRoot) {
    return { found: !failedConfigRoots.has(normProjectRoot), info: lastLoadedTsConfigSummary }
  }
  if (!force && failedConfigRoots.has(normProjectRoot)) {
    return { found: false, info: lastLoadedTsConfigSummary }
  }

  const existingInFlight = syncTsConfigInFlight.get(normProjectRoot)
  if (!force && existingInFlight) {
    return existingInFlight
  }

  const runSync = async (): Promise<{ found: boolean; info: string }> => {
    if (lastNormRoot && lastNormRoot !== normProjectRoot) {
      clearExtraLibs()
      cachedTsBaseUrl = null
      cachedTsPaths = null
    }
    if (force) {
      failedConfigRoots.delete(normProjectRoot)
    }

    initTypeScriptDefaults()

    const ts = getTsModule()
    if (!ts || !ts.typescriptDefaults) {
      return { found: false, info: 'TypeScript language service tidak tersedia' }
    }

    const gen = projectGeneration
    const normRoot = projectRoot.replace(/[/\\]+$/, '')
    const sep = normRoot.includes('\\') || /^[A-Za-z]:/.test(normRoot) ? '\\' : '/'
    const tsConfigPaths = [
      `${normRoot}${sep}tsconfig.json`,
      `${normRoot}${sep}jsconfig.json`
    ]

    try {
      const foundPath = await invoke<string | null>('resolve_import_path', {
        basePaths: tsConfigPaths,
        extensions: []
      })

      if (gen !== projectGeneration) {
        return { found: false, info: 'Dibatalkan karena project berganti' }
      }

      if (!foundPath) {
        cachedTsBaseUrl = null
        cachedTsPaths = null
        lastLoadedProjectRoot = projectRoot
        lastLoadedTsConfigSummary = 'default (bundler / ESNext)'
        failedConfigRoots.add(normProjectRoot)
        const defaults = getDefaultCompilerOptions()
        ts.typescriptDefaults.setCompilerOptions?.(defaults)
        ts.javascriptDefaults?.setCompilerOptions?.(defaults)
        return { found: false, info: 'tsconfig.json tidak ditemukan, menggunakan standar bundler ESNext' }
      }

      const rawOpts = await readTsConfigCompilerOptions(foundPath, invoke, new Set())
      if (gen !== projectGeneration) {
        return { found: false, info: 'Dibatalkan karena project berganti' }
      }

      cachedTsBaseUrl = typeof rawOpts.baseUrl === 'string' ? rawOpts.baseUrl : null
      cachedTsPaths = rawOpts.paths && typeof rawOpts.paths === 'object' ? rawOpts.paths : null

      // Reset bersih dari default agar baseUrl/paths project lama tidak bocor
      const defaults = getDefaultCompilerOptions()
      const mergedOpts: any = {
        ...defaults,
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
      failedConfigRoots.delete(normProjectRoot)
      const resName = rawOpts.moduleResolution || 'bundler'
      const targetName = rawOpts.target || 'ESNext'
      lastLoadedTsConfigSummary = `${resName} / ${targetName}`

      const filename = foundPath.replace(/\\/g, '/').split('/').pop() || 'tsconfig.json'
      return {
        found: true,
        info: `${filename} aktif (${lastLoadedTsConfigSummary})`
      }
    } catch (err: any) {
      cachedTsBaseUrl = null
      cachedTsPaths = null
      failedConfigRoots.add(normProjectRoot)
      lastLoadedProjectRoot = projectRoot
      lastLoadedTsConfigSummary = 'default (bundler / ESNext)'
      return {
        found: false,
        info: `Gagal mem-parsing tsconfig.json: ${err?.message || err}`
      }
    }
  }

  const promise = runSync().finally(() => {
    syncTsConfigInFlight.delete(normProjectRoot)
  })
  syncTsConfigInFlight.set(normProjectRoot, promise)
  return promise
}

const NON_TS_IMPORT_RE = /\.(vue|svelte|css|scss|less|sass|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|json|mp4|mp3|pdf|zip)$/i

/**
 * Pindai berkas lokal yang di-import dalam file dan daftarkan ke Monaco extraLibs
 */
export async function resolveFileImports(
  filePath: string,
  content: string,
  projectRoot?: string
): Promise<number> {
  if (typeof window === 'undefined' || typeof monaco === 'undefined' || !filePath || !content) {
    return 0
  }
  if (content.length > 500_000) return 0

  initTypeScriptDefaults()

  const ts = getTsModule()
  if (!ts || !ts.typescriptDefaults) return 0

  const gen = projectGeneration
  const normCurrent = filePath.replace(/^[/\\]+([A-Za-z]:)/, '$1')
  const useBackslash = normCurrent.includes('\\') || /^[A-Za-z]:/.test(normCurrent)
  const sep = useBackslash ? '\\' : '/'
  const lastSlash = Math.max(normCurrent.lastIndexOf('\\'), normCurrent.lastIndexOf('/'))
  const currentDir = lastSlash > 0 ? normCurrent.substring(0, lastSlash) : ''

  const importRegex = /(?:import\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?|export\s+(?:type\s+)?(?:[\w*\s{},]*\s+from\s+)?|require\s*\(\s*)['"]([^'"]+)['"]/g
  const matchedImports = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = importRegex.exec(content)) !== null) {
    const spec = match[1]
    if (!spec) continue
    if (NON_TS_IMPORT_RE.test(spec)) continue
    if (!isLocalImportSpecifier(spec)) continue
    matchedImports.add(spec)
  }

  if (matchedImports.size === 0) return 0

  const exts = ['.ts', '.tsx', '.d.ts', '.js', '.jsx', `${sep}index.ts`, `${sep}index.tsx`, `${sep}index.js`]
  let resolvedCount = 0

  try {
    const tasks: Promise<number>[] = Array.from(matchedImports).map(async (specifier): Promise<number> => {
      if (gen !== projectGeneration) return 0

      const cacheKey = getResolvedImportCacheKey(currentDir, specifier)
      const cachedResolved = getResolvedImportCached(cacheKey)
      let resolvedPath: string | null

      if (cachedResolved !== undefined) {
        if (cachedResolved === null) return 0
        const cachedUri = toMonacoUri(cachedResolved)
        if (monaco.editor.getModel(cachedUri) || registeredExtraLibs.has(cachedUri.toString())) {
          return 1
        }
        resolvedPath = cachedResolved
      } else {
        const candidateBases = resolveImportCandidateBases(specifier, currentDir, projectRoot)
        if (candidateBases.length === 0) return 0

        // Filter base yang sudah diketahui tidak ada di cache negatif
        const uncachedBases = candidateBases.filter((b) => !isImportBaseMissing(b))
        if (uncachedBases.length === 0) {
          setResolvedImportCached(cacheKey, null)
          return 0
        }

        // Fast existence check di Rust tanpa membaca isi file 5MB
        resolvedPath = await invoke<string | null>('resolve_import_path', {
          basePaths: uncachedBases,
          extensions: exts
        })

        if (gen !== projectGeneration) return 0

        if (!resolvedPath) {
          for (const b of uncachedBases) {
            markImportBaseMissing(b)
          }
          setResolvedImportCached(cacheKey, null)
          return 0
        }

        setResolvedImportCached(cacheKey, resolvedPath)
      }

      const fileUri = toMonacoUri(resolvedPath)
      const fileUriStr = fileUri.toString()

      if (monaco.editor.getModel(fileUri) || registeredExtraLibs.has(fileUriStr)) {
        return 1
      }

      try {
        const fileContent = await invoke<string>('read_file_content', { path: resolvedPath })
        if (gen !== projectGeneration) return 0
        if (fileContent !== undefined && fileContent !== null) {
          // Dispose entry lama terlebih dahulu jika ada agar tidak bocor
          if (registeredExtraLibs.has(fileUriStr)) {
            disposeExtraLibEntry(fileUriStr)
          } else if (registeredExtraLibs.size >= MAX_EXTRA_LIBS) {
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
        resolvedImportCache.delete(cacheKey)
        markImportBaseMissing(resolvedPath)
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

    clearExtraLibs()
    failedConfigRoots.clear()

    let configMsg = ''
    if (projectRoot) {
      const tsSync = await syncTsConfig(projectRoot, true)
      configMsg = tsSync.info
    }

    let resolvedImportsCount = 0
    if (currentFilePath && currentContent) {
      resolvedImportsCount = await resolveFileImports(currentFilePath, currentContent, projectRoot)
    }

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
