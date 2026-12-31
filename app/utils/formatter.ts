export interface FormatResult {
  success: boolean
  formatted?: string
  error?: string
}

const MAX_FORMAT_BYTES = 512 * 1024
const FORMAT_TIMEOUT_MS = 15_000

let workerInstance: Worker | null = null
let workerFailed = false
let nextRequestId = 1
const pendingRequests = new Map<
  number,
  {
    resolve: (res: FormatResult) => void
    timer: ReturnType<typeof setTimeout>
  }
>()

function resetWorker(reason: string) {
  if (workerInstance) {
    try {
      workerInstance.terminate()
    } catch {}
    workerInstance = null
  }
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer)
    pending.resolve({ success: false, error: reason })
    pendingRequests.delete(id)
  }
}

function getWorker(): Worker | null {
  if (workerFailed || typeof window === 'undefined' || typeof Worker === 'undefined') {
    return null
  }
  if (workerInstance) return workerInstance
  try {
    const w = new Worker(new URL('./formatter.worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (event: MessageEvent<{ id: number; success: boolean; formatted?: string; error?: string }>) => {
      const { id, success, formatted, error } = event.data
      const pending = pendingRequests.get(id)
      if (!pending) return
      clearTimeout(pending.timer)
      pendingRequests.delete(id)
      pending.resolve({ success, formatted, error })
    }
    w.onerror = () => {
      workerFailed = true
      resetWorker('Formatter worker gagal dijalankan')
    }
    workerInstance = w
    return w
  } catch {
    workerFailed = true
    return null
  }
}

function getParserFromFilepath(filepath: string): string | null {
  const baseName = filepath.replace(/\\/g, '/').split('/').pop() || ''
  const dotIdx = baseName.lastIndexOf('.')
  const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : ''

  switch (ext) {
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'babel'
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      return 'typescript'
    case 'json':
      return 'json'
    case 'jsonc':
      return 'jsonc'
    case 'html':
    case 'htm':
      return 'html'
    case 'vue':
      return 'vue'
    case 'css':
      return 'css'
    case 'scss':
      return 'scss'
    case 'less':
      return 'less'
    case 'md':
    case 'markdown':
      return 'markdown'
    case 'yaml':
    case 'yml':
      return 'yaml'
    default:
      return null
  }
}

async function formatInMainThread(
  code: string,
  parser: string,
  tabWidth: number,
  endOfLine: 'crlf' | 'lf'
): Promise<FormatResult> {
  try {
    const prettier = await import('prettier/standalone')
    const plugins: any[] = []
    if (parser === 'babel' || parser === 'json' || parser === 'jsonc') {
      const [babelMod, estreeMod] = await Promise.all([
        import('prettier/plugins/babel'),
        import('prettier/plugins/estree')
      ])
      plugins.push(babelMod.default || babelMod, estreeMod.default || estreeMod)
    } else if (parser === 'typescript') {
      const [tsMod, estreeMod] = await Promise.all([
        import('prettier/plugins/typescript'),
        import('prettier/plugins/estree')
      ])
      plugins.push(tsMod.default || tsMod, estreeMod.default || estreeMod)
    } else if (parser === 'html') {
      const htmlMod = await import('prettier/plugins/html')
      plugins.push(htmlMod.default || htmlMod)
    } else if (parser === 'vue') {
      const [htmlMod, babelMod, tsMod, estreeMod, postcssMod] = await Promise.all([
        import('prettier/plugins/html'),
        import('prettier/plugins/babel'),
        import('prettier/plugins/typescript'),
        import('prettier/plugins/estree'),
        import('prettier/plugins/postcss')
      ])
      plugins.push(
        htmlMod.default || htmlMod,
        babelMod.default || babelMod,
        tsMod.default || tsMod,
        estreeMod.default || estreeMod,
        postcssMod.default || postcssMod
      )
    } else if (parser === 'css' || parser === 'scss' || parser === 'less') {
      const postcssMod = await import('prettier/plugins/postcss')
      plugins.push(postcssMod.default || postcssMod)
    } else if (parser === 'markdown') {
      const mdMod = await import('prettier/plugins/markdown')
      plugins.push(mdMod.default || mdMod)
    } else if (parser === 'yaml') {
      const yamlMod = await import('prettier/plugins/yaml')
      plugins.push(yamlMod.default || yamlMod)
    }

    const formatted = await prettier.format(code, {
      parser,
      plugins,
      semi: false,
      singleQuote: true,
      tabWidth,
      trailingComma: 'none',
      printWidth: 100,
      endOfLine
    })
    return { success: true, formatted }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Gagal memformat kode' }
  }
}

export async function formatCode(
  code: string,
  filepath: string,
  tabWidth?: number
): Promise<FormatResult> {
  if (code.length > MAX_FORMAT_BYTES) {
    return { success: false, error: 'File terlalu besar (>512KB) untuk diformat otomatis' }
  }

  const parser = getParserFromFilepath(filepath)
  if (!parser) {
    return { success: false, error: 'Bahasa belum didukung Prettier' }
  }

  let resolvedTabWidth = tabWidth
  if (!resolvedTabWidth) {
    try {
      const { settings } = useSettingsStore()
      resolvedTabWidth = settings.value.editorTabSize || 2
    } catch {
      resolvedTabWidth = 2
    }
  }

  const endOfLine: 'crlf' | 'lf' = code.includes('\r\n') ? 'crlf' : 'lf'
  const worker = getWorker()
  if (!worker) {
    return formatInMainThread(code, parser, resolvedTabWidth, endOfLine)
  }

  return new Promise<FormatResult>((resolve) => {
    const id = nextRequestId++
    const timer = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id)
        resetWorker('Format timeout (>15s)')
        resolve({ success: false, error: 'Format timeout (>15s)' })
      }
    }, FORMAT_TIMEOUT_MS)

    pendingRequests.set(id, { resolve, timer })
    try {
      worker.postMessage({ id, code, parser, tabWidth: resolvedTabWidth, endOfLine })
    } catch (err: any) {
      clearTimeout(timer)
      pendingRequests.delete(id)
      resolve({ success: false, error: err?.message || 'Gagal mengirim tugas ke formatter worker' })
    }
  })
}
