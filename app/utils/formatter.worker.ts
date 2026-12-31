interface FormatRequest {
  id: number
  code: string
  parser: string
  tabWidth: number
  endOfLine: 'crlf' | 'lf'
}

interface FormatResponse {
  id: number
  success: boolean
  formatted?: string
  error?: string
}

async function loadPluginsForParser(parser: string): Promise<any[]> {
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
  return plugins
}

self.onmessage = async (event: MessageEvent<FormatRequest>) => {
  const { id, code, parser, tabWidth, endOfLine } = event.data
  try {
    const prettier = await import('prettier/standalone')
    const plugins = await loadPluginsForParser(parser)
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
    const res: FormatResponse = { id, success: true, formatted }
    self.postMessage(res)
  } catch (err: any) {
    const res: FormatResponse = {
      id,
      success: false,
      error: err?.message || 'Gagal memformat kode'
    }
    self.postMessage(res)
  }
}
