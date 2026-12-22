<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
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
  FileCode,
  FileText,
  FileJson,
  FileSpreadsheet,
  File,
  Image,
  Check
} from 'lucide-vue-next'
import { useProjectExplorer, type SearchResultItem } from '~/composables/useProjectExplorer'
import { useEditorStore } from '~/composables/useEditorStore'
import { useWorkspaceStore } from '~/composables/useWorkspaceStore'
import { useAppDialog } from '~/composables/useAppDialog'

const { searchInFiles, replaceInFiles, refreshGitStatus, pickFolder, projectFileList, scanProjectFiles } = useProjectExplorer()
const { openFiles, openFileAtPosition, reloadFileIfClean } = useEditorStore()
const { activeWorkstation } = useWorkspaceStore()
const { showAppConfirm, showAppAlert } = useAppDialog()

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
const rawResults = ref<SearchResultItem[]>([])
const searchInputRef = ref<HTMLInputElement | null>(null)
const collapsedFiles = ref<Record<string, boolean>>({})
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let searchSeq = 0

const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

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
  if (matched === matched.toUpperCase()) {
    return replacement.toUpperCase()
  }
  if (matched === matched.toLowerCase()) {
    return replacement.toLowerCase()
  }
  const first = matched.charAt(0)
  const rest = matched.slice(1)
  if (first === first.toUpperCase() && rest === rest.toLowerCase()) {
    return replacement.charAt(0).toUpperCase() + replacement.slice(1)
  }
  return replacement
}

const matchesGlobFilter = (relPath: string, rawPattern: string): boolean => {
  const p = relPath.toLowerCase().replace(/\\/g, '/')
  const pat = rawPattern.trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '')
  if (!pat) return true
  if (pat.includes('*') || pat.includes('?')) {
    const regexStr = pat
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '::DOUBLE_STAR::')
      .replace(/\*/g, '[^/]*')
      .replace(/::DOUBLE_STAR::/g, '.*')
      .replace(/\?/g, '.')
    try {
      const re = new RegExp(`(?:^|/)${regexStr}(?:$|/)`)
      return re.test(p)
    } catch {
      return false
    }
  }
  const cleanPat = pat.replace(/\/+$/, '')
  return p.startsWith(cleanPat) || p.includes(`/${cleanPat}`) || p.includes(cleanPat)
}

const getFileIcon = (filename: string) => {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) return { icon: FileCode, color: 'text-amber-400' }
  if (['vue', 'svelte'].includes(ext)) return { icon: FileCode, color: 'text-emerald-400' }
  if (['rs'].includes(ext)) return { icon: FileCode, color: 'text-orange-400' }
  if (['py'].includes(ext)) return { icon: FileCode, color: 'text-yellow-300' }
  if (['go'].includes(ext)) return { icon: FileCode, color: 'text-cyan-400' }
  if (['json', 'yaml', 'yml', 'toml'].includes(ext)) return { icon: FileJson, color: 'text-yellow-400' }
  if (['md', 'txt', 'log'].includes(ext)) return { icon: FileText, color: 'text-sky-400' }
  if (['png', 'jpg', 'jpeg', 'svg', 'ico', 'webp'].includes(ext)) return { icon: Image, color: 'text-pink-400' }
  if (['css', 'scss', 'less'].includes(ext)) return { icon: FileSpreadsheet, color: 'text-blue-400' }
  return { icon: File, color: 'text-muted-foreground' }
}

