<script setup lang="ts">
import { invoke } from '@tauri-apps/api/core'
import { ref, shallowRef, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import {
  Search,
  Replace,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  MoreHorizontal,
  X,
  Loader2,
  FolderOpen,
  Check,
  AlertTriangle
} from 'lucide-vue-next'
import { useProjectExplorer, type SearchResultItem } from '~/composables/useProjectExplorer'
import { useEditorStore } from '~/composables/useEditorStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useAppDialog } from '~/composables/useAppDialog'
import { getFileIcon, type FileIconMeta } from '~/utils/fileIcons'

const MAX_RESULTS = 500
const MAX_HIGHLIGHT_LINE_LEN = 500

const { searchInFiles, cancelSearch, replaceInFiles, refreshGitStatus, pickFolder, lastSearchError } = useProjectExplorer()
const { openFiles, openFileAtPosition, reloadFileIfClean } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { showAppConfirm, showAppAlert } = useAppDialog()
const { isTauri } = useTauriPty()

const searchQuery = ref('')
const replaceQuery = ref('')
const isReplaceOpen = ref(true)
const matchCase = ref(false)
const matchWholeWord = ref(false)
const useRegex = ref(false)
const preserveCase = ref(false)
const showDetails = ref(false)
const filesToInclude = ref('')
const filesToExclude = ref('')

const isSearching = ref(false)
const isReplacing = ref(false)
const searchError = ref<string | null>(null)
const rawResults = ref<SearchResultItem[]>([])
const committedHighlightRegex = shallowRef<RegExp | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)
const collapsedFiles = ref<Record<string, boolean>>({})
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const normPathLower = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const parsePatterns = (raw: string) => raw.split(',').map(s => s.trim()).filter(Boolean)

const buildSearchRegex = (q: string, flags: string): RegExp | null => {
  if (!q) return null
  try {
    const core = useRegex.value ? q : escapeRegex(q)
    const pattern = matchWholeWord.value ? `\\b(?:${core})\\b` : core
    return new RegExp(pattern, flags)
  } catch {
    return null
  }
}

const applyPreserveCase = (matched: string, replacement: string): string => {
  if (!matched || !replacement) return replacement
  const hasLetters = matched.toLowerCase() !== matched.toUpperCase()
  if (!hasLetters) return replacement
  if (matched.length > 1 && matched === matched.toUpperCase()) {
    return replacement.toUpperCase()
  }
  if (matched === matched.toLowerCase()) {
    return replacement.toLowerCase()
  }
  const first = matched.charAt(0)
  const rest = matched.slice(1)
  if (first === first.toUpperCase() && rest === rest.toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1).toLowerCase()
  }
  return replacement
}

const expandRegexReplacement = (template: string, match: RegExpExecArray): string => {
  return template.replace(/\$([0-9]+|&|\$)/g, (full, token: string) => {
    if (token === '$') return '$'
    if (token === '&') return match[0]
    const idx = parseInt(token, 10)
    return idx < match.length ? (match[idx] ?? '') : full
  })
}

const codeUnitToCharOffset = (str: string, codeUnitIdx: number): number => {
  if (codeUnitIdx <= 0) return 0
  let chars = 0
  let i = 0
  while (i < codeUnitIdx && i < str.length) {
    const cp = str.codePointAt(i)!
    i += cp > 0xffff ? 2 : 1
    chars++
  }
  return chars
}

const getDirtyMatchingNames = (targetPaths: string[]): string[] => {
  const targets = new Set(targetPaths.map(normPathLower))
  return openFiles.value
    .filter(f => f.isDirty && !f.isDiff && !f.isScratchpad && f.path && targets.has(normPathLower(f.path)))
    .map(f => f.name)
}

const confirmDirtyTabs = async (targetPaths: string[], actionLabel: string): Promise<boolean> => {
  const dirtyNames = getDirtyMatchingNames(targetPaths)
  if (dirtyNames.length === 0) return true
  const preview = dirtyNames.slice(0, 6).join(', ')
  const extra = dirtyNames.length > 6 ? ` (+${dirtyNames.length - 6} lainnya)` : ''
  return await showAppConfirm(
    `File berikut memiliki perubahan belum disimpan di editor:\n${preview}${extra}\n\n${actionLabel} akan memodifikasi versi di disk dan tidak menimpa tab yang masih dirty. Lanjutkan?`,
    'Peringatan Tab Belum Disimpan',
    'warning',
    'Lanjutkan'
  )
}

