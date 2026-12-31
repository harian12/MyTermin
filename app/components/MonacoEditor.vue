<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import * as monaco from 'monaco-editor'
import { ensureMonacoInitialized } from '~/utils/monacoInit'
import { useEditorStore } from '~/composables/useEditorStore'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { registerUniversalDefinitionProvider, setGlobalFileOpener } from '~/utils/monacoDefinitionProvider'
import {
  saveMonacoViewState,
  getMonacoViewState,
  patchMonacoTextModelService,
  toMonacoUri,
  unmarkPeekedModel
} from '~/utils/monacoModelManager'
import { getLanguageFromFilename } from '~/utils/monacoLanguage'
import { syncTsConfig, resolveFileImports } from '~/utils/monacoTypeScriptManager'

// Track which editor instance currently owns focus per shared model URI
// so split-pane views of the same file don't emit duplicate updates or reset auto-save timers.
const activeModelEditor = new Map<string, monaco.editor.IStandaloneCodeEditor>()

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

interface Props {
  modelValue: string
  filename: string
  filePath?: string
  readonly?: boolean
  wordWrap?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  readonly: false,
  wordWrap: true
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'save'): void
  (e: 'format'): void
  (e: 'toggle-word-wrap'): void
  (e: 'blur'): void
  (e: 'run'): void
  (e: 'restart-ts'): void
  (e: 'send-context', selection?: { startLine: number; endLine: number }): void
}>()

const { targetNavigatePosition, editorCursorPos, openFileAtPosition, isPathDirtyInAnyWorkstation } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { settings } = useSettingsStore()

const containerRef = ref<HTMLDivElement | null>(null)
let editor: monaco.editor.IStandaloneCodeEditor | null = null
let resizeObserver: ResizeObserver | null = null
let layoutRafId: number | null = null
let emitTimer: ReturnType<typeof setTimeout> | null = null
let currentModelUri = ''
let lastEmittedValue = props.modelValue
let isLargeFileMode = isLargeFileContent(props.modelValue)
let isApplyingExternalUpdate = false