const performSearch = async () => {
  const seq = ++searchSeq
  const q = searchQuery.value
  if (!q) {
    rawResults.value = []
    isSearching.value = false
    return
  }

  isSearching.value = true
  try {
    const root = activeWorkstation.value?.folderPath
    if (!root) {
      // Cari di file yang sedang dibuka jika folder belum dipilih
      const matches: SearchResultItem[] = []
      const regexObj = buildSearchRegex(q, matchCase.value ? '' : 'i')
      if (!regexObj) {
        if (seq === searchSeq) rawResults.value = []
        return
      }
      for (const f of openFiles.value) {
        if (seq !== searchSeq) return
        if (f.isDiff || !f.content) continue
        const lines = f.content.split(/\r?\n/)
        for (let idx = 0; idx < lines.length; idx++) {
          const line = lines[idx]!
          const m = regexObj.exec(line)
          if (m) {
            matches.push({
              file_path: f.path || f.name,
              rel_path: f.name,
              line_number: idx + 1,
              line_content: line.trim(),
              col_start: m.index,
              col_end: m.index + m[0].length
            })
          }
        }
      }
      if (seq === searchSeq) {
        rawResults.value = matches
      }
      return
    }

    // Jika mode Regex aktif, Rust search_in_files hanya mendukung literal — scan via daftar file project
    if (useRegex.value) {
      const regexObj = buildSearchRegex(q, matchCase.value ? '' : 'i')
      if (!regexObj) {
        if (seq === searchSeq) rawResults.value = []
        return
      }
      if (projectFileList.value.length === 0) {
        await scanProjectFiles()
        if (seq !== searchSeq) return
      }
      const { invoke } = await import('@tauri-apps/api/core')
      if (seq !== searchSeq) return
      const sep = root.includes('\\') ? '\\' : '/'
      const normRoot = root.replace(/[\\/]+$/, '')
      const matches: SearchResultItem[] = []
      const incs = filesToInclude.value.split(',').map(s => s.trim()).filter(Boolean)
      const excs = filesToExclude.value.split(',').map(s => s.trim()).filter(Boolean)

      const candidates = projectFileList.value.filter((rel) => {
        if (/\.(png|jpe?g|gif|ico|webp|bmp|mp4|mp3|zip|tar|gz|7z|exe|dll|pdf|woff2?|ttf|map|lock)$/i.test(rel)) {
          return false
        }
        if (incs.length > 0 && !incs.some(inc => matchesGlobFilter(rel, inc))) return false
        if (excs.length > 0 && excs.some(exc => matchesGlobFilter(rel, exc))) return false
        return true
      })

      for (let i = 0; i < candidates.length && matches.length < 500; i += 15) {
        if (seq !== searchSeq) return
        const batch = candidates.slice(i, i + 15)
        await Promise.all(
          batch.map(async (rel) => {
            if (seq !== searchSeq || matches.length >= 500) return
            const fullPath = `${normRoot}${sep}${rel.replace(/\//g, sep)}`
            try {
              const content = await invoke<string>('read_file_content', { path: fullPath })
              if (seq !== searchSeq || matches.length >= 500) return
              const lines = content.split(/\r?\n/)
              for (let idx = 0; idx < lines.length && matches.length < 500; idx++) {
                const line = lines[idx]!
                const m = regexObj.exec(line)
                if (m) {
                  matches.push({
                    file_path: fullPath,
                    rel_path: rel,
                    line_number: idx + 1,
                    line_content: line.trim(),
                    col_start: m.index,
                    col_end: m.index + m[0].length
                  })
                }
              }
            } catch {
              // Skip file >5MB / tidak terbaca
            }
          })
        )
      }
      if (seq === searchSeq) {
        rawResults.value = matches
      }
      return
    }

    const res = await searchInFiles(q, matchCase.value, 500)
    if (seq === searchSeq) {
      rawResults.value = res || []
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
    performSearch()
  }, 250)
}

watch([searchQuery, matchCase, matchWholeWord, useRegex], () => {
  triggerDebouncedSearch()
})

// Filter hasil sesuai Whole Word, Regex, dan Include/Exclude
const filteredResults = computed(() => {
  let list = rawResults.value
  const q = searchQuery.value
  if (!q) return []

  if (matchWholeWord.value || useRegex.value) {
    const reg = buildSearchRegex(q, matchCase.value ? '' : 'i')
    if (!reg) return []
    list = list.filter(item => reg.test(item.line_content))
  }

  if (filesToInclude.value.trim()) {
    const incs = filesToInclude.value.split(',').map(s => s.trim()).filter(Boolean)
    if (incs.length > 0) {
      list = list.filter(item => incs.some(inc => matchesGlobFilter(item.rel_path, inc)))
    }
  }

  if (filesToExclude.value.trim()) {
    const excs = filesToExclude.value.split(',').map(s => s.trim()).filter(Boolean)
    if (excs.length > 0) {
      list = list.filter(item => !excs.some(exc => matchesGlobFilter(item.rel_path, exc)))
    }
  }

  return list
})

