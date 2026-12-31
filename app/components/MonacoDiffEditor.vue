<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from 'vue'
import * as monaco from 'monaco-editor'
import { ensureMonacoInitialized } from '~/utils/monacoInit'
import { DetailedLineRangeMapping, LineRange, RangeMapping } from '~/utils/diffComputer'
import type { HunkItem } from '~/utils/diffHunkManager'
import { getLanguageFromFilename } from '~/utils/monacoLanguage'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useEditorStore } from '~/composables/useEditorStore'

const MAX_HUNK_WIDGETS = 60
const LARGE_FILE_BYTES = 500_000
const LARGE_LINE_LENGTH = 5000

const isLargeFileContent = (content: string): boolean => {
  if (!content) return false
  if (content.length > LARGE_FILE_BYTES) return true
  let start = 0
  while (start < content.length) {
    const nl = content.indexOf('\n', start)
    const end = nl === -1 ? content.length : nl
    if (end - start > LARGE_LINE_LENGTH) return true
    if (nl === -1) break
    start = nl + 1
  }
  return false
}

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
let emitTimer: ReturnType<typeof setTimeout> | null = null
let updateDiffDisposable: monaco.IDisposable | null = null
let modifiedChangeDisposable: monaco.IDisposable | null = null
let cursorDisposable: monaco.IDisposable | null = null
let lastEmittedModified = props.modifiedValue
let isLargeFileMode = isLargeFileContent(props.originalValue) || isLargeFileContent(props.modifiedValue)
let isApplyingExternalUpdate = false

let oldOriginalDecorationIds: string[] = []
let oldModifiedDecorationIds: string[] = []
let activeHunkWidgets: monaco.editor.IContentWidget[] = []
let currentHunks: HunkItem[] = []
let lastHunkSignature = ''

const getSideEditorOptions = () => {
  const large = isLargeFileMode
  return {
    fontSize: settings.value.editorFontSize || 13,
    fontLigatures: !large,
    wordWrap: (large ? 'off' : (isWordWrap.value ? 'on' : 'off')) as 'on' | 'off',
    stickyScroll: { enabled: !large },
    minimap: { enabled: !large && settings.value.editorMinimap !== false },
    bracketPairColorization: { enabled: !large }
  }
}

const applyLargeFileAndSettings = () => {
  if (!diffEditor) return
  const opts = getSideEditorOptions()
  diffEditor.updateOptions({
    fontSize: opts.fontSize,
    wordWrap: opts.wordWrap,
    renderSideBySide: props.renderSideBySide,
    readOnly: props.readonly
  })
  diffEditor.getOriginalEditor().updateOptions(opts)
  diffEditor.getModifiedEditor().updateOptions(opts)
  const tabSize = settings.value.editorTabSize || 2
  originalModel?.updateOptions({ tabSize })
  modifiedModel?.updateOptions({ tabSize })
}

