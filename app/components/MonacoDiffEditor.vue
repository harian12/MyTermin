<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import * as monaco from 'monaco-editor'
import { DetailedLineRangeMapping, LineRange, RangeMapping } from '~/utils/diffComputer'
import type { HunkItem } from '~/utils/diffHunkManager'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useEditorStore } from '~/composables/useEditorStore'

const props = withDefaults(
  defineProps<{
    originalValue: string
    modifiedValue: string
    filename: string
    readonly?: boolean
    renderSideBySide?: boolean
  }>(),
  {
    readonly: false,
    renderSideBySide: true
  }
)

const emit = defineEmits<{
  (e: 'update:modifiedValue', value: string): void
  (e: 'save'): void
  (e: 'approve'): void
  (e: 'approve-and-next'): void
  (e: 'reject'): void
  (e: 'prev-diff'): void
  (e: 'next-diff'): void
  (e: 'stage-hunk', hunk: DetailedLineRangeMapping): void
  (e: 'discard-hunk', hunk: DetailedLineRangeMapping): void
  (e: 'stage-focused-hunk'): void
  (e: 'discard-focused-hunk'): void
  (e: 'prev-hunk'): void
  (e: 'next-hunk'): void
  (e: 'hunks-updated', hunks: HunkItem[]): void
  (e: 'active-hunk-changed', index: number): void
}>()

const { settings } = useSettingsStore()
const { isWordWrap } = useEditorStore()

const containerRef = ref<HTMLDivElement | null>(null)
let diffEditor: monaco.editor.IStandaloneDiffEditor | null = null
let originalModel: monaco.editor.ITextModel | null = null
let modifiedModel: monaco.editor.ITextModel | null = null
let resizeObserver: ResizeObserver | null = null
let layoutRafId: number | null = null
let updateDiffDisposable: monaco.IDisposable | null = null
let lastEmittedModified = props.modifiedValue

let oldOriginalDecorationIds: string[] = []
let oldModifiedDecorationIds: string[] = []
let activeHunkWidgets: monaco.editor.IContentWidget[] = []
let currentHunks: HunkItem[] = []

const getLanguageFromFilename = (filename: string): string => {
  const clean = (filename || '').replace(/\s*\(Diff\)$/i, '')
  if (!clean) return 'plaintext'
  const lowerName = clean.toLowerCase()

  if (lowerName === 'dockerfile' || lowerName.endsWith('/dockerfile') || lowerName.endsWith('\\dockerfile')) return 'dockerfile'
  if (lowerName.endsWith('.env')) return 'ini'
  if (lowerName.endsWith('.gitignore')) return 'shell'

  const ext = clean.split('.').pop()?.toLowerCase() || ''
  const dotExt = `.${ext}`

  if (typeof monaco !== 'undefined' && monaco.languages?.getLanguages) {
    const langs = monaco.languages.getLanguages()
    const matched = langs.find(l =>
      l.extensions?.includes(dotExt) ||
      l.filenames?.includes(clean) ||
      l.filenames?.includes(lowerName)
    )
    if (matched) return matched.id
  }

  const mapping: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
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
  return mapping[ext] || 'plaintext'
}

const lineChangeToMapping = (lc: monaco.editor.ILineChange): DetailedLineRangeMapping => {
  const origRange = lc.originalEndLineNumber === 0
    ? new LineRange(lc.originalStartLineNumber + 1, lc.originalStartLineNumber + 1)
    : new LineRange(lc.originalStartLineNumber, lc.originalEndLineNumber + 1)

  const modRange = lc.modifiedEndLineNumber === 0
    ? new LineRange(lc.modifiedStartLineNumber + 1, lc.modifiedStartLineNumber + 1)
    : new LineRange(lc.modifiedStartLineNumber, lc.modifiedEndLineNumber + 1)

  const innerChanges: RangeMapping[] = []
  if (lc.charChanges) {
    for (const cc of lc.charChanges) {
      innerChanges.push(
        new RangeMapping(
          new monaco.Range(cc.originalStartLineNumber, cc.originalStartColumn, cc.originalEndLineNumber, cc.originalEndColumn),
          new monaco.Range(cc.modifiedStartLineNumber, cc.modifiedStartColumn, cc.modifiedEndLineNumber, cc.modifiedEndColumn)
        )
      )
    }
  }

  return new DetailedLineRangeMapping(origRange, modRange, innerChanges)
}