const performSearch = async () => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  const seq = ++searchSeq
  const q = searchQuery.value
  searchError.value = null

  if (!q || (!useRegex.value && !q.trim())) {
    void cancelSearch()
    rawResults.value = []
    committedHighlightRegex.value = null
    isSearching.value = false
    return
  }

  isSearching.value = true
  try {
    const root = activeWorkstation.value?.folderPath
    if (!root || !isTauri.value) {
      // Fallback: cari di open files saja (dibatasi MAX_RESULTS, skip baris raksasa & diff)
      const matches: SearchResultItem[] = []
      const regexObj = buildSearchRegex(q, matchCase.value ? '' : 'i')
      if (!regexObj) {
        if (seq === searchSeq) {
          searchError.value = useRegex.value ? 'Pola regex tidak valid' : null
          rawResults.value = []
          committedHighlightRegex.value = null
        }
        return
      }
      for (const f of openFiles.value) {
        if (seq !== searchSeq || matches.length >= MAX_RESULTS) break
        if (f.isDiff || !f.content) continue
        const lines = f.content.split(/\r?\n/)
        for (let idx = 0; idx < lines.length && matches.length < MAX_RESULTS; idx++) {
          const line = lines[idx]!
          if (line.length > 10_000) continue
          const m = regexObj.exec(line)
          if (m && m[0].length > 0) {
            const cs = codeUnitToCharOffset(line, m.index)
            const cl = codeUnitToCharOffset(line, m.index + m[0].length) - cs
            matches.push({
              file_path: f.path || f.name,
              rel_path: f.name,
              line_number: idx + 1,
              line_content: line.length > 400 ? line.slice(Math.max(0, m.index - 100), m.index + m[0].length + 200) : line.trim(),
              col_start: cs,
              col_end: cs + cl
            })
          }
        }
      }
      if (seq === searchSeq) {
        committedHighlightRegex.value = buildSearchRegex(q, matchCase.value ? 'g' : 'gi')
        rawResults.value = matches
      }
      return
    }

    const res = await searchInFiles(q, matchCase.value, MAX_RESULTS, {
      useRegex: useRegex.value,
      wholeWord: matchWholeWord.value,
      includePatterns: parsePatterns(filesToInclude.value),
      excludePatterns: parsePatterns(filesToExclude.value),
      searchId: seq
    })
    if (seq === searchSeq) {
      committedHighlightRegex.value = buildSearchRegex(q, matchCase.value ? 'g' : 'gi')
      rawResults.value = res || []
      searchError.value = lastSearchError.value
    }
  } finally {
    if (seq === searchSeq) {
      isSearching.value = false
    }
  }
}

const triggerDebouncedSearch = () => {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void performSearch()
  }, 250)
}

watch([searchQuery, matchCase, matchWholeWord, useRegex, filesToInclude, filesToExclude], () => {
  triggerDebouncedSearch()
})

// Reset hasil & batalkan pencarian in-flight saat project folder berganti
watch(
  () => activeWorkstation.value?.folderPath,
  (newRoot, oldRoot) => {
    if (normPathLower(newRoot || '') === normPathLower(oldRoot || '')) return
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    searchSeq++
    void cancelSearch()
    searchQuery.value = ''
    rawResults.value = []
    committedHighlightRegex.value = null
    collapsedFiles.value = {}
    searchError.value = null
    isSearching.value = false
  }
)

interface HighlightSegment {
  text: string
  isMatch: boolean
}

interface DecoratedSearchResultItem extends SearchResultItem {
  segments: HighlightSegment[]
}

interface FileGroup {
  filePath: string
  relPath: string
  fileName: string
  dirPath: string
  iconMeta: FileIconMeta
  items: DecoratedSearchResultItem[]
}