const flushPendingEmit = () => {
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  if (props.readonly || !modifiedModel || modifiedModel.isDisposed()) return
  const val = modifiedModel.getValue()
  if (val !== lastEmittedModified) {
    lastEmittedModified = val
    emit('update:modifiedValue', val)
  }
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

const clearHunkWidgets = () => {
  if (!diffEditor) {
    activeHunkWidgets = []
    return
  }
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

const resetHunkState = () => {
  clearHunkWidgets()
  currentHunks = []
  lastHunkSignature = ''
  if (originalModel && !originalModel.isDisposed() && oldOriginalDecorationIds.length > 0) {
    oldOriginalDecorationIds = originalModel.deltaDecorations(oldOriginalDecorationIds, [])
  }
  if (modifiedModel && !modifiedModel.isDisposed() && oldModifiedDecorationIds.length > 0) {
    oldModifiedDecorationIds = modifiedModel.deltaDecorations(oldModifiedDecorationIds, [])
  }
  emit('hunks-updated', [])
}

const createHunkWidget = (hunk: HunkItem, lineNumber: number): monaco.editor.IContentWidget => {
  const domNode = document.createElement('div')
  domNode.className = 'monaco-hunk-action-bar'
  domNode.style.cssText =
    'display:inline-flex;align-items:center;gap:1px;padding:1px 2px;border-radius:4px;background:rgba(24,25,36,0.96);border:1px solid rgba(148,163,184,0.22);box-shadow:0 2px 8px rgba(0,0,0,0.35);font-size:11px;font-family:system-ui,-apple-system,sans-serif;line-height:1;z-index:40;cursor:default;user-select:none;backdrop-filter:blur(4px);'

  const makeDivider = () => {
    const div = document.createElement('span')
    div.style.cssText = 'display:inline-block;width:1px;height:12px;background:rgba(148,163,184,0.2);margin:0 1px;flex-shrink:0;'
    return div
  }

  if (hunk.addedCount > 0 || hunk.deletedCount > 0) {
    const stats = document.createElement('span')
    stats.style.cssText = 'display:inline-flex;align-items:center;gap:3px;padding:0 5px 0 4px;font-family:monospace;font-size:10px;opacity:0.75;font-variant-numeric:tabular-nums;'
    if (hunk.addedCount > 0) {
      const addSpan = document.createElement('span')
      addSpan.style.color = '#34d399'
      addSpan.textContent = `+${hunk.addedCount}`
      stats.appendChild(addSpan)
    }
    if (hunk.deletedCount > 0) {
      const delSpan = document.createElement('span')
      delSpan.style.color = '#fb7185'
      delSpan.textContent = `-${hunk.deletedCount}`
      stats.appendChild(delSpan)
    }
    domNode.appendChild(stats)
    domNode.appendChild(makeDivider())
  }

  const baseBtnStyle =
    'display:inline-flex;align-items:center;gap:3px;padding:2px 6px;border-radius:3px;background:transparent;font-weight:500;font-size:10.5px;line-height:1.2;cursor:pointer;border:none;transition:background-color 0.12s ease;'

  const approveBtn = document.createElement('button')
  approveBtn.type = 'button'
  approveBtn.style.cssText = `${baseBtnStyle}color:#34d399;`
  approveBtn.innerHTML =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg><span>Approve</span>'
  approveBtn.title = 'Approve hunk ini (Stage • Alt+S)'
  approveBtn.onmouseenter = () => {
    approveBtn.style.backgroundColor = 'rgba(16,185,129,0.16)'
  }
  approveBtn.onmouseleave = () => {
    approveBtn.style.backgroundColor = 'transparent'
  }
  approveBtn.onclick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    if (props.readonly) return
    emit('stage-hunk', hunk.change)
  }
  domNode.appendChild(approveBtn)

  domNode.appendChild(makeDivider())

  const rejectBtn = document.createElement('button')
  rejectBtn.type = 'button'
  rejectBtn.style.cssText = `${baseBtnStyle}color:#fb7185;`
  rejectBtn.innerHTML =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg><span>Reject</span>'
  rejectBtn.title = 'Reject hunk ini (Discard • Alt+D)'
  rejectBtn.onmouseenter = () => {
    rejectBtn.style.backgroundColor = 'rgba(244,63,94,0.16)'
  }
  rejectBtn.onmouseleave = () => {
    rejectBtn.style.backgroundColor = 'transparent'
  }
  rejectBtn.onclick = (e) => {
    e.stopPropagation()
    e.preventDefault()
    if (props.readonly) return
    emit('discard-hunk', hunk.change)
  }
  domNode.appendChild(rejectBtn)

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

const syncFromMonacoLineChanges = () => {
  if (!diffEditor || !originalModel || !modifiedModel || originalModel.isDisposed() || modifiedModel.isDisposed()) return

  const lineChanges = diffEditor.getLineChanges() || []
  const signature = `${props.readonly ? 'R' : 'W'}|${lineChanges
    .map(lc => `${lc.originalStartLineNumber}:${lc.originalEndLineNumber}:${lc.modifiedStartLineNumber}:${lc.modifiedEndLineNumber}`)
    .join(',')}`
  const signatureChanged = signature !== lastHunkSignature
  lastHunkSignature = signature

  const originalDecorations: monaco.editor.IModelDeltaDecoration[] = []
  const modifiedDecorations: monaco.editor.IModelDeltaDecoration[] = []
  const hunksList: HunkItem[] = []
  const shouldRebuildWidgets = !props.readonly && signatureChanged

  if (props.readonly || signatureChanged) {
    clearHunkWidgets()
  }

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
          ...(props.readonly
            ? {}
            : {
                overviewRuler: {
                  color: '#ef4444',
                  position: monaco.editor.OverviewRulerLane.Left
                }
              })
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
          ...(props.readonly
            ? {}
            : {
                overviewRuler: {
                  color: '#10b981',
                  position: monaco.editor.OverviewRulerLane.Right
                }
              })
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

    // Cap floating DOM content widgets to prevent thrashing on huge diffs
    if (shouldRebuildWidgets && diffEditor && activeHunkWidgets.length < MAX_HUNK_WIDGETS) {
      const maxModLines = Math.max(1, modifiedModel!.getLineCount())
      const widgetLine = Math.min(Math.max(1, modStart), maxModLines)
      const widget = createHunkWidget(hunk, widgetLine)
      diffEditor.getModifiedEditor().addContentWidget(widget)
      activeHunkWidgets.push(widget)
    }
  })

  if (signatureChanged) {
    oldOriginalDecorationIds = originalModel.deltaDecorations(oldOriginalDecorationIds, originalDecorations)
    oldModifiedDecorationIds = modifiedModel.deltaDecorations(oldModifiedDecorationIds, modifiedDecorations)
  }

  currentHunks = hunksList
  emit('hunks-updated', hunksList)
}