// Kelompokkan per file (seperti VS Code)
interface FileGroup {
  filePath: string
  relPath: string
  fileName: string
  dirPath: string
  items: SearchResultItem[]
}

const fileGroups = computed<FileGroup[]>(() => {
  const map = new Map<string, FileGroup>()
  for (const item of filteredResults.value) {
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
        items: []
      }
      map.set(item.file_path, group)
    }
    group.items.push(item)
  }
  return Array.from(map.values())
})

const totalMatches = computed(() => filteredResults.value.length)
const totalFiles = computed(() => fileGroups.value.length)

const highlightRegex = computed<RegExp | null>(() => {
  return buildSearchRegex(searchQuery.value, matchCase.value ? 'g' : 'gi')
})

const getHighlightedSegments = (line: string) => {
  const reg = highlightRegex.value
  if (!reg) return [{ text: line, isMatch: false }]

  const segments: Array<{ text: string; isMatch: boolean }> = []
  try {
    const re = new RegExp(reg.source, reg.flags)
    let lastIdx = 0
    let m: RegExpExecArray | null
    let guard = 0
    while ((m = re.exec(line)) !== null && guard < 200) {
      guard++
      if (m[0].length === 0) {
        re.lastIndex++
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
  searchQuery.value = ''
  rawResults.value = []
  searchInputRef.value?.focus()
}

const handleOpenMatch = (item: SearchResultItem) => {
  openFileAtPosition(item.file_path, item.line_number, item.col_start + 1)
}

const replaceInTargetPathsClientSide = async (
  q: string,
  targetPaths: string[]
): Promise<{ success: boolean; count: number; error?: string }> => {
  const re = buildSearchRegex(q, matchCase.value ? 'g' : 'gi')
  if (!re) {
    return { success: false, count: 0, error: 'Pola pencarian / Regex tidak valid' }
  }

  let totalReplaced = 0
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    for (const filePath of targetPaths) {
      const content = await invoke<string>('read_file_content', { path: filePath })
      let fileCount = 0
      const updated = content.replace(re, (matched) => {
        fileCount++
        return preserveCase.value ? applyPreserveCase(matched, replaceQuery.value) : replaceQuery.value
      })
      if (fileCount > 0 && updated !== content) {
        await invoke('save_file_content', { path: filePath, content: updated })
        await reloadFileIfClean(filePath)
        totalReplaced += fileCount
      }
    }
    await refreshGitStatus()
    return { success: true, count: totalReplaced }
  } catch (err: any) {
    return { success: false, count: totalReplaced, error: err?.message || String(err) }
  }
}

const executeReplaceForPaths = async (q: string, targetPaths: string[]) => {
  const needsClientReplace = useRegex.value || matchWholeWord.value || preserveCase.value
  if (needsClientReplace) {
    return await replaceInTargetPathsClientSide(q, targetPaths)
  }
  const res = await replaceInFiles(q, replaceQuery.value, matchCase.value, targetPaths)
  if (res.success) {
    await Promise.all(targetPaths.map((p) => reloadFileIfClean(p)))
  }
  return res
}

// Replace All (Global)
const handleReplaceAll = async () => {
  const q = searchQuery.value
  if (!q || isReplacing.value || filteredResults.value.length === 0) return

  const ok = await showAppConfirm(
    `Ganti semua ${totalMatches.value} kemunculan "${q}" dengan "${replaceQuery.value}" di ${totalFiles.value} file?`,
    'Ganti Semua (Replace All)',
    'warning',
    'Ganti Semua'
  )
  if (!ok) return

  isReplacing.value = true
  try {
    const targetPaths = fileGroups.value.map(g => g.filePath)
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

// Replace single occurrence
const handleReplaceSingle = async (item: SearchResultItem) => {
  const q = searchQuery.value
  if (!q || isReplacing.value) return

  const re = buildSearchRegex(q, matchCase.value ? '' : 'i')
  if (!re) {
    await showAppAlert('Pola pencarian / Regex tidak valid.', 'Error Replace')
    return
  }

  isReplacing.value = true
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const content = await invoke<string>('read_file_content', { path: item.file_path })
    const eol = content.includes('\r\n') ? '\r\n' : '\n'
    const lines = content.split(/\r?\n/)
    const lineIdx = item.line_number - 1
    if (lineIdx >= 0 && lineIdx < lines.length) {
      const line = lines[lineIdx]!
      let replaced = false
      const updatedLine = line.replace(re, (matched) => {
        replaced = true
        return preserveCase.value ? applyPreserveCase(matched, replaceQuery.value) : replaceQuery.value
      })
      if (replaced && updatedLine !== line) {
        lines[lineIdx] = updatedLine
        const newContent = lines.join(eol)
        await invoke('save_file_content', { path: item.file_path, content: newContent })
        await reloadFileIfClean(item.file_path)
        await refreshGitStatus()
        await performSearch()
      }
    }
  } catch (err: any) {
    await showAppAlert(`Gagal mengganti kemunculan: ${err?.message || err}`, 'Error Replace')
  } finally {
    isReplacing.value = false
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
})
</script>

<template>
  <div class="flex flex-col h-full overflow-hidden text-xs select-none">
    <!-- Top Action Icons & Header -->
    <div class="p-2 border-b border-border/40 space-y-1.5 bg-[#0f1016]">
      <div class="flex items-center justify-between text-muted-foreground">
        <span class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Search</span>
        <div class="flex items-center gap-1">
          <UiTooltip text="Refresh Pencarian" side="bottom">
            <button
              class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              :disabled="isSearching"
              @click="performSearch"
            >
              <RefreshCw :class="['w-3.5 h-3.5', isSearching && 'animate-spin']" />
            </button>
          </UiTooltip>
          <UiTooltip text="Hapus Pencarian" side="bottom">
            <button
              class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              @click="clearSearch"
            >
              <X class="w-3.5 h-3.5" />
            </button>
          </UiTooltip>
          <UiTooltip :text="areAllCollapsed ? 'Buka Semua' : 'Tutup Semua'" side="bottom">
            <button
              class="p-1 rounded hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              :disabled="fileGroups.length === 0"
              @click="toggleCollapseAll"
            >
              <ChevronsDownUp v-if="!areAllCollapsed" class="w-3.5 h-3.5" />
              <ChevronsUpDown v-else class="w-3.5 h-3.5" />
            </button>
          </UiTooltip>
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
              <UiTooltip text="Match Case (Alt+C)" side="bottom">
                <button
                  :class="[
                    'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                    matchCase ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  ]"
                  @click="matchCase = !matchCase"
                >
                  Aa
                </button>
              </UiTooltip>
              <UiTooltip text="Match Whole Word (Alt+W)" side="bottom">
                <button
                  :class="[
                    'px-1 py-0.5 rounded text-[10px] font-mono font-bold underline transition-colors cursor-pointer',
                    matchWholeWord ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  ]"
                  @click="matchWholeWord = !matchWholeWord"
                >
                  ab
                </button>
              </UiTooltip>
              <UiTooltip text="Use Regular Expression (Alt+R)" side="bottom">
                <button
                  :class="[
                    'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                    useRegex ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  ]"
                  @click="useRegex = !useRegex"
                >
                  .*
                </button>
              </UiTooltip>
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
              <UiTooltip text="Preserve Case" side="bottom">
                <button
                  :class="[
                    'px-1 py-0.5 rounded text-[10px] font-mono font-bold transition-colors cursor-pointer',
                    preserveCase ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                  ]"
                  @click="preserveCase = !preserveCase"
                >
                  AB
                </button>
              </UiTooltip>
              <UiTooltip text="Ganti Semua (Ctrl+Alt+Enter)" side="bottom">
                <button
                  class="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  :disabled="isReplacing || filteredResults.length === 0"
                  @click="handleReplaceAll"
                >
                  <Replace class="w-3 h-3 text-muted-foreground hover:text-foreground" />
                </button>
              </UiTooltip>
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
        v-if="!activeWorkstation?.folderPath"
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

      <!-- Empty Query State -->
      <div v-else-if="!searchQuery.trim()" class="p-6 text-center text-muted-foreground/60 space-y-2">
        <Search class="w-6 h-6 mx-auto opacity-30" />
        <p class="text-[11px]">Ketik teks untuk mencari di seluruh berkas proyek</p>
      </div>

      <!-- 0 Results Found -->
      <div v-else-if="filteredResults.length === 0" class="p-4 text-center text-muted-foreground space-y-1">
        <p class="text-[11px] font-semibold text-foreground/80">Tidak ada hasil ditemukan</p>
        <p class="text-[10px] text-muted-foreground/70">Periksa ejaan atau ubah opsi pencarian.</p>
      </div>

      <!-- Results Tree -->
      <div v-else class="space-y-1.5">
        <!-- Results Counter Bar -->
        <div class="px-1 text-[11px] text-muted-foreground font-medium flex items-center justify-between">
          <span>{{ totalMatches }} hasil di {{ totalFiles }} file</span>
        </div>

        <!-- File Groups -->
        <div
          v-for="group in fileGroups"
          :key="group.filePath"
          class="rounded overflow-hidden bg-[#14151f]/60 border border-border/30"
        >
          <!-- File Header -->
          <div
            class="group flex items-center justify-between px-1.5 py-1 hover:bg-[#1e1f2e] cursor-pointer transition-colors"
            @click="toggleFileCollapse(group.filePath)"
          >
            <div class="flex items-center gap-1.5 min-w-0 flex-1">
              <ChevronDown v-if="!collapsedFiles[group.filePath]" class="w-3 h-3 text-muted-foreground flex-shrink-0" />
              <ChevronRight v-else class="w-3 h-3 text-muted-foreground flex-shrink-0" />
              <component :is="getFileIcon(group.fileName).icon" :class="['w-3.5 h-3.5 flex-shrink-0', getFileIcon(group.fileName).color]" />
              <span class="font-medium text-foreground truncate text-[11px]">{{ group.fileName }}</span>
              <span class="text-[10px] text-muted-foreground/50 truncate font-mono">{{ group.dirPath }}</span>
            </div>

            <div class="flex items-center gap-1 flex-shrink-0">
              <!-- Replace all in this file button (on hover) -->
              <UiTooltip text="Ganti semua di berkas ini" side="left">
                <button
                  class="hidden group-hover:flex p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
                  @click.stop="handleReplaceInFile(group)"
                >
                  <Replace class="w-3 h-3" />
                </button>
              </UiTooltip>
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
              class="group/item flex items-center justify-between px-2 py-0.5 hover:bg-[#181924] cursor-pointer transition-colors text-[11px] font-mono"
              @click="handleOpenMatch(item)"
            >
              <div class="flex items-baseline gap-2 min-w-0 flex-1 overflow-hidden">
                <span class="text-muted-foreground/60 text-[10px] flex-shrink-0 select-none">{{ item.line_number }}:</span>
                <span class="truncate text-foreground/90 leading-tight">
                  <template v-for="(seg, sIdx) in getHighlightedSegments(item.line_content)" :key="sIdx">
                    <mark
                      v-if="seg.isMatch"
                      class="bg-amber-500/30 text-amber-200 font-bold px-0.5 rounded-xs"
                    >{{ seg.text }}</mark>
                    <span v-else>{{ seg.text }}</span>
                  </template>
                </span>
              </div>

              <!-- Quick Single Replace Button on Hover -->
              <div class="hidden group-hover/item:flex items-center gap-1 flex-shrink-0 pl-1">
                <UiTooltip text="Ganti yang ini" side="left">
                  <button
                    class="p-0.5 rounded hover:bg-primary/20 text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                    @click.stop="handleReplaceSingle(item)"
                  >
                    <Check class="w-3 h-3" />
                  </button>
                </UiTooltip>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
