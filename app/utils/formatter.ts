export interface FormatResult {
  success: boolean
  formatted?: string
  error?: string
}

export async function formatCode(
  code: string,
  filepath: string,
  tabWidth?: number
): Promise<FormatResult> {
  const ext = filepath.split('.').pop()?.toLowerCase() || ''

  let parser: string | null = null
  switch (ext) {
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      parser = 'babel'
      break
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
      parser = 'typescript'
      break
    case 'json':
      parser = 'json'
      break
    case 'jsonc':
      parser = 'jsonc'
      break
    case 'html':
    case 'htm':
      parser = 'html'
      break
    case 'vue':
      parser = 'vue'
      break
    case 'css':
      parser = 'css'
      break
    case 'scss':
      parser = 'scss'
      break
    case 'less':
      parser = 'less'
      break
    case 'md':
    case 'markdown':
      parser = 'markdown'
      break
    case 'yaml':
    case 'yml':
      parser = 'yaml'
      break
    default:
      parser = null
  }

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
      tabWidth: resolvedTabWidth,
      trailingComma: 'none',
      printWidth: 100,
      endOfLine
    })
    return { success: true, formatted }
  } catch (err: any) {
    return { success: false, error: err?.message || 'Gagal memformat kode' }
  }
}