onMounted(() => {
  if (!containerRef.value) return
  ensureMonacoInitialized()
  if (typeof window !== 'undefined') {
    ;(window as any).__MYTERMIN_MONACO_READY__ = true
  }

  const language = getLanguageFromFilename(props.filename)
  lastEmittedModified = props.modifiedValue
  isLargeFileMode = isLargeFileContent(props.originalValue) || isLargeFileContent(props.modifiedValue)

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
    fontLigatures: !isLargeFileMode,
    wordWrap: isLargeFileMode ? 'off' : (isWordWrap.value ? 'on' : 'off'),
    stickyScroll: { enabled: !isLargeFileMode },
    minimap: { enabled: !isLargeFileMode && settings.value.editorMinimap !== false },
    bracketPairColorization: { enabled: !isLargeFileMode },
    renderSideBySide: props.renderSideBySide,
    readOnly: props.readonly,
    originalEditable: false,
    smoothScrolling: true,
    scrollBeyondLastLine: false,
    padding: { top: 8, bottom: 8 },
    diffCodeLens: !isLargeFileMode,
    renderIndicators: true,
    renderMarginRevertIcon: !props.readonly,
    enableSplitViewResizing: true,
    ignoreTrimWhitespace: false,
    useInlineViewWhenSpaceIsLimited: false,
    fixedOverflowWidgets: true
  })

  diffEditor.setModel({
    original: originalModel,
    modified: modifiedModel
  })

  updateDiffDisposable = diffEditor.onDidUpdateDiff(() => {
    syncFromMonacoLineChanges()
  })

  diffEditor.getModifiedEditor().focus()

  modifiedChangeDisposable = modifiedModel.onDidChangeContent(() => {
    if (isApplyingExternalUpdate || props.readonly) return
    const delay = isLargeFileMode ? 150 : 50
    if (emitTimer) clearTimeout(emitTimer)
    emitTimer = setTimeout(() => {
      emitTimer = null
      if (!modifiedModel || modifiedModel.isDisposed()) return
      const val = modifiedModel.getValue()
      if (val !== lastEmittedModified) {
        lastEmittedModified = val
        emit('update:modifiedValue', val)
      }
    }, delay)
  })

  // Ctrl+S / Cmd+S save command on modified editor
  diffEditor.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    if (props.readonly) return
    flushPendingEmit()
    emit('save')
  })

  // Ctrl+/ Toggle Line Comment on modified editor
  diffEditor.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash, () => {
    if (props.readonly) return
    diffEditor?.getModifiedEditor().getAction('editor.action.commentLine')?.run()
  })

  const editors = [diffEditor.getModifiedEditor(), diffEditor.getOriginalEditor()]
  for (const ed of editors) {
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      if (props.readonly) return
      flushPendingEmit()
      emit('approve-and-next')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () => {
      if (props.readonly) return
      flushPendingEmit()
      emit('approve')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyR, () => {
      if (props.readonly) return
      emit('reject')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => {
      emit('prev-diff')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => {
      emit('next-diff')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyS, () => {
      if (props.readonly) return
      flushPendingEmit()
      emit('stage-focused-hunk')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyD, () => {
      if (props.readonly) return
      flushPendingEmit()
      emit('discard-focused-hunk')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketLeft, () => {
      emit('prev-hunk')
    })
    ed.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.BracketRight, () => {
      emit('next-hunk')
    })
  }

  cursorDisposable = diffEditor.getModifiedEditor().onDidChangeCursorPosition((e) => {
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
  () => [props.filename, props.originalValue, props.modifiedValue] as const,
  ([newFilename, newOrig, newMod], [oldFilename]) => {
    const filenameChanged = newFilename !== oldFilename
    if (filenameChanged) {
      if (emitTimer) {
        clearTimeout(emitTimer)
        emitTimer = null
      }
      resetHunkState()
      const lang = getLanguageFromFilename(newFilename)
      if (originalModel && !originalModel.isDisposed() && originalModel.getLanguageId() !== lang) {
        monaco.editor.setModelLanguage(originalModel, lang)
      }
      if (modifiedModel && !modifiedModel.isDisposed() && modifiedModel.getLanguageId() !== lang) {
        monaco.editor.setModelLanguage(modifiedModel, lang)
      }
    }

    let needsOptionsCheck = filenameChanged
    if (originalModel && !originalModel.isDisposed() && originalModel.getValue() !== newOrig) {
      originalModel.setValue(newOrig)
      needsOptionsCheck = true
    }

    if (filenameChanged || newMod !== lastEmittedModified) {
      if (emitTimer) {
        clearTimeout(emitTimer)
        emitTimer = null
      }
      if (modifiedModel && !modifiedModel.isDisposed()) {
        lastEmittedModified = newMod
        if (modifiedModel.getValue() !== newMod) {
          isApplyingExternalUpdate = true
          try {
            modifiedModel.setValue(newMod)
          } finally {
            isApplyingExternalUpdate = false
          }
          needsOptionsCheck = true
        }
      }
    }

    if (needsOptionsCheck) {
      const nextLarge = isLargeFileContent(newOrig) || isLargeFileContent(newMod)
      if (nextLarge !== isLargeFileMode) {
        isLargeFileMode = nextLarge
        applyLargeFileAndSettings()
      }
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
    diffEditor?.updateOptions({ readOnly: Boolean(val), renderMarginRevertIcon: !val })
    syncFromMonacoLineChanges()
  }
)

watch(
  () => [settings.value.editorFontSize, settings.value.editorTabSize, settings.value.editorMinimap, isWordWrap.value] as const,
  () => {
    applyLargeFileAndSettings()
  }
)

onBeforeUnmount(() => {
  flushPendingEmit()
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  clearHunkWidgets()
  if (cursorDisposable) {
    cursorDisposable.dispose()
    cursorDisposable = null
  }
  if (modifiedChangeDisposable) {
    modifiedChangeDisposable.dispose()
    modifiedChangeDisposable = null
  }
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
  if (diffEditor) {
    try {
      diffEditor.setModel(null)
    } catch {}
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
  currentHunks = []
  lastHunkSignature = ''
})

defineExpose({
  flushContent: flushPendingEmit,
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