const getHighlightedSegments = (line: string, reg: RegExp | null): HighlightSegment[] => {
  if (!reg || line.length > MAX_HIGHLIGHT_LINE_LEN) {
    return [{ text: line, isMatch: false }]
  }

  const segments: HighlightSegment[] = []
  try {
    reg.lastIndex = 0
    let lastIdx = 0
    let m: RegExpExecArray | null
    let guard = 0
    while ((m = reg.exec(line)) !== null && guard < 200) {
      guard++
      if (m[0].length === 0) {
        reg.lastIndex++
        continue
      }
      if (m.index > lastIdx) {
        segments.push({ text: line.slice(lastIdx, m.index), isMatch: false })
      }
      segments.push({ text: m[0], isMatch: true })
      lastIdx = m.index + m[0].length
    }
    if (lastIdx < line.length) {
      segments.push({ text: line.slice(lastIdx), isMatch: false })
    }
    return segments.length > 0 ? segments : [{ text: line, isMatch: false }]
  } catch {
    return [{ text: line, isMatch: false }]
  }
}

// Rust sudah memfilter regex, whole word, dan include/exclude — tampilkan langsung tanpa double-filter client-side
const fileGroups = computed<FileGroup[]>(() => {
  const reg = committedHighlightRegex.value
  const map = new Map<string, FileGroup>()
  for (const item of rawResults.value) {
    let group = map.get(item.file_path)
    if (!group) {
      const norm = item.rel_path.replace(/\\/g, '/')
      const slashIdx = norm.lastIndexOf('/')
      const fileName = slashIdx >= 0 ? norm.substring(slashIdx + 1) : norm
      const dirPath = slashIdx >= 0 ? norm.substring(0, slashIdx) : ''

      group = {
        filePath: item.file_path,
        relPath: item.rel_path,
        fileName,
        dirPath,
        iconMeta: getFileIcon(fileName),
        items: []
      }
      map.set(item.file_path, group)
    }
    group.items.push({
      ...item,
      segments: getHighlightedSegments(item.line_content, reg)
    })
  }
  return Array.from(map.values())
})

const totalMatches = computed(() => rawResults.value.length)
const totalFiles = computed(() => fileGroups.value.length)
const isTruncated = computed(() => rawResults.value.length >= MAX_RESULTS)

const toggleFileCollapse = (filePath: string) => {
  collapsedFiles.value[filePath] = !collapsedFiles.value[filePath]
}

const areAllCollapsed = computed(() => {
  if (fileGroups.value.length === 0) return false
  return fileGroups.value.every(g => collapsedFiles.value[g.filePath])
})

const toggleCollapseAll = () => {
  const target = !areAllCollapsed.value
  for (const g of fileGroups.value) {
    collapsedFiles.value[g.filePath] = target
  }
}

const clearSearch = () => {
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  searchSeq++
  void cancelSearch()
  searchQuery.value = ''
  rawResults.value = []
  committedHighlightRegex.value = null
  collapsedFiles.value = {}
  searchError.value = null
  isSearching.value = false
  searchInputRef.value?.focus()
}

const handleOpenMatch = (item: SearchResultItem) => {
  openFileAtPosition(item.file_path, item.line_number, item.col_start + 1)
}

const executeReplaceForPaths = async (q: string, targetPaths: string[]) => {
  if (!isTauri.value || !activeWorkstation.value?.folderPath) {
    return { success: false, count: 0, error: 'Buka folder project di aplikasi desktop untuk Replace di disk.' }
  }
  const res = await replaceInFiles(q, replaceQuery.value, matchCase.value, targetPaths, {
    useRegex: useRegex.value,
    wholeWord: matchWholeWord.value,
    preserveCase: preserveCase.value
  })
  if (res.success) {
    await Promise.all(targetPaths.map((p) => reloadFileIfClean(p)))
  }
  return res
}

// Replace All (Global)
const handleReplaceAll = async () => {
  const q = searchQuery.value
  if (!q || isReplacing.value || rawResults.value.length === 0) return

  if (!isTauri.value || !activeWorkstation.value?.folderPath) {
    await showAppAlert('Buka folder project di aplikasi desktop untuk Replace All di disk.', 'Replace Tidak Tersedia')
    return
  }

  const targetPaths = fileGroups.value.map(g => g.filePath)
  const capNote = isTruncated.value
    ? `\n\nPerhatian: hasil pencarian mencapai batas ${MAX_RESULTS} kemunculan. Replace akan memproses semua kemunculan di ${targetPaths.length} file yang tampil.`
    : ''
  const ok = await showAppConfirm(
    `Ganti kemunculan "${q}" dengan "${replaceQuery.value}" di ${totalFiles.value} file?${capNote}`,
    'Ganti Semua (Replace All)',
    'warning',
    'Ganti Semua'
  )
  if (!ok) return

  if (!(await confirmDirtyTabs(targetPaths, 'Replace All'))) return

  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  searchSeq++
  isReplacing.value = true
  try {
    const res = await executeReplaceForPaths(q, targetPaths)
    if (res.success) {
      await performSearch()
    } else {
      await showAppAlert(`Gagal replace: ${res.error}`, 'Error Replace')
    }
  } finally {
    isReplacing.value = false
  }
}