const syncFromMonacoLineChanges = () => {
  if (!diffEditor || !originalModel || !modifiedModel || originalModel.isDisposed() || modifiedModel.isDisposed()) return

  const lineChanges = diffEditor.getLineChanges() || []
  const originalDecorations: monaco.editor.IModelDeltaDecoration[] = []
  const modifiedDecorations: monaco.editor.IModelDeltaDecoration[] = []
  const hunksList: HunkItem[] = []

  clearHunkWidgets()

  lineChanges.forEach((lc, hunkIndex) => {
    const change = lineChangeToMapping(lc)

    if (!change.original.isEmpty) {
      const startLine = change.original.startLineNumber
      const endLine = Math.max(startLine, change.original.endLineNumberExclusive - 1)
      const safeEndLine = Math.min(endLine, originalModel!.getLineCount())
      const lineLen = originalModel!.getLineLength(safeEndLine) || 1
      originalDecorations.push({
        range: new monaco.Range(Math.min(startLine, safeEndLine), 1, safeEndLine, lineLen + 1),
        options: {
          isWholeLine: true,
          className: 'git-diff-deleted-line',
          marginClassName: 'git-diff-deleted-gutter',
          linesDecorationsClassName: 'git-diff-deleted-gutter-sign',
          overviewRuler: {
            color: '#ef4444',
            position: monaco.editor.OverviewRulerLane.Left
          }
        }
      })
    }

    if (!change.modified.isEmpty) {
      const startLine = change.modified.startLineNumber
      const endLine = Math.max(startLine, change.modified.endLineNumberExclusive - 1)
      const safeEndLine = Math.min(endLine, modifiedModel!.getLineCount())
      const lineLen = modifiedModel!.getLineLength(safeEndLine) || 1
      modifiedDecorations.push({
        range: new monaco.Range(Math.min(startLine, safeEndLine), 1, safeEndLine, lineLen + 1),
        options: {
          isWholeLine: true,
          className: 'git-diff-inserted-line',
          marginClassName: 'git-diff-inserted-gutter',
          linesDecorationsClassName: 'git-diff-inserted-gutter-sign',
          overviewRuler: {
            color: '#10b981',
            position: monaco.editor.OverviewRulerLane.Right
          }
        }
      })
    }

    const origStart = change.original.startLineNumber
    const origEnd = Math.max(origStart, change.original.endLineNumberExclusive - 1)
    const modStart = change.modified.startLineNumber
    const modEnd = Math.max(modStart, change.modified.endLineNumberExclusive - 1)
    const addedCount = change.modified.isEmpty
      ? 0
      : change.modified.endLineNumberExclusive - change.modified.startLineNumber
    const deletedCount = change.original.isEmpty
      ? 0
      : change.original.endLineNumberExclusive - change.original.startLineNumber

    const hunk: HunkItem = {
      index: hunkIndex,
      startLineOriginal: origStart,
      endLineOriginal: origEnd,
      startLineModified: modStart,
      endLineModified: modEnd,
      addedCount,
      deletedCount,
      change
    }
    hunksList.push(hunk)

    if (!props.readonly && diffEditor) {
      const maxModLines = Math.max(1, modifiedModel!.getLineCount())
      const widgetLine = Math.min(Math.max(1, modStart), maxModLines)
      const widget = createHunkWidget(hunk, widgetLine)
      diffEditor.getModifiedEditor().addContentWidget(widget)
      activeHunkWidgets.push(widget)
    }
  })

  oldOriginalDecorationIds = originalModel.deltaDecorations(oldOriginalDecorationIds, originalDecorations)
  oldModifiedDecorationIds = modifiedModel.deltaDecorations(oldModifiedDecorationIds, modifiedDecorations)

  currentHunks = hunksList
  emit('hunks-updated', hunksList)
}

const clearHunkWidgets = () => {
  if (!diffEditor) return
  const ed = diffEditor.getModifiedEditor()
  for (const w of activeHunkWidgets) {
    try {
      ed.removeContentWidget(w)
    } catch {
      // Abaikan widget yang sudah lepas
    }
  }
  activeHunkWidgets = []
}

