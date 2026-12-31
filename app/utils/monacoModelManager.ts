import * as monaco from 'monaco-editor'
import { invoke } from '@tauri-apps/api/core'

const MAX_VIEW_STATES = 100
const MAX_PEEKED_MODELS = 30
const LARGE_EDIT_THRESHOLD = 500_000

const viewStateMap = new Map<string, monaco.editor.ICodeEditorViewState | null>()
const canonicalUriMap = new Map<string, monaco.Uri>()
const peekedModelOrder = new Map<string, monaco.Uri>()

const normalizeCanonicalKey = (filePath: string): string => {
  if (/^scratchpad:\/\//i.test(filePath)) {
    const rawName = filePath.replace(/^scratchpad:\/+/i, '')
    return `scratchpad:///${rawName.toLowerCase()}`
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filePath) && !/^file:\/\//i.test(filePath)) {
    return filePath.toLowerCase()
  }
  return filePath
    .replace(/^file:\/\/\//i, '')
    .replace(/^[/\\]+([A-Za-z]:)/, '$1')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

export function saveMonacoViewState(uriStr: string, state: monaco.editor.ICodeEditorViewState | null) {
  if (viewStateMap.has(uriStr)) {
    viewStateMap.delete(uriStr)
  } else if (viewStateMap.size >= MAX_VIEW_STATES) {
    const oldestKey = viewStateMap.keys().next().value
    if (oldestKey !== undefined) {
      viewStateMap.delete(oldestKey)
    }
  }
  viewStateMap.set(uriStr, state)
}

export function getMonacoViewState(uriStr: string): monaco.editor.ICodeEditorViewState | null {
  if (!viewStateMap.has(uriStr)) return null
  const val = viewStateMap.get(uriStr) ?? null
  // Touch for LRU ordering
  viewStateMap.delete(uriStr)
  viewStateMap.set(uriStr, val)
  return val
}

export function removeMonacoViewState(uriStr: string) {
  viewStateMap.delete(uriStr)
}

export function toMonacoUri(filePath: string): monaco.Uri {
  const key = normalizeCanonicalKey(filePath)
  const existing = canonicalUriMap.get(key)
  if (existing) return existing

  let uri: monaco.Uri
  if (/^scratchpad:\/\//i.test(filePath)) {
    const name = filePath.replace(/^scratchpad:\/+/i, '')
    uri = monaco.Uri.from({ scheme: 'scratchpad', path: `/${name}` })
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(filePath)) {
    uri = monaco.Uri.parse(filePath)
  } else {
    uri = monaco.Uri.file(filePath)
  }

  canonicalUriMap.set(key, uri)
  return uri
}

export function unmarkPeekedModel(filePath: string) {
  if (!filePath) return
  const key = normalizeCanonicalKey(filePath)
  peekedModelOrder.delete(key)
}

const trackPeekedModel = (key: string, uri: monaco.Uri) => {
  if (peekedModelOrder.has(key)) {
    peekedModelOrder.delete(key)
  }
  peekedModelOrder.set(key, uri)
  if (peekedModelOrder.size <= MAX_PEEKED_MODELS) return

  for (const [oldKey, oldUri] of Array.from(peekedModelOrder.entries())) {
    if (peekedModelOrder.size <= MAX_PEEKED_MODELS) break
    const model = monaco.editor.getModel(oldUri)
    if (!model || model.isDisposed()) {
      peekedModelOrder.delete(oldKey)
      continue
    }
    if (typeof model.isAttachedToEditor === 'function' && model.isAttachedToEditor()) {
      continue
    }
    peekedModelOrder.delete(oldKey)
    canonicalUriMap.delete(oldKey)
    viewStateMap.delete(oldUri.toString())
    try {
      model.dispose()
    } catch {}
  }
}

export function disposeMonacoModel(filePath: string) {
  if (typeof window === 'undefined' || !filePath) return
  try {
    const key = normalizeCanonicalKey(filePath)
    const uri = canonicalUriMap.get(key) || toMonacoUri(filePath)
    const uriStr = uri.toString()
    viewStateMap.delete(uriStr)
    canonicalUriMap.delete(key)
    peekedModelOrder.delete(key)
    const model = monaco.editor.getModel(uri)
    if (model && !model.isDisposed()) {
      model.dispose()
    }
  } catch {
    // Ignore
  }
}

export function updateMonacoModelContent(filePath: string, newContent: string) {
  if (typeof window === 'undefined' || !filePath) return
  try {
    const uri = toMonacoUri(filePath)
    const model = monaco.editor.getModel(uri)
    if (!model || model.isDisposed() || model.getValue() === newContent) return

    if (newContent.length > LARGE_EDIT_THRESHOLD || model.getValueLength() > LARGE_EDIT_THRESHOLD) {
      model.setValue(newContent)
    } else {
      model.pushEditOperations(
        [],
        [
          {
            range: model.getFullModelRange(),
            text: newContent
          }
        ],
        () => null
      )
    }
  } catch {
    // Ignore
  }
}

export function disposeAllMonacoModels() {
  if (typeof window === 'undefined') return
  try {
    viewStateMap.clear()
    canonicalUriMap.clear()
    peekedModelOrder.clear()
    for (const model of monaco.editor.getModels()) {
      if (!model.isDisposed()) {
        model.dispose()
      }
    }
  } catch {
    // Ignore
  }
}

export function patchMonacoTextModelService(editor: any) {
  if (typeof window === 'undefined' || !editor) return
  try {
    const findService = (insta: any): any => {
      if (!insta) return null
      const entries = insta._services?._entries || insta._services
      if (entries instanceof Map) {
        for (const [key, val] of entries) {
          if (val && typeof val.createModelReference === 'function') {
            return val
          }
          if (key && typeof key.toString === 'function' && key.toString().includes('textModelService')) {
            try {
              const s = insta.invokeFunction ? insta.invokeFunction((acc: any) => acc.get(key)) : null
              if (s && typeof s.createModelReference === 'function') return s
            } catch {}
          }
        }
      }
      return insta._parent ? findService(insta._parent) : null
    }

    const textModelService = findService(editor._instantiationService)
    if (textModelService && !textModelService.__patchedCreateModelReference) {
      textModelService.__patchedCreateModelReference = true
      const origFn = textModelService.createModelReference.bind(textModelService)
      textModelService.createModelReference = async function (resource: any) {
        try {
          return await origFn(resource)
        } catch (err: any) {
          if (err?.message?.includes('Model not found') && resource?.scheme === 'file') {
            const rawPath = resource?.fsPath || resource?.path || ''
            let filePath = rawPath
            if (filePath.startsWith('/') && filePath.length >= 3 && filePath[2] === ':') {
              filePath = filePath.substring(1)
            }
            filePath = filePath.replace(/\//g, '\\')

            let content = ''
            if (filePath && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
              try {
                content = await invoke<string>('read_file_content', { path: filePath })
              } catch {
                content = ''
              }
            }
            if (!monaco.editor.getModel(resource)) {
              const key = normalizeCanonicalKey(filePath || resource.toString())
              canonicalUriMap.set(key, resource)
              monaco.editor.createModel(content, undefined, resource)
              trackPeekedModel(key, resource)
            }
            return origFn(resource)
          }
          throw err
        }
      }
    }
  } catch {
    // Ignore
  }
}