// Replace all matches in single file
const handleReplaceInFile = async (group: FileGroup) => {
  const q = searchQuery.value
  if (!q || isReplacing.value) return
  if (!(await confirmDirtyTabs([group.filePath], 'Replace di file ini'))) return

  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  searchSeq++
  isReplacing.value = true
  try {
    const res = await executeReplaceForPaths(q, [group.filePath])
    if (res.success) {
      await performSearch()
    } else {
      await showAppAlert(`Gagal replace di file: ${res.error}`, 'Error Replace')
    }
  } finally {
    isReplacing.value = false
  }
}

// Replace single occurrence with exact col_start..col_end verification & $1 backreference support
const handleReplaceSingle = async (item: SearchResultItem) => {
  const q = searchQuery.value
  if (!q || isReplacing.value) return
  if (!isTauri.value || !activeWorkstation.value?.folderPath) {
    await showAppAlert('Buka folder project di aplikasi desktop untuk Replace di disk.', 'Replace Tidak Tersedia')
    return
  }

  const re = buildSearchRegex(q, matchCase.value ? 'g' : 'gi')
  if (!re) {
    await showAppAlert('Pola pencarian / Regex tidak valid.', 'Error Replace')
    return
  }
  if (re.test('')) {
    await showAppAlert('Pola regex tidak boleh cocok dengan string kosong saat Replace.', 'Error Replace')
    return
  }

  if (!(await confirmDirtyTabs([item.file_path], 'Replace kemunculan ini'))) return

  isReplacing.value = true
  try {
    const content = await invoke<string>('read_file_content', { path: item.file_path })
    const eol = content.includes('\r\n') ? '\r\n' : '\n'
    const lines = content.split(/\r?\n/)
    const lineIdx = item.line_number - 1
    if (lineIdx < 0 || lineIdx >= lines.length) {
      await showAppAlert('Baris target sudah berubah di disk. Hasil pencarian akan diperbarui.', 'Match Tidak Ditemukan')
      await performSearch()
      return
    }

    const line = lines[lineIdx]!
    re.lastIndex = 0
    let matchedExec: RegExpExecArray | null = null
    let m: RegExpExecArray | null
    let guard = 0
    while ((m = re.exec(line)) !== null && guard < 1000) {
      guard++
      if (m[0].length === 0) {
        re.lastIndex++
        continue
      }
      const cs = codeUnitToCharOffset(line, m.index)
      const ce = codeUnitToCharOffset(line, m.index + m[0].length)
      if (cs === item.col_start && ce === item.col_end) {
        matchedExec = m
        break
      }
    }

    if (!matchedExec) {
      await showAppAlert('Teks yang cocok pada posisi tersebut sudah berubah di disk. Hasil pencarian akan diperbarui.', 'Match Sudah Berubah')
      await performSearch()
      return
    }

    const replacementText = preserveCase.value
      ? applyPreserveCase(matchedExec[0], replaceQuery.value)
      : useRegex.value
        ? expandRegexReplacement(replaceQuery.value, matchedExec)
        : replaceQuery.value

    const updatedLine =
      line.slice(0, matchedExec.index) +
      replacementText +
      line.slice(matchedExec.index + matchedExec[0].length)

    if (updatedLine !== line) {
      lines[lineIdx] = updatedLine
      await invoke('save_file_content', { path: item.file_path, content: lines.join(eol) })
      await reloadFileIfClean(item.file_path)
      await refreshGitStatus()
      await performSearch()
    }
  } catch (err: any) {
    await showAppAlert(`Gagal mengganti kemunculan: ${err?.message || err}`, 'Error Replace')
  } finally {
    isReplacing.value = false
  }
}

const handlePaneKeydown = (e: KeyboardEvent) => {
  if (!e.altKey || e.ctrlKey || e.metaKey) return
  const key = e.key.toLowerCase()
  if (key === 'c') {
    e.preventDefault()
    matchCase.value = !matchCase.value
  } else if (key === 'w') {
    e.preventDefault()
    matchWholeWord.value = !matchWholeWord.value
  } else if (key === 'r') {
    e.preventDefault()
    useRegex.value = !useRegex.value
  }
}