const normalizePathEq = (a?: string, b?: string): boolean => {
  if (!a || !b) return false
  return a.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === b.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

const applyTargetNavigation = (pos: { line: number; col: number; filePath?: string; timestamp: number } | null) => {
  if (!pos || !editor) return
  const thisPath = props.filePath || props.filename
  if (pos.filePath && !normalizePathEq(pos.filePath, thisPath)) return
  editor.revealLineInCenter(pos.line)
  editor.setPosition({ lineNumber: pos.line, column: pos.col })
  editor.focus()
  targetNavigatePosition.value = null
}

const getEditorOptions = () => {
  const large = isLargeFileMode
  return {
    fontSize: settings.value.editorFontSize || 13,
    fontLigatures: !large,
    wordWrap: (large ? 'off' : (props.wordWrap ? 'on' : 'off')) as 'on' | 'off',
    stickyScroll: { enabled: !large, maxLineCount: 5 },
    minimap: {
      enabled: !large && settings.value.editorMinimap !== false,
      maxColumn: 80,
      scale: 1
    },
    renderWhitespace: settings.value.editorRenderWhitespace || 'selection',
    guides: {
      indentation: settings.value.editorRenderIndentGuides !== false,
      highlightActiveIndentation: !large
    },
    bracketPairColorization: {
      enabled: !large
    },
    readOnly: props.readonly || false
  }
}

const applyModelTabSize = (model: monaco.editor.ITextModel | null) => {
  if (!model || model.isDisposed()) return
  model.updateOptions({ tabSize: settings.value.editorTabSize || 2 })
}

const flushPendingEmit = () => {
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  if (!editor || props.readonly) return
  const model = editor.getModel()
  if (!model || model.isDisposed()) return
  if (currentModelUri) {
    const owner = activeModelEditor.get(currentModelUri)
    if (owner && owner !== editor) return
  }
  const val = model.getValue()
  if (val !== lastEmittedValue) {
    lastEmittedValue = val
    emit('update:modelValue', val)
  }
}

const applyValueToModel = (model: monaco.editor.ITextModel, newVal: string) => {
  if (model.isDisposed() || model.getValue() === newVal) return
  isApplyingExternalUpdate = true
  try {
    if (newVal.length > LARGE_FILE_BYTES || model.getValueLength() > LARGE_FILE_BYTES) {
      model.setValue(newVal)
    } else {
      model.pushEditOperations(
        [],
        [{ range: model.getFullModelRange(), text: newVal }],
        () => null
      )
    }
  } finally {
    isApplyingExternalUpdate = false
  }
}

onMounted(() => {
  if (!containerRef.value) return
  ensureMonacoInitialized()
  if (typeof window !== 'undefined') {
    ;(window as any).__MYTERMIN_MONACO_READY__ = true
  }

  setGlobalFileOpener((filePath, line, col) => {
    openFileAtPosition(filePath, line, col)
  })
  registerUniversalDefinitionProvider(() => activeWorkstation.value?.folderPath)

  const resolvedPath = props.filePath || props.filename
  const language = getLanguageFromFilename(props.filename)
  const uri = toMonacoUri(resolvedPath)
  currentModelUri = uri.toString()
  lastEmittedValue = props.modelValue
  isLargeFileMode = isLargeFileContent(props.modelValue)
  unmarkPeekedModel(resolvedPath)

  let model = monaco.editor.getModel(uri)
  if (!model || model.isDisposed()) {
    model = monaco.editor.createModel(props.modelValue, language, uri)
  } else {
    if (model.getValue() !== props.modelValue && !isPathDirtyInAnyWorkstation(resolvedPath)) {
      applyValueToModel(model, props.modelValue)
    }
    if (model.getLanguageId() !== language) {
      monaco.editor.setModelLanguage(model, language)
    }
  }
  applyModelTabSize(model)

  editor = monaco.editor.create(containerRef.value, {
    model,
    theme: 'mytermin-dark',
    automaticLayout: false,
    fontFamily: '"JetBrains Mono", "Fira Code", Consolas, Menlo, monospace',
    lineNumbers: 'on',
    fixedOverflowWidgets: true,
    scrollBeyondLastLine: false,
    multiCursorModifier: 'alt',
    cursorBlinking: 'smooth',
    smoothScrolling: true,
    padding: { top: 8, bottom: 8 },
    ...getEditorOptions()
  })

  patchMonacoTextModelService(editor)

  editor.onDidFocusEditorWidget(() => {
    if (editor && currentModelUri) {
      activeModelEditor.set(currentModelUri, editor)
    }
  })

  editor.onDidChangeModelContent((e) => {
    if (!editor || isApplyingExternalUpdate || e.isFlush || props.readonly) return
    if (currentModelUri) {
      const owner = activeModelEditor.get(currentModelUri)
      if (owner && owner !== editor) return
    }
    const delay = isLargeFileMode ? 150 : 50
    if (emitTimer) clearTimeout(emitTimer)
    emitTimer = setTimeout(() => {
      emitTimer = null
      if (!editor) return
      const m = editor.getModel()
      if (!m || m.isDisposed()) return
      const val = m.getValue()
      if (val !== lastEmittedValue) {
        lastEmittedValue = val
        const nowLarge = val.length > LARGE_FILE_BYTES
        if (nowLarge !== isLargeFileMode && nowLarge) {
          isLargeFileMode = true
          editor.updateOptions(getEditorOptions())
        }
        emit('update:modelValue', val)
      }
    }, delay)
  })

  editor.onDidChangeCursorPosition((e) => {
    if (editorCursorPos) {
      const prev = editorCursorPos.value
      if (prev.line !== e.position.lineNumber || prev.column !== e.position.column) {
        editorCursorPos.value = {
          line: e.position.lineNumber,
          column: e.position.column
        }
      }
    }
  })

  editor.onDidBlurEditorText(() => {
    flushPendingEmit()
    emit('blur')
  })

  // Multi-Cursor shortcuts
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD, () => {
    editor?.getAction('editor.action.addSelectionToNextFindMatch')?.run()
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.UpArrow, () => {
    editor?.getAction('editor.action.insertCursorAbove')?.run()
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.DownArrow, () => {
    editor?.getAction('editor.action.insertCursorBelow')?.run()
  })
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyI, () => {
    editor?.getAction('editor.action.insertCursorAtEndOfEachLineSelected')?.run()
  })
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyC, () => {
    editor?.trigger('keyboard', 'editor.action.toggleColumnSelection', null)
  })

  // Editor action commands
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    flushPendingEmit()
    emit('save')
  })
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
    flushPendingEmit()
    emit('format')
  })
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
    emit('toggle-word-wrap')
  })
  editor.addCommand(monaco.KeyCode.F5, () => {
    flushPendingEmit()
    emit('run')
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyF, () => {
    editor?.getAction('actions.find')?.run()
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyH, () => {
    editor?.getAction('editor.action.startFindReplaceAction')?.run()
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash, () => {
    editor?.getAction('editor.action.commentLine')?.run()
  })
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () => {
    editor?.getAction('editor.action.blockComment')?.run()
  })
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyT, () => {
    flushPendingEmit()
    emit('restart-ts')
  })

  // Vibe coding helper: send @path:line or @path:start-end to active AI Agent CLI terminal
  editor.addAction({
    id: 'mytermin.sendContextToTerminal',
    label: 'Kirim @path:baris ke Terminal Aktif (AI CLI)',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyL],
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.5,
    run: (ed) => {
      const sel = ed.getSelection()
      if (sel) {
        emit('send-context', { startLine: sel.startLineNumber, endLine: sel.endLineNumber })
      } else {
        emit('send-context')
      }
    }
  })

  resizeObserver = new ResizeObserver(() => {
    if (layoutRafId !== null) return
    layoutRafId = requestAnimationFrame(() => {
      layoutRafId = null
      editor?.layout()
    })
  })
  resizeObserver.observe(containerRef.value)

  if (targetNavigatePosition.value) {
    applyTargetNavigation(targetNavigatePosition.value)
  }

  if (!isLargeFileMode && (language === 'typescript' || language === 'javascript')) {
    syncTsConfig(activeWorkstation.value?.folderPath).catch(() => {})
    resolveFileImports(resolvedPath, props.modelValue, activeWorkstation.value?.folderPath).catch(() => {})
  }
})

