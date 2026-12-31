import type { Component } from 'vue'
import {
  FileCode,
  FileText,
  FileJson,
  FileSpreadsheet,
  File,
  Image
} from 'lucide-vue-next'

export interface FileIconMeta {
  icon: Component
  color: string
}

const DEFAULT_ICON: FileIconMeta = { icon: File, color: 'text-muted-foreground' }

const EXT_ICON_MAP: Record<string, FileIconMeta> = {
  ts: { icon: FileCode, color: 'text-amber-400' },
  tsx: { icon: FileCode, color: 'text-amber-400' },
  js: { icon: FileCode, color: 'text-amber-400' },
  jsx: { icon: FileCode, color: 'text-amber-400' },
  mjs: { icon: FileCode, color: 'text-amber-400' },
  cjs: { icon: FileCode, color: 'text-amber-400' },
  vue: { icon: FileCode, color: 'text-emerald-400' },
  svelte: { icon: FileCode, color: 'text-emerald-400' },
  rs: { icon: FileCode, color: 'text-orange-400' },
  py: { icon: FileCode, color: 'text-yellow-300' },
  go: { icon: FileCode, color: 'text-cyan-400' },
  php: { icon: FileCode, color: 'text-indigo-400' },
  java: { icon: FileCode, color: 'text-orange-300' },
  c: { icon: FileCode, color: 'text-blue-400' },
  cpp: { icon: FileCode, color: 'text-blue-400' },
  cs: { icon: FileCode, color: 'text-violet-400' },
  html: { icon: FileCode, color: 'text-orange-400' },
  json: { icon: FileJson, color: 'text-yellow-400' },
  yaml: { icon: FileJson, color: 'text-yellow-400' },
  yml: { icon: FileJson, color: 'text-yellow-400' },
  toml: { icon: FileJson, color: 'text-yellow-400' },
  md: { icon: FileText, color: 'text-sky-400' },
  txt: { icon: FileText, color: 'text-sky-400' },
  log: { icon: FileText, color: 'text-sky-400' },
  png: { icon: Image, color: 'text-pink-400' },
  jpg: { icon: Image, color: 'text-pink-400' },
  jpeg: { icon: Image, color: 'text-pink-400' },
  gif: { icon: Image, color: 'text-pink-400' },
  svg: { icon: Image, color: 'text-pink-400' },
  ico: { icon: Image, color: 'text-pink-400' },
  webp: { icon: Image, color: 'text-pink-400' },
  css: { icon: FileSpreadsheet, color: 'text-blue-400' },
  scss: { icon: FileSpreadsheet, color: 'text-blue-400' },
  less: { icon: FileSpreadsheet, color: 'text-blue-400' },
  csv: { icon: FileSpreadsheet, color: 'text-green-400' },
  xlsx: { icon: FileSpreadsheet, color: 'text-green-400' }
}

export const getFileIcon = (filename: string): FileIconMeta => {
  const dotIdx = filename.lastIndexOf('.')
  if (dotIdx < 0 || dotIdx === filename.length - 1) return DEFAULT_ICON
  const ext = filename.slice(dotIdx + 1).toLowerCase()
  return EXT_ICON_MAP[ext] ?? DEFAULT_ICON
}