const handleFocusSearch = () => {
  nextTick(() => {
    searchInputRef.value?.focus()
    searchInputRef.value?.select()
  })
}

const handleSearchInFolder = (e: Event) => {
  const ce = e as CustomEvent<string>
  if (ce.detail) {
    filesToInclude.value = ce.detail
    showDetails.value = true
    nextTick(() => {
      searchInputRef.value?.focus()
      searchInputRef.value?.select()
    })
  }
}

onMounted(() => {
  window.addEventListener('focus-sidebar-search', handleFocusSearch)
  window.addEventListener('search-in-folder', handleSearchInFolder)
})

onBeforeUnmount(() => {
  window.removeEventListener('focus-sidebar-search', handleFocusSearch)
  window.removeEventListener('search-in-folder', handleSearchInFolder)
  if (debounceTimer) clearTimeout(debounceTimer)
  searchSeq++
  void cancelSearch()
})
</script>

<template>
  <div class="flex flex-col h-full overflow-hidden text-xs select-none" @keydown="handlePaneKeydown">
    <!-- Top Action Icons & Header -->
    <div class="p-2 border-b border-border/40 space-y-1.5 bg-[#0f1016]">
      <div class="flex items-center justify-between text-muted-foreground">
        <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Search</span>
        <div class="flex items-center gap-1">
          <button
            title="Refresh Pencarian"
            class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            :disabled="isSearching"
            @click="performSearch"
          >
            <RefreshCw :class="['w-3.5 h-3.5', isSearching && 'animate-spin']" />
          </button>
          <button
            title="Hapus Pencarian"
            class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            @click="clearSearch"
          >
            <X class="w-3.5 h-3.5" />
          </button>
          <button
            :title="areAllCollapsed ? 'Buka Semua' : 'Tutup Semua'"
            class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            :disabled="fileGroups.length === 0"
            @click="toggleCollapseAll"
          >
            <ChevronsDownUp v-if="!areAllCollapsed" class="w-3.5 h-3.5" />
            <ChevronsUpDown v-else class="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <!-- Search Input Container with Expandable Replace Row -->
      <div class="space-y-1">
        <!-- Search Row -->
        <div class="flex items-center gap-1">
          <button
            class="p-0.5 text-muted-foreground hover:text-foreground transition-transform cursor-pointer"
            :title="isReplaceOpen ? 'Tutup Replace' : 'Buka Replace'"
            @click="isReplaceOpen = !isReplaceOpen"
          >
            <ChevronDown v-if="isReplaceOpen" class="w-3.5 h-3.5 text-muted-foreground" />
            <ChevronRight v-else class="w-3.5 h-3.5 text-muted-foreground" />
          </button>

          <div class="relative flex-1 flex items-center">
            <input
              ref="searchInputRef"
              v-model="searchQuery"
              type="text"
              placeholder="Search"
              class="w-full bg-[#181924] border border-border focus:border-primary text-foreground pl-2 pr-18 py-1 rounded text-xs outline-none transition-colors"
              @keydown.enter="performSearch"
            />
            <!-- Toggles (Aa, ab, .*) -->
            <div class="absolute right-1 flex items-center gap-0.5">
              <button
                title="Match Case (Alt+C)"
                :class="[
                  'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                  matchCase ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                ]"
                @click="matchCase = !matchCase"
              >
                Aa
              </button>
              <button
                title="Match Whole Word (Alt+W)"
                :class="[
                  'px-1 py-0.5 rounded text-[10px] font-mono font-bold underline transition-colors cursor-pointer',
                  matchWholeWord ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                ]"
                @click="matchWholeWord = !matchWholeWord"
              >
                ab
              </button>
              <button
                title="Use Regular Expression (Alt+R)"
                :class="[
                  'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                  useRegex ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                ]"
                @click="useRegex = !useRegex"
              >
                .*
              </button>
            </div>
          </div>
        </div>

        <!-- Replace Row (Collapsible) -->
        <div v-if="isReplaceOpen" class="flex items-center gap-1 pl-4.5">
          <div class="relative flex-1 flex items-center">
            <input
              v-model="replaceQuery"
              type="text"
              placeholder="Replace"
              class="w-full bg-[#181924] border border-border focus:border-primary text-foreground pl-2 pr-14 py-1 rounded text-xs outline-none transition-colors"
              @keydown.enter.ctrl.alt="handleReplaceAll"
            />
            <!-- Replace Controls (AB, Replace All) -->
            <div class="absolute right-1 flex items-center gap-0.5">
              <button
                title="Preserve Case"
                :class="[
                  'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                  preserveCase ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                ]"
                @click="preserveCase = !preserveCase"
              >
                AB
              </button>
              <button
                title="Ganti Semua (Ctrl+Alt+Enter)"
                class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                :disabled="isReplacing || rawResults.length === 0"
                @click="handleReplaceAll"
              >
                <Replace class="w-3 h-3 text-muted-foreground hover:text-foreground" />
              </button>
            </div>
          </div>
        </div>

        <!-- Toggle Details (...) -->
        <div class="flex justify-end pr-0.5">
          <button
            class="text-muted-foreground hover:text-foreground p-0.5 rounded hover:bg-accent transition-colors cursor-pointer"
            :title="showDetails ? 'Sembunyikan filter include/exclude' : 'Tampilkan filter include/exclude'"
            @click="showDetails = !showDetails"
          >
            <MoreHorizontal class="w-3.5 h-3.5" />
          </button>
        </div>

        <!-- Details: files to include / exclude -->
        <div v-if="showDetails" class="space-y-1.5 pt-1 border-t border-border/30">
          <div>
            <div class="text-[10px] text-muted-foreground mb-0.5">files to include</div>
            <input
              v-model="filesToInclude"
              type="text"
              placeholder="e.g. *.ts, src/**"
              class="w-full bg-[#181924] border border-border focus:border-primary text-foreground px-2 py-0.5 rounded text-[11px] outline-none"
            />
          </div>
          <div>
            <div class="text-[10px] text-muted-foreground mb-0.5">files to exclude</div>
            <input
              v-model="filesToExclude"
              type="text"
              placeholder="e.g. *.min.js, dist/**"
              class="w-full bg-[#181924] border border-border focus:border-primary text-foreground px-2 py-0.5 rounded text-[11px] outline-none"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- Results Area -->
    <div class="flex-1 overflow-y-auto p-1.5 space-y-1 font-sans">
      <!-- Empty State: No Folder Open -->
      <div
        v-if="!activeWorkstation?.folderPath && rawResults.length === 0 && !searchQuery"
        class="p-4 text-center text-muted-foreground space-y-2.5 my-auto"
      >
        <p class="text-[11px] leading-relaxed">
          You have not opened or specified a folder. Only open files are currently searched.
        </p>
        <button
          class="inline-flex items-center gap-1.5 px-3 py-1.5 bg-primary text-primary-foreground font-medium rounded hover:bg-primary/90 transition-colors cursor-pointer"
          @click="pickFolder"
        >
          <FolderOpen class="w-3.5 h-3.5" />
          <span>Open Folder</span>
        </button>
      </div>

      <!-- Searching State -->
      <div v-else-if="isSearching" class="p-6 text-center text-muted-foreground space-y-2">
        <Loader2 class="w-5 h-5 animate-spin mx-auto text-primary" />
        <span class="text-[11px]">Mencari di seluruh berkas proyek...</span>
      </div>

      <!-- Regex / Search Error State -->
      <div v-else-if="searchError" class="p-3 m-1 rounded bg-rose-500/10 border border-rose-500/30 text-rose-300 text-[11px] flex items-start gap-1.5">
        <AlertTriangle class="w-3.5 h-3.5 shrink-0 mt-0.5" />
        <span class="break-words">{{ searchError }}</span>
      </div>

      <!-- Empty Query State -->
      <div v-else-if="!searchQuery.trim() && !useRegex" class="p-6 text-center text-muted-foreground/60 space-y-2">
        <Search class="w-6 h-6 mx-auto opacity-30" />
        <p class="text-[11px]">Ketik teks untuk mencari di seluruh berkas proyek</p>
      </div>

      <!-- 0 Results Found -->
      <div v-else-if="rawResults.length === 0" class="p-4 text-center text-muted-foreground space-y-1">
        <p class="text-[11px] font-semibold text-foreground/80">Tidak ada hasil ditemukan</p>
        <p class="text-[10px] text-muted-foreground/70">Periksa ejaan atau ubah opsi pencarian.</p>
      </div>

      <!-- Results Tree -->
      <div v-else class="space-y-1.5">
        <!-- Results Counter Bar -->
        <div class="px-1 text-[11px] text-muted-foreground font-medium flex items-center justify-between gap-1">
          <span>{{ totalMatches }} hasil di {{ totalFiles }} file</span>
          <span
            v-if="isTruncated"
            class="text-[10px] text-amber-400 font-normal"
            :title="`Hasil dibatasi pada ${MAX_RESULTS} kemunculan pertama`"
          >
            (dibatasi {{ MAX_RESULTS }})
          </span>
        </div>

        <div
          v-if="isTruncated"
          class="px-2 py-1 rounded bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] flex items-center gap-1.5"
        >
          <AlertTriangle class="w-3 h-3 shrink-0" />
          <span>Hasil dibatasi hingga {{ MAX_RESULTS }} kemunculan. Persempit query atau filter sebelum Replace All.</span>
        </div>

        <!-- File Groups -->
        <div
          v-for="group in fileGroups"
          :key="group.filePath"
          class="rounded overflow-hidden bg-[#14151f]/60 border border-border/30"
        >
          <!-- File Header -->
          <div
            :title="group.relPath"
            class="group flex items-center justify-between px-1.5 py-1 hover:bg-[#1e1f2e] cursor-pointer transition-colors"
            @click="toggleFileCollapse(group.filePath)"
          >
            <div class="flex items-center gap-1.5 min-w-0 flex-1">
              <ChevronDown v-if="!collapsedFiles[group.filePath]" class="w-3 h-3 text-muted-foreground flex-shrink-0" />
              <ChevronRight v-else class="w-3 h-3 text-muted-foreground flex-shrink-0" />
              <component :is="group.iconMeta.icon" :class="['w-3.5 h-3.5 flex-shrink-0', group.iconMeta.color]" />
              <span class="font-medium text-foreground truncate text-[11px]">{{ group.fileName }}</span>
              <span class="text-[10px] text-muted-foreground/50 truncate font-mono">{{ group.dirPath }}</span>
            </div>

            <div class="flex items-center gap-1 flex-shrink-0">
              <!-- Replace all in this file button (on hover) -->
              <button
                v-if="activeWorkstation?.folderPath && isTauri"
                title="Ganti semua di berkas ini"
                class="hidden group-hover:flex p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
                @click.stop="handleReplaceInFile(group)"
              >
                <Replace class="w-3 h-3" />
              </button>
              <!-- Match Count Badge -->
              <span class="px-1.5 py-0.2 rounded-full bg-primary/20 text-primary text-[10px] font-bold">
                {{ group.items.length }}
              </span>
            </div>
          </div>

          <!-- Matched Lines Under File -->
          <div v-if="!collapsedFiles[group.filePath]" class="divide-y divide-border/20 pl-2">
            <div
              v-for="(item, idx) in group.items"
              :key="`${item.file_path}-${item.line_number}-${idx}`"
              :title="`${item.rel_path}:${item.line_number}`"
              class="group/item flex items-center justify-between px-2 py-0.5 hover:bg-[#181924] cursor-pointer transition-colors text-[11px] font-mono"
              @click="handleOpenMatch(item)"
            >
              <div class="flex items-baseline gap-2 min-w-0 flex-1 overflow-hidden">
                <span class="text-muted-foreground/60 text-[10px] flex-shrink-0 select-none">{{ item.line_number }}:</span>
                <span class="truncate text-foreground/90 leading-tight">
                  <template v-for="(seg, sIdx) in item.segments" :key="sIdx">
                    <mark
                      v-if="seg.isMatch"
                      class="bg-amber-500/30 text-amber-200 font-bold px-0.5 rounded-xs"
                    >{{ seg.text }}</mark>
                    <span v-else>{{ seg.text }}</span>
                  </template>
                </span>
              </div>

              <!-- Quick Single Replace Button on Hover -->
              <div v-if="activeWorkstation?.folderPath && isTauri" class="hidden group-hover/item:flex items-center gap-1 flex-shrink-0 pl-1">
                <button
                  title="Ganti yang ini"
                  class="p-0.5 rounded hover:bg-primary/20 text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                  @click.stop="handleReplaceSingle(item)"
                >
                  <Check class="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