const syncEditorModel = (newPath: string | undefined, newFilename: string | undefined, newVal: string) => {
  if (!editor) return
  const resolvedPath = newPath || newFilename || ''
  if (!resolvedPath) return

  const targetUri = toMonacoUri(resolvedPath)
  const targetUriStr = targetUri.toString()

  // 1. Berpindah file: flush pending emit untuk model lama, simpan viewState, lalu switch model
  if (currentModelUri !== targetUriStr) {
    flushPendingEmit()

    const prevModel = editor.getModel()
    if (currentModelUri && prevModel && !prevModel.isDisposed()) {
      saveMonacoViewState(currentModelUri, editor.saveViewState())
    }
    if (currentModelUri && activeModelEditor.get(currentModelUri) === editor) {
      activeModelEditor.delete(currentModelUri)
    }

    const language = getLanguageFromFilename(newFilename || '')
    isLargeFileMode = isLargeFileContent(newVal)
    unmarkPeekedModel(resolvedPath)

    let model = monaco.editor.getModel(targetUri)
    if (!model || model.isDisposed()) {
      model = monaco.editor.createModel(newVal, language, targetUri)
    } else {
      if (model.getValue() !== newVal && !isPathDirtyInAnyWorkstation(resolvedPath)) {
        applyValueToModel(model, newVal)
      }
      if (model.getLanguageId() !== language) {
        monaco.editor.setModelLanguage(model, language)
      }
    }
    applyModelTabSize(model)

    lastEmittedValue = model.getValue()
    editor.setModel(model)
    editor.updateOptions(getEditorOptions())
    currentModelUri = targetUriStr
    if (editor.hasWidgetFocus()) {
      activeModelEditor.set(targetUriStr, editor)
    }

    const savedViewState = getMonacoViewState(targetUriStr)
    if (savedViewState) {
      editor.restoreViewState(savedViewState)
    }

    if (targetNavigatePosition.value) {
      applyTargetNavigation(targetNavigatePosition.value)
    }

    if (!isLargeFileMode && (language === 'typescript' || language === 'javascript')) {
      syncTsConfig(activeWorkstation.value?.folderPath).catch(() => {})
      resolveFileImports(resolvedPath, newVal, activeWorkstation.value?.folderPath).catch(() => {})
    }
    return
  }

  // 2. File sama, tapi konten berubah dari luar (format prettier, revert git, dll.)
  if (newVal === lastEmittedValue) return
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  const currentModel = editor.getModel()
  if (currentModel && !currentModel.isDisposed()) {
    lastEmittedValue = newVal
    if (currentModel.getValue() !== newVal) {
      const nextLarge = isLargeFileContent(newVal)
      if (nextLarge !== isLargeFileMode) {
        isLargeFileMode = nextLarge
        editor.updateOptions(getEditorOptions())
      }
      const pos = editor.getPosition()
      applyValueToModel(currentModel, newVal)
      if (pos) editor.setPosition(pos)
    }
  }
}

watch(
  () => [props.filePath, props.filename, props.modelValue] as const,
  ([newPath, newFilename, newVal]) => {
    syncEditorModel(newPath, newFilename, newVal)
  }
)

watch(
  () => props.readonly,
  (val) => {
    editor?.updateOptions({ readOnly: Boolean(val) })
  }
)

watch(
  () => props.wordWrap,
  () => {
    editor?.updateOptions(getEditorOptions())
  }
)

watch(
  () => targetNavigatePosition.value,
  (pos) => {
    if (pos && editor) {
      nextTick(() => {
        applyTargetNavigation(pos)
      })
    }
  }
)

watch(
  () => [
    settings.value.editorFontSize,
    settings.value.editorTabSize,
    settings.value.editorMinimap,
    settings.value.editorRenderWhitespace,
    settings.value.editorRenderIndentGuides
  ],
  () => {
    if (!editor) return
    editor.updateOptions(getEditorOptions())
    applyModelTabSize(editor.getModel())
  }
)

onBeforeUnmount(() => {
  flushPendingEmit()
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
    layoutRafId = null
  }
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
  }
  if (currentModelUri && activeModelEditor.get(currentModelUri) === editor) {
    activeModelEditor.delete(currentModelUri)
  }
  if (editor) {
    const model = editor.getModel()
    if (currentModelUri && model && !model.isDisposed()) {
      saveMonacoViewState(currentModelUri, editor.saveViewState())
    }
    editor.dispose()
    editor = null
  }
})

defineExpose({
  getEditor: () => editor,
  flushContent: flushPendingEmit,
  format: () => {
    editor?.getAction('editor.action.formatDocument')?.run()
  },
  find: () => {
    editor?.getAction('actions.find')?.run()
  },
  replace: () => {
    editor?.getAction('editor.action.startFindReplaceAction')?.run()
  }
})
</script>

<template>
  <div ref="containerRef" class="w-full h-full overflow-hidden" />
</template>

<style>
.monaco-editor .decorationsOverviewRuler {
  display: none !important;
}
</style>
