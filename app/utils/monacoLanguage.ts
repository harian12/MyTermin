import * as monaco from 'monaco-editor'

const FALLBACK_EXTENSION_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  json: 'json',
  jsonc: 'json',
  rs: 'rust',
  py: 'python',
  go: 'go',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cc: 'cpp',
  cs: 'csharp',
  java: 'java',
  php: 'php',
  rb: 'ruby',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'powershell',
  bat: 'bat',
  cmd: 'bat',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  env: 'ini',
  xml: 'xml',
  svg: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  dockerfile: 'dockerfile',
  dart: 'dart',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  lua: 'lua',
  sol: 'solidity',
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql',
  ex: 'elixir',
  exs: 'elixir',
  r: 'r'
}

export function getLanguageFromFilename(filename: string): string {
  const clean = (filename || '').replace(/\s*\(Diff\)$/i, '')
  if (!clean) return 'plaintext'

  const baseName = clean.replace(/\\/g, '/').split('/').pop() || clean
  const lowerBase = baseName.toLowerCase()

  if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.')) return 'dockerfile'
  if (lowerBase === '.env' || lowerBase.startsWith('.env.')) return 'ini'
  if (
    lowerBase === '.gitignore' ||
    lowerBase === '.gitattributes' ||
    lowerBase === '.dockerignore' ||
    lowerBase === '.npmrc'
  ) {
    return 'shell'
  }

  const dotIdx = baseName.lastIndexOf('.')
  const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : ''
  const dotExt = ext ? `.${ext}` : ''

  // Monaco registry lookup untuk 80+ bahasa pemrograman
  if (typeof monaco !== 'undefined' && monaco.languages?.getLanguages) {
    const langs = monaco.languages.getLanguages()
    const matched = langs.find(l =>
      (dotExt && l.extensions?.includes(dotExt)) ||
      l.filenames?.includes(baseName) ||
      l.filenames?.includes(lowerBase)
    )
    if (matched) return matched.id
  }

  return (ext && FALLBACK_EXTENSION_MAP[ext]) || 'plaintext'
}