const createHunkWidget = (hunk: HunkItem, lineNumber: number): monaco.editor.IContentWidget => {
  const domNode = document.createElement('div')
  domNode.className = 'monaco-hunk-action-pill'
  domNode.style.cssText =
    'display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:4px;background:#141522;border:1px solid rgba(75,85,99,0.5);box-shadow:0 4px 14px rgba(0,0,0,0.5);font-size:10px;font-family:system-ui,sans-serif;z-index:40;cursor:default;user-select:none;opacity:0.9;transition:opacity 0.15s ease;'
  domNode.onmouseenter = () => {
    domNode.style.opacity = '1'
  }
  domNode.onmouseleave = () => {
    domNode.style.opacity = '0.9'
  }

  const label = document.createElement('span')
  label.style.cssText = 'color:#a1a1aa;font-family:monospace;font-size:9px;font-weight:600;'
  let stat = ''
  if (hunk.addedCount > 0) stat += `+${hunk.addedCount} `
  if (hunk.deletedCount > 0) stat += `-${hunk.deletedCount}`
  label.textContent = `Hunk ${hunk.index + 1} (${stat.trim() || 'Mod'})`
  domNode.appendChild(label)

  const stageBtn = document.createElement('button')
  stageBtn.style.cssText =
    'display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:3px;background:rgba(16,185,129,0.2);color:#34d399;font-weight:600;font-size:10px;cursor:pointer;border:none;'
  stageBtn.innerHTML = '<span>✓</span><span>Stage Hunk</span>'
  stageBtn.title = 'Stage blok ini ke git index (Alt+S)'
  stageBtn.onclick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    emit('stage-hunk', hunk.change)
  }
  domNode.appendChild(stageBtn)

  const discardBtn = document.createElement('button')
  discardBtn.style.cssText =
    'display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:3px;background:rgba(239,68,68,0.2);color:#f87171;font-weight:600;font-size:10px;cursor:pointer;border:none;'
  discardBtn.innerHTML = '<span>↺</span><span>Discard</span>'
  discardBtn.title = 'Batalkan perubahan di blok ini (Alt+D)'
  discardBtn.onclick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    emit('discard-hunk', hunk.change)
  }
  domNode.appendChild(discardBtn)

  return {
    getId: () => `hunk-action-widget-${hunk.index}`,
    getDomNode: () => domNode,
    getPosition: () => ({
      position: { lineNumber, column: 1 },
      preference: [
        monaco.editor.ContentWidgetPositionPreference.ABOVE,
        monaco.editor.ContentWidgetPositionPreference.BELOW
      ]
    })
  }
}

onMounted(() => {
  if (!containerRef.value) return

  const language = getLanguageFromFilename(props.filename)
  lastEmittedModified = props.modifiedValue
  originalModel = monaco.editor.createModel(props.originalValue, language)
  modifiedModel = monaco.editor.createModel(props.modifiedValue, language)
  const initialTabSize = settings.value.editorTabSize || 2
  originalModel.updateOptions({ tabSize: initialTabSize })
  modifiedModel.updateOptions({ tabSize: initialTabSize })

  diffEditor = monaco.editor.createDiffEditor(containerRef.value, {
    theme: 'mytermin-dark',
    automaticLayout: false,
    fontSize: settings.value.editorFontSize || 13,
    fontFamily: '"JetBrains Mono", "Fira Code", Consolas, Menlo, monospace',
    fontLigatures: true,
    wordWrap: isWordWrap.value ? 'on' : 'off',
    renderSideBySide: props.renderSideBySide,
    readOnly: props.readonly,
    originalEditable: false,
    smoothScrolling: true,
    scrollBeyondLastLine: false,
    padding: { top: 8, bottom: 8 },
    diffCodeLens: true,
    renderIndicators: true,
    renderMarginRevertIcon: true,
    enableSplitViewResizing: true,
    ignoreTrimWhitespace: false,
    useInlineViewWhenSpaceIsLimited: false,
    fixedOverflowWidgets: true
  })

  diffEditor.setModel({
    original: originalModel,
    modified: modifiedModel
  })

  // Gunakan hasil diff native dari web worker Monaco alih-alih computeLineDiff sinkron
  updateDiffDisposable = diffEditor.onDidUpdateDiff(() => {
    syncFromMonacoLineChanges()
  })

  diffEditor.getModifiedEditor().focus()

  modifiedModel.onDidChangeContent(() => {
    if (modifiedModel && !modifiedModel.isDisposed()) {
      const val = modifiedModel.getValue()
      if (val !== lastEmittedModified) {
        lastEmittedModified = val
        emit('update:modifiedValue', val)
      }
    }
  })

  // Ctrl+S / Cmd+S save command on modified editor
  diffEditor.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    emit('save')
  })

  // Ctrl+/ Toggle Line Comment on modified editor
  diffEditor.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash, () => {
    diffEditor?.getModifiedEditor().getAction('editor.action.commentLine')?.run()
  })

  // Diff Review Shortcut Commands (Modified & Original Editor)
  const editors = [diffEditor.getModifiedEditor(), diffEditor.getOriginalEditor()]
  for (const ed of editors) {
    // Ctrl+Enter / Cmd+Enter: Approve & Next
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      emit('approve-and-next')
    })
    // Alt+A: Approve
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () => {
      emit('approve')
    })
    // Alt+R: Reject
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyR, () => {
      emit('reject')
    })
    // Alt+LeftArrow: Previous diff file
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => {
      emit('prev-diff')
    })
    // Alt+RightArrow: Next diff file
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => {
      emit('next-diff')
    })
    // Alt+S: Stage focused hunk
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyS, () => {
      emit('stage-focused-hunk')
    })
    // Alt+D: Discard focused hunk
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyD, () => {
      emit('discard-focused-hunk')
    })
    // Alt+[: Previous hunk
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketLeft, () => {
      emit('prev-hunk')
    })
    // Alt+]: Next hunk
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketRight, () => {
      emit('next-hunk')
    })
  }

  diffEditor.getModifiedEditor().onDidChangeCursorPosition((e) => {
    const line = e.position.lineNumber
    const foundIdx = currentHunks.findIndex(
      (h) => line >= h.startLineModified && line <= h.endLineModified
    )
    if (foundIdx >= 0) {
      emit('active-hunk-changed', foundIdx)
    }
  })

  resizeObserver = new ResizeObserver(() => {
    if (layoutRafId !== null) return
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = null
      diffEditor?.layout()
    })
  })
  resizeObserver.observe(containerRef.value)
})

