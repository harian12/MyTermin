const PH_START = '\uE000'
const PH_END = '\uE001'

function createNonce(source: string): string {
  let nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  while (source.includes(nonce)) {
    nonce = `${Math.random().toString(36).slice(2, 10)}`
  }
  return nonce
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function sanitizeUrl(escapedUrl: string, isImage = false): string | null {
  // Decode minimal HTML entities that escapeHtml introduced for inspection
  const decoded = escapedUrl
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')

  // Reject backslashes (can confuse URL parsers / Windows UNC / bypass checks)
  if (decoded.includes('\\')) return null

  // Remove ASCII control characters and whitespace for scheme checking
  const stripped = decoded.replace(/[\u0000-\u0020\u007F]+/g, '')
  if (!stripped) return null

  // Anchor fragment
  if (!isImage && stripped.startsWith('#')) {
    return escapeHtml(decoded.trim())
  }

  // Reject protocol-relative URLs or explicitly dangerous schemes
  const schemeMatch = stripped.match(/^([a-z][a-z0-9+.-]*):/i)
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase()
    const allowed = isImage ? ['http', 'https'] : ['http', 'https', 'mailto']
    if (!allowed.includes(scheme)) {
      return null
    }
    return escapeHtml(decoded.trim())
  }

  if (stripped.startsWith('//')) {
    return null
  }
  return escapeHtml(decoded.trim())
}

