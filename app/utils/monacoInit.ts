import * as monaco from 'monaco-editor'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker?worker'
import cssWorker from 'monaco-editor/language/css/css.worker?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker'
import { initTypeScriptDefaults } from '~/utils/monacoTypeScriptManager'

const INIT_FLAG = '__myterminMonacoInitialized'

export function ensureMonacoInitialized() {
  if (typeof window === 'undefined') return
  const target = (typeof self !== 'undefined' ? self : window) as any
  if (target[INIT_FLAG]) return
  target[INIT_FLAG] = true

  target.MonacoEnvironment = {
    getWorker(_: unknown, label: string) {
      if (label === 'json') {
        return new jsonWorker()
      }
      if (label === 'css' || label === 'scss' || label === 'less') {
        return new cssWorker()
      }
      if (label === 'html' || label === 'handlebars' || label === 'razor') {
        return new htmlWorker()
      }
      if (label === 'typescript' || label === 'javascript') {
        return new tsWorker()
      }
      return new editorWorker()
    }
  }

  // Register theme tunggal agar tidak didefinisikan ulang di setiap instance Editor/DiffEditor
  try {
    monaco.editor.defineTheme('mytermin-dark', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'comment', foreground: '6272a4', fontStyle: 'italic' },
        { token: 'keyword', foreground: 'ff79c6', fontStyle: 'bold' },
        { token: 'identifier', foreground: 'f8f8f2' },
        { token: 'string', foreground: 'f1fa8c' },
        { token: 'number', foreground: 'bd93f9' },
        { token: 'type', foreground: '8be9fd' },
        { token: 'function', foreground: '50fa7b' }
      ],
      colors: {
        'editor.background': '#0d0e14',
        'editor.foreground': '#f8f8f2',
        'editor.lineHighlightBackground': '#181924',
        'editorCursor.foreground': '#6366f1',
        'editorWhitespace.foreground': '#282a36',
        'editorIndentGuide.background': '#1e1f2e',
        'editorIndentGuide.activeBackground': '#4b5563',
        'editorLineNumber.foreground': '#4b5563',
        'editorLineNumber.activeForeground': '#a5b4fc',
        'editor.selectionBackground': '#2d3748',
        'editor.inactiveSelectionBackground': '#1f2937',
        // Git Diff Highlighting Colors (GitHub & VS Code style: Green + Red)
        'diffEditor.insertedTextBackground': '#10b98130',
        'diffEditor.insertedLineBackground': '#10b98115',
        'diffEditor.removedTextBackground': '#ef444430',
        'diffEditor.removedLineBackground': '#ef444418',
        'diffEditorGutter.insertedLineBackground': '#10b98140',
        'diffEditorGutter.removedLineBackground': '#ef444440',
        'diffEditorOverview.insertedForeground': '#10b981',
        'diffEditorOverview.removedForeground': '#ef4444',
        'diffEditor.diagonalFill': '#181924'
      }
    })
  } catch (err) {
    console.warn('[Monaco Init] Failed to define theme:', err)
  }

  // Terapkan modern TypeScript compiler options & eager model sync
  try {
    initTypeScriptDefaults()
  } catch (err) {
    console.warn('[Monaco Init] Failed to initialize TS defaults:', err)
  }
}