watch(
  () => props.modifiedValue,
  (newVal) => {
    if (newVal === lastEmittedModified) return
    if (modifiedModel && !modifiedModel.isDisposed() && modifiedModel.getValue() !== newVal) {
      lastEmittedModified = newVal
      modifiedModel.setValue(newVal)
    }
  }
)

watch(
  () => props.originalValue,
  (newVal) => {
    if (originalModel && !originalModel.isDisposed() && originalModel.getValue() !== newVal) {
      originalModel.setValue(newVal)
    }
  }
)

watch(
  () => props.renderSideBySide,
  (val) => {
    diffEditor?.updateOptions({ renderSideBySide: val })
  }
)

watch(
  () => props.readonly,
  (val) => {
    diffEditor?.updateOptions({ readOnly: Boolean(val) })
    syncFromMonacoLineChanges()
  }
)

watch(
  () => [settings.value.editorFontSize, settings.value.editorTabSize, isWordWrap.value] as const,
  ([fontSize, tabSize, wrap]) => {
    diffEditor?.updateOptions({
      fontSize: fontSize || 13,
      wordWrap: wrap ? 'on' : 'off'
    })
    if (tabSize) {
      originalModel?.updateOptions({ tabSize })
      modifiedModel?.updateOptions({ tabSize })
    }
  }
)

watch(
  () => props.filename,
  (newFilename) => {
    const lang = getLanguageFromFilename(newFilename)
    if (originalModel && !originalModel.isDisposed()) monaco.editor.setModelLanguage(originalModel, lang)
    if (modifiedModel && !modifiedModel.isDisposed()) monaco.editor.setModelLanguage(modifiedModel, lang)
  }
)

onBeforeUnmount(() => {
  clearHunkWidgets()
  if (updateDiffDisposable) {
    updateDiffDisposable.dispose()
    updateDiffDisposable = null
  }
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
    layoutRafId = null
  }
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  // Reset model diffEditor sebelum dispose model agar Monaco tidak melempar error
  if (diffEditor) {
    try {
      diffEditor.setModel(null)
    } catch (_) {}
    diffEditor.dispose()
    diffEditor = null
  }
  if (originalModel && !originalModel.isDisposed()) {
    if (oldOriginalDecorationIds.length > 0) {
      originalModel.deltaDecorations(oldOriginalDecorationIds, [])
    }
    originalModel.dispose()
    originalModel = null
  }
  if (modifiedModel && !modifiedModel.isDisposed()) {
    if (oldModifiedDecorationIds.length > 0) {
      modifiedModel.deltaDecorations(oldModifiedDecorationIds, [])
    }
    modifiedModel.dispose()
    modifiedModel = null
  }
  oldOriginalDecorationIds = []
  oldModifiedDecorationIds = []
})

defineExpose({
  revealHunkLine: (line: number) => {
    const ed = diffEditor?.getModifiedEditor()
    if (ed) {
      ed.revealLineInCenter(line)
      ed.setPosition({ lineNumber: line, column: 1 })
      ed.focus()
    }
  },
  getCurrentHunks: () => currentHunks
})
</script>

<template>
  <div ref="containerRef" class="w-full h-full overflow-hidden" />
</template>