function extractFencedCodeBlocks(
  md: string,
  nonce: string,
  codeBlocks: string[]
): string {
  const lines = md.split(/\r?\n/)
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const openMatch = line.match(/^(`{3,}|~{3,})([a-zA-Z0-9_-]*)[ \t]*$/)
    if (!openMatch) {
      out.push(line)
      i++
      continue
    }

    const fence = openMatch[1]!
    const fenceChar = fence[0]!
    const fenceLen = fence.length
    const lang = openMatch[2] || ''
    const closeRe = new RegExp(`^${escapeRegExp(fenceChar)}{${fenceLen},}[ \\t]*$`)

    const bodyLines: string[] = []
    let closed = false
    i++
    while (i < lines.length) {
      if (closeRe.test(lines[i]!)) {
        closed = true
        i++
        break
      }
      bodyLines.push(lines[i]!)
      i++
    }

    if (!closed && bodyLines.length === 0) {
      out.push(line)
      continue
    }

    const escapedCode = escapeHtml(bodyLines.join('\n'))
    const langBadge = lang
      ? `<span class="absolute top-2 right-2 text-[10px] font-mono text-muted-foreground uppercase opacity-70">${escapeHtml(lang)}</span>`
      : ''
    const block = `<div class="relative my-3 rounded-lg bg-[#14151f] border border-border/80 p-3 overflow-x-auto text-xs font-mono">${langBadge}<pre><code>${escapedCode}</code></pre></div>`
    const idx = codeBlocks.length
    codeBlocks.push(block)
    out.push(`${PH_START}MDBLOCK${nonce}:${idx}${PH_END}`)
  }

  return out.join('\n')
}

export function parseMarkdown(md: string): string {
  if (!md) return ''

  const nonce = createNonce(md)
  const codeBlocks: string[] = []
  const inlineCodes: string[] = []
  const rawHtmlTokens: string[] = []

  const stashBlock = (html: string) => {
    const idx = codeBlocks.length
    codeBlocks.push(html)
    return `${PH_START}MDBLOCK${nonce}:${idx}${PH_END}`
  }

  const stashInline = (html: string) => {
    const idx = inlineCodes.length
    inlineCodes.push(html)
    return `${PH_START}MDINLINE${nonce}:${idx}${PH_END}`
  }

  const stashToken = (html: string) => {
    const idx = rawHtmlTokens.length
    rawHtmlTokens.push(html)
    return `${PH_START}MDTOK${nonce}:${idx}${PH_END}`
  }

  // 1. Extract and protect fenced code blocks (line-based, supports ``` / ~~~)
  let text = extractFencedCodeBlocks(md, nonce, codeBlocks)

  // 2. Escape HTML in regular text
  text = escapeHtml(text)

  // 3. Extract and protect inline code BEFORE links/emphasis/tables
  text = text.replace(/`([^`\n]+)`/g, (_match, code) =>
    stashInline(`<code class="px-1.5 py-0.5 rounded bg-muted/60 font-mono text-xs text-primary">${code}</code>`)
  )

  // 4. Extract Images & protect Link URLs BEFORE emphasis so underscores in URLs are never mangled
  text = text.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (_match, alt, url) => {
    const safeUrl = sanitizeUrl(url, true)
    if (!safeUrl) return alt
    return stashToken(`<img src="${safeUrl}" alt="${alt}" class="max-w-full rounded-md border border-border/60 my-2" />`)
  })
  text = text.replace(/\[([^\]]+)\]\(([^)\n]+)\)/g, (_match, label, url) => {
    const safeUrl = sanitizeUrl(url, false)
    if (!safeUrl) return label
    const urlPlaceholder = stashToken(safeUrl)
    return `<a href="${urlPlaceholder}" target="_blank" rel="noopener noreferrer" class="text-primary hover:underline font-medium">${label}</a>`
  })

  // 5. Headers
  text = text.replace(/^######\s+(.*$)/gim, '<h6 class="text-xs font-bold text-foreground mt-4 mb-1">$1</h6>')
  text = text.replace(/^#####\s+(.*$)/gim, '<h5 class="text-sm font-bold text-foreground mt-4 mb-1">$1</h5>')
  text = text.replace(/^####\s+(.*$)/gim, '<h4 class="text-base font-bold text-foreground mt-5 mb-1.5">$1</h4>')
  text = text.replace(/^###\s+(.*$)/gim, '<h3 class="text-lg font-bold text-foreground mt-5 mb-2 border-b border-border/40 pb-1">$1</h3>')
  text = text.replace(/^##\s+(.*$)/gim, '<h2 class="text-xl font-bold text-foreground mt-6 mb-2 border-b border-border/60 pb-1.5">$1</h2>')
  text = text.replace(/^#\s+(.*$)/gim, '<h1 class="text-2xl font-black text-foreground mt-6 mb-3 border-b border-border pb-2">$1</h1>')

  // 6. Horizontal Rules
  text = text.replace(/^(?:---|\*\*\*|___)[ \t]*$/gim, '<hr class="my-5 border-border/60" />')

  // 7. Blockquotes (escapeHtml converts '>' to '&gt;')
  text = text.replace(/^&gt;\s+(.*$)/gim, '<blockquote class="border-l-4 border-primary/60 pl-3 my-2 text-muted-foreground italic text-xs">$1</blockquote>')

  // 8. Bold, Italic, Strikethrough (word-boundary safe for snake_case and URLs)
  text = text.replace(/\*\*\*([^\n*]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
  text = text.replace(/\*\*([^\n]+?)\*\*/g, '<strong class="font-bold text-foreground">$1</strong>')
  text = text.replace(/(?<![\w])__([^\n_]+?)__(?![\w])/g, '<strong class="font-bold text-foreground">$1</strong>')
  text = text.replace(/\*([^\n*]+?)\*/g, '<em class="italic text-foreground/90">$1</em>')
  text = text.replace(/(?<![\w/\\])_([^\n_]+?)_(?![\w/\\])/g, '<em class="italic text-foreground/90">$1</em>')
  text = text.replace(/~~([^\n~]+?)~~/g, '<del class="line-through text-muted-foreground">$1</del>')

  // 9. Task Lists & Unordered Lists
  text = text.replace(/^\s*-\s+\[ \]\s+(.*$)/gim, '<li class="flex items-center gap-2 list-none my-0.5"><input type="checkbox" disabled class="rounded" /> <span>$1</span></li>')
  text = text.replace(/^\s*-\s+\[x\]\s+(.*$)/gim, '<li class="flex items-center gap-2 list-none my-0.5"><input type="checkbox" checked disabled class="rounded text-primary" /> <span class="line-through text-muted-foreground">$1</span></li>')
  text = text.replace(/^\s*[-*]\s+(.*$)/gim, '<li class="ml-4 list-disc my-0.5">$1</li>')

  // 10. Tables
  text = parseTables(text)

  // 11. Paragraphs
  const blockPrefix = `${PH_START}MDBLOCK${nonce}:`
  const lines = text.split('\n')
  const processed: string[] = []
  let inList = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.startsWith('<li')) {
      if (!inList) {
        processed.push('<ul class="my-2 space-y-0.5 text-xs text-foreground/90">')
        inList = true
      }
      processed.push(line)
    } else {
      if (inList) {
        processed.push('</ul>')
        inList = false
      }
      if (
        line.trim() &&
        !line.startsWith('<h') &&
        !line.startsWith('<blockquote') &&
        !line.startsWith('<hr') &&
        !line.startsWith('<div') &&
        !line.startsWith('<table') &&
        !line.startsWith(blockPrefix)
      ) {
        processed.push(`<p class="my-1.5 text-xs leading-relaxed text-foreground/80">${line}</p>`)
      } else {
        processed.push(line)
      }
    }
  }
  if (inList) {
    processed.push('</ul>')
  }

  let html = processed.join('\n')

  // 12. Restore all placeholders in a single regex pass (no $&/$$ corruption, no double-expansion)
  const restoreRe = new RegExp(
    `${PH_START}(MDBLOCK|MDINLINE|MDTOK)${escapeRegExp(nonce)}:(\\d+)${PH_END}`,
    'g'
  )
  html = html.replace(restoreRe, (_match, kind: string, idxStr: string) => {
    const idx = Number(idxStr)
    if (kind === 'MDBLOCK') return codeBlocks[idx] ?? ''
    if (kind === 'MDINLINE') return inlineCodes[idx] ?? ''
    return rawHtmlTokens[idx] ?? ''
  })

  // Guard helper reference (used only if future extensions stash blocks)
  void stashBlock

  return html
}

const TABLE_SEP_RE = /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/

function parseTables(text: string): string {
  const tableRegex = /((?:\|.+?\|\r?\n)+\|.+?\|(?:\r?\n|$))/g
  return text.replace(tableRegex, (match) => {
    const rows = match.trim().split(/\r?\n/).map(r => r.trim()).filter(Boolean)
    if (rows.length < 2) return match

    const headerRow = rows[0]!
    const separatorRow = rows[1]!
    if (!TABLE_SEP_RE.test(separatorRow)) return match

    const parseCells = (row: string) => {
      const trimmed = row.replace(/^\|/, '').replace(/\|$/, '')
      return trimmed.split('|').map(c => c.trim())
    }

    const headers = parseCells(headerRow)
    const headerHtml = `<thead><tr class="border-b border-border bg-muted/30">${headers.map(h => `<th class="px-3 py-1.5 text-left text-xs font-semibold text-foreground">${h}</th>`).join('')}</tr></thead>`

    const bodyRows = rows.slice(2)
    const bodyHtml = `<tbody>${bodyRows.map(r => `<tr class="border-b border-border/30 hover:bg-muted/10">${parseCells(r).map(c => `<td class="px-3 py-1.5 text-xs text-foreground/80">${c}</td>`).join('')}</tr>`).join('')}</tbody>`

    return `<div class="my-3 overflow-x-auto rounded-lg border border-border/60"><table class="w-full border-collapse font-sans">${headerHtml}${bodyHtml}</table></div>`
  })
}
