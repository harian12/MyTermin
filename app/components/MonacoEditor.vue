<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import * as monaco from 'monaco-editor'
import { useEditorStore } from '~/composables/useEditorStore'
import { useSettingsStore } from '~/composables/useSettingsStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { registerUniversalDefinitionProvider, setGlobalFileOpener } from '~/utils/monacoDefinitionProvider'
import { saveMonacoViewState, getMonacoViewState, patchMonacoTextModelService, toMonacoUri } from '~/utils/monacoModelManager'
import { syncTsConfig, resolveFileImports } from '~/utils/monacoTypeScriptManager'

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
}>()

const { targetNavigatePosition, editorCursorPos, openFileAtPosition } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { settings } = useSettingsStore()

const containerRef = ref<HTMLDivElement | null>(null)
let editor: monaco.editor.IStandaloneCodeEditor | null = null
let resizeObserver: ResizeObserver | null = null
let layoutRafId: number | null = null
let currentModelUri = ''
let lastEmittedValue = props.modelValue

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

const getLanguageFromFilename = (filename: string): string => {
  if (!filename) return 'plaintext'
  const lowerName = filename.toLowerCase()

  if (lowerName === 'dockerfile' || lowerName.endsWith('/dockerfile') || lowerName.endsWith('\\dockerfile')) return 'dockerfile'
  if (lowerName.endsWith('.env')) return 'ini'
  if (lowerName.endsWith('.gitignore')) return 'shell'

  const ext = filename.split('.').pop()?.toLowerCase() || ''
  const dotExt = `.${ext}`

  // Monaco registry lookup untuk 80+ bahasa pemrograman
  if (typeof monaco !== 'undefined' && monaco.languages?.getLanguages) {
    const langs = monaco.languages.getLanguages()
    const matched = langs.find(l =>
      l.extensions?.includes(dotExt) ||
      l.filenames?.includes(filename) ||
      l.filenames?.includes(lowerName)
    )
    if (matched) return matched.id
  }

  const fallbackMap: Record<string, string> = {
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
  return fallbackMap[ext] || 'plaintext'
}

onMounted(() => {
  if (!containerRef.value) return

  setGlobalFileOpener((filePath, line, col) => {
    openFileAtPosition(filePath, line, col)
  })
  registerUniversalDefinitionProvider(() => activeWorkstation.value?.folderPath)

  const resolvedPath = props.filePath || props.filename
  const language = getLanguageFromFilename(props.filename)
  const uri = toMonacoUri(resolvedPath)
  currentModelUri = uri.toString()
  lastEmittedValue = props.modelValue

  let model = monaco.editor.getModel(uri)
  if (!model) {
    model = monaco.editor.createModel(props.modelValue, language, uri)
  } else {
    if (model.getValue() !== props.modelValue) {
      model.setValue(props.modelValue)
    }
    monaco.editor.setModelLanguage(model, language)
  }

  editor = monaco.editor.create(containerRef.value, {
    model,
    theme: 'mytermin-dark',
    automaticLayout: false,
    fontSize: settings.value.editorFontSize || 13,
    fontFamily: '"JetBrains Mono", "Fira Code", Consolas, Menlo, monospace',
    fontLigatures: true,
    lineNumbers: 'on',
    wordWrap: props.wordWrap ? 'on' : 'off',
    stickyScroll: { enabled: true, maxLineCount: 5 },
    fixedOverflowWidgets: true,
    minimap: {
      enabled: settings.value.editorMinimap !== false,
      maxColumn: 80,
      scale: 1
    },
    scrollBeyondLastLine: false,
    tabSize: settings.value.editorTabSize || 2,
    renderWhitespace: settings.value.editorRenderWhitespace || 'selection',
    guides: {
      indentation: settings.value.editorRenderIndentGuides !== false,
      highlightActiveIndentation: true
    },
    multiCursorModifier: 'alt',
    readOnly: props.readonly || false,
    bracketPairColorization: {
      enabled: true
    },
    cursorBlinking: 'smooth',
    smoothScrolling: true,
    padding: {
      top: 8,
      bottom: 8
    }
  })

  patchMonacoTextModelService(editor)

  editor.onDidChangeModelContent(() => {
    if (!editor) return
    const val = editor.getValue()
    if (val !== lastEmittedValue) {
      lastEmittedValue = val
      emit('update:modelValue', val)
    }
  })

  editor.onDidChangeCursorPosition((e) => {
    if (editorCursorPos) {
      editorCursorPos.value = {
        line: e.position.lineNumber,
        column: e.position.column
      }
    }
  })

  editor.onDidBlurEditorText(() => {
    emit('blur')
  })

  // Multi-Cursor: Ctrl+D Add Selection to Next Find Match
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyD, () => {
    editor?.getAction('editor.action.addSelectionToNextFindMatch')?.run()
  })

  // Multi-Cursor: Ctrl+Alt+Up Insert Cursor Above
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.UpArrow, () => {
    editor?.getAction('editor.action.insertCursorAbove')?.run()
  })

  // Multi-Cursor: Ctrl+Alt+Down Insert Cursor Below
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.DownArrow, () => {
    editor?.getAction('editor.action.insertCursorBelow')?.run()
  })

  // Multi-Cursor: Shift+Alt+I Add Cursors to Ends of Selected Lines
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyI, () => {
    editor?.getAction('editor.action.insertCursorAtEndOfEachLineSelected')?.run()
  })

  // Multi-Cursor: Shift+Alt+C Toggle Column Selection Mode
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyC, () => {
    editor?.trigger('keyboard', 'editor.action.toggleColumnSelection', null)
  })

  // Ctrl+S / Cmd+S save command
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    emit('save')
  })

  // Shift+Alt+F format command
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
    emit('format')
  })

  // Alt+Z toggle word wrap
  editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
    emit('toggle-word-wrap')
  })

  // F5 run active file
  editor.addCommand(monaco.KeyCode.F5, () => {
    emit('run')
  })

  // Ctrl+F / Cmd+F find
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyF, () => {
    editor?.getAction('actions.find')?.run()
  })

  // Ctrl+H / Cmd+H replace
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyH, () => {
    editor?.getAction('editor.action.startFindReplaceAction')?.run()
  })

  // Ctrl+/ Toggle Line Comment
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Slash, () => {
    editor?.getAction('editor.action.commentLine')?.run()
  })

  // Shift+Alt+A Toggle Block Comment
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () => {
    editor?.getAction('editor.action.blockComment')?.run()
  })

  // Ctrl+Alt+T / Cmd+Alt+T Restart TypeScript Server & Sync tsconfig
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyT, () => {
    emit('restart-ts')
  })

  // Auto resize observer (rAF-throttled agar drag divider tidak memicu layout sync berlebihan)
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

  if (language === 'typescript' || language === 'javascript') {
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

  // 1. Berpindah file (tab ditutup/diganti/dibuka): switch model langsung tanpa re-parse model lama
  if (currentModelUri !== targetUriStr) {
    const prevModel = editor.getModel()
    if (currentModelUri && prevModel && !prevModel.isDisposed()) {
      saveMonacoViewState(currentModelUri, editor.saveViewState())
    }

    const language = getLanguageFromFilename(newFilename || '')
    let model = monaco.editor.getModel(targetUri)
    if (!model || model.isDisposed()) {
      model = monaco.editor.createModel(newVal, language, targetUri)
    } else {
      if (model.getValue() !== newVal) {
        model.setValue(newVal)
      }
      monaco.editor.setModelLanguage(model, language)
    }

    lastEmittedValue = newVal
    editor.setModel(model)
    currentModelUri = targetUriStr

    const savedViewState = getMonacoViewState(targetUriStr)
    if (savedViewState) {
      editor.restoreViewState(savedViewState)
    }

    if (targetNavigatePosition.value) {
      applyTargetNavigation(targetNavigatePosition.value)
    }

    if (language === 'typescript' || language === 'javascript') {
      syncTsConfig(activeWorkstation.value?.folderPath).catch(() => {})
      resolveFileImports(resolvedPath, newVal, activeWorkstation.value?.folderPath).catch(() => {})
    }
    return
  }

  // 2. File sama, tapi konten berubah dari luar (format prettier, revert git, dll.)
  if (newVal === lastEmittedValue) return
  const currentModel = editor.getModel()
  if (currentModel && !currentModel.isDisposed() && currentModel.getValue() !== newVal) {
    lastEmittedValue = newVal
    const pos = editor.getPosition()
    editor.setValue(newVal)
    if (pos) editor.setPosition(pos)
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
  (newWrap) => {
    editor?.updateOptions({ wordWrap: newWrap ? 'on' : 'off' })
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
  ([fontSize, tabSize, minimap, whitespace, indentGuides]) => {
    editor?.updateOptions({
      fontSize: (fontSize as number) || 13,
      tabSize: (tabSize as number) || 2,
      minimap: { enabled: minimap !== false },
      renderWhitespace: (whitespace as any) || 'selection',
      guides: {
        indentation: indentGuides !== false,
        highlightActiveIndentation: true
      }
    })
  }
)

onBeforeUnmount(() => {
  if (layoutRafId !== null) {
    cancelAnimationFrame(layoutRafId)
    layoutRafId = null
  }
  if (resizeObserver) {
    resizeObserver.disconnect()
    resizeObserver = null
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
