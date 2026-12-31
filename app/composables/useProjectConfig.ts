import { invoke } from '@tauri-apps/api/core'
import type { ProjectConfig, TaskDefinition, EnvEntry } from '~/types/terminal'

const CONFIG_DIR = '.mytermin'
const CONFIG_FILE = 'project.json'

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
const normalizeRootKey = (p?: string | null) => (p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const joinRoot = (root: string, leaf: string) => {
  const cleanRoot = root.replace(/[\\/]+$/, '')
  const sep = cleanRoot.includes('\\') || /^[a-zA-Z]:/.test(cleanRoot) ? '\\' : '/'
  return `${cleanRoot}${sep}${leaf}`
}

// Module-level sequence guards & timer singleton agar lintas komponen tidak race / duplikat
let loadTasksSeq = 0
let loadConfigSeq = 0
let saveStateTimer: ReturnType<typeof setTimeout> | null = null

const parseEnvLine = (line: string): { key: string; value: string } | null => {
  let trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  if (/^export\s+/.test(trimmed)) {
    trimmed = trimmed.replace(/^export\s+/, '').trim()
  }
  const eq = trimmed.indexOf('=')
  if (eq <= 0) return null
  const key = trimmed.slice(0, eq).trim()
  if (!key) return null

  const rawValue = trimmed.slice(eq + 1).trim()
  if (rawValue.startsWith('"')) {
    let out = ''
    let closed = false
    for (let i = 1; i < rawValue.length; i++) {
      const ch = rawValue[i]!
      if (ch === '\\' && i + 1 < rawValue.length) {
        const next = rawValue[i + 1]!
        out += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next
        i++
      } else if (ch === '"') {
        closed = true
        break
      } else {
        out += ch
      }
    }
    return { key, value: closed ? out : rawValue.slice(1) }
  }
  if (rawValue.startsWith("'")) {
    const endQuote = rawValue.indexOf("'", 1)
    const value = endQuote >= 1 ? rawValue.slice(1, endQuote) : rawValue.slice(1)
    return { key, value }
  }

  // Unquoted value: potong inline comment `# ...` yang didahului spasi
  const commentIdx = rawValue.search(/\s+#/)
  const value = commentIdx >= 0 ? rawValue.slice(0, commentIdx).trim() : rawValue
  return { key, value }
}

// Task yang dibaca dari package.json / Makefile / justfile oleh backend Rust.
export const useTaskRunner = () => {
  const tasks = useState<TaskDefinition[]>('task-runner-tasks', () => [])
  const tasksRoot = useState<string>('task-runner-root', () => '')
  const isLoading = useState<boolean>('task-runner-loading', () => false)
  const lastError = useState<string | null>('task-runner-error', () => null)
  const { activeTerminalId, terminals } = useWorkspaceStore()
  const { writePty } = useTauriPty()

  const groupedTasks = computed(() => {
    const groups: Record<string, TaskDefinition[]> = {}
    for (const task of tasks.value) {
      const key = task.source || 'Lainnya'
      groups[key] ||= []
      groups[key]!.push(task)
    }
    return Object.entries(groups)
  })

  const loadTasks = async (root?: string, force = false) => {
    if (!root) {
      loadTasksSeq++
      tasks.value = []
      tasksRoot.value = ''
      lastError.value = null
      isLoading.value = false
      return
    }
    const targetKey = normalizeRootKey(root)
    if (!force && normalizeRootKey(tasksRoot.value) === targetKey && tasks.value.length > 0) return
    const seq = ++loadTasksSeq
    isLoading.value = true
    lastError.value = null
    try {
      if (!isTauri()) {
        if (seq !== loadTasksSeq) return
        tasks.value = []
        tasksRoot.value = root
        return
      }
      const result = await invoke<TaskDefinition[]>('discover_tasks', { rootPath: root })
      if (seq !== loadTasksSeq) return
      tasks.value = result || []
      tasksRoot.value = root
    } catch (e) {
      if (seq !== loadTasksSeq) return
      lastError.value = e instanceof Error ? e.message : String(e)
      tasks.value = []
    } finally {
      if (seq === loadTasksSeq) {
        isLoading.value = false
      }
    }
  }

  // Task dikirim ke terminal aktif (bukan spawn proses terpisah) supaya
  // output-nya masuk buffer terminal dan bisa searched.
  const runTask = async (task: TaskDefinition) => {
    const termId = activeTerminalId.value || terminals.value[0]?.id
    if (!termId) return { ok: false, error: 'Tidak ada terminal aktif' }
    const command = task.command.endsWith('\r') ? task.command : `${task.command}\r`
    try {
      await writePty(termId, command)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  const runCommand = async (command: string) => {
    const termId = activeTerminalId.value || terminals.value[0]?.id
    if (!termId) return { ok: false, error: 'Tidak ada terminal aktif' }
    try {
      await writePty(termId, command.endsWith('\r') ? command : `${command}\r`)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  return { tasks, tasksRoot, isLoading, lastError, groupedTasks, loadTasks, runTask, runCommand }
}

// Konfigurasi project (.mytermin/project.json) — ikut di-commit ke repo
// supaya environment kerja bisa dibagikan antar developer.
export const useProjectConfig = () => {
  const config = useState<ProjectConfig | null>('project-config', () => null)
  const configPath = useState<string>('project-config-path', () => '')
  const envEntries = useState<EnvEntry[]>('project-env-entries', () => [])
  const saveState = useState<'idle' | 'saving' | 'saved' | 'error'>('project-config-save-state', () => 'idle')

  const configDirPath = (root: string) => joinRoot(root, CONFIG_DIR)
  const fullConfigPath = (root: string) => joinRoot(configDirPath(root), CONFIG_FILE)

  const loadConfig = async (root?: string) => {
    const seq = ++loadConfigSeq
    if (!root || !isTauri()) {
      config.value = null
      configPath.value = ''
      envEntries.value = []
      return null
    }
    const path = fullConfigPath(root)
    try {
      const raw = await invoke<string>('read_file_content', { path })
      if (seq !== loadConfigSeq) return null
      const parsed = JSON.parse(raw) as ProjectConfig
      config.value = parsed
      configPath.value = path
      envEntries.value = Object.entries(parsed.env || {}).map(([key, value]) => ({
        key,
        value: String(value),
        isSecret: /secret|token|key|password/i.test(key)
      }))
      return parsed
    } catch {
      if (seq !== loadConfigSeq) return null
      // Project tanpa .mytermin/project.json bukan error.
      config.value = null
      configPath.value = path
      envEntries.value = []
      return null
    }
  }

  const saveConfig = async (root: string) => {
    if (!root || !config.value || !isTauri()) return false
    saveState.value = 'saving'
    try {
      const dir = configDirPath(root)
      try {
        await invoke('create_dir', { path: dir })
      } catch {
        // Folder sudah ada.
      }
      await invoke('save_file_content', {
        path: fullConfigPath(root),
        content: `${JSON.stringify(config.value, null, 2)}\n`
      })
      configPath.value = fullConfigPath(root)
      saveState.value = 'saved'
      if (saveStateTimer) clearTimeout(saveStateTimer)
      saveStateTimer = setTimeout(() => {
        saveState.value = 'idle'
        saveStateTimer = null
      }, 2000)
      return true
    } catch (e) {
      saveState.value = 'error'
      console.error('Gagal menyimpan project config:', e)
      return false
    }
  }

  const setEnvValue = (key: string, value: string) => {
    const trimmedKey = key.trim()
    if (!trimmedKey) return
    const existing = envEntries.value.find(e => e.key === trimmedKey)
    if (existing) {
      existing.value = value
    } else {
      envEntries.value = [
        ...envEntries.value,
        { key: trimmedKey, value, isSecret: /secret|token|key|password/i.test(trimmedKey) }
      ]
    }
  }

  const removeEnvValue = (key: string) => {
    envEntries.value = envEntries.value.filter(e => e.key !== key)
  }

  // Env yang dikirim ke PTY baru. Nilai secret ikut, tapi ditampilkan masked di UI.
  const envMap = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {}
    for (const entry of envEntries.value) {
      if (entry.key.trim()) out[entry.key.trim()] = entry.value
    }
    return out
  })

  // .env project dibaca dan digabungkan (merge) ke envEntries agar entry project.json tidak hilang.
  const loadEnvFile = async (root: string) => {
    if (!root || !isTauri()) return []
    const seq = loadConfigSeq
    for (const candidate of ['.env', '.env.local', '.env.development']) {
      try {
        const raw = await invoke<string>('read_file_content', { path: joinRoot(root, candidate) })
        if (seq !== loadConfigSeq) return []
        const parsed: EnvEntry[] = []
        for (const line of raw.split(/\r?\n/)) {
          const item = parseEnvLine(line)
          if (!item) continue
          parsed.push({
            key: item.key,
            value: item.value,
            isSecret: /secret|token|key|password/i.test(item.key)
          })
        }
        if (parsed.length > 0) {
          const merged = new Map<string, EnvEntry>()
          for (const entry of envEntries.value) {
            merged.set(entry.key, entry)
          }
          for (const entry of parsed) {
            merged.set(entry.key, entry)
          }
          envEntries.value = Array.from(merged.values())
          if (config.value) config.value.envFile = candidate
          return parsed
        }
      } catch {
        // File tidak ada — coba kandidat berikutnya.
      }
    }
    return []
  }

  // Peringatan bila .env punya key sensitif yang belum masuk .gitignore.
  const checkEnvSecretExposure = async (root: string) => {
    if (!root || !isTauri()) return []
    let ignore = ''
    try {
      ignore = await invoke<string>('read_file_content', { path: joinRoot(root, '.gitignore') })
    } catch {
      return envEntries.value.filter(e => e.isSecret).map(e => e.key)
    }
    const ignoreLines = ignore
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))

    const envIgnored = ignoreLines.some(clean => (
      clean === '.env' ||
      clean === '/.env' ||
      clean === '*.env' ||
      clean === '**/.env' ||
      clean === '*' ||
      clean === '/*'
    ))
    if (envIgnored) return []

    return envEntries.value
      .filter(e => e.isSecret)
      .filter(e => !ignoreLines.some(clean => clean.includes(`${e.key}=`)))
      .map(e => e.key)
  }

  const reset = () => {
    loadConfigSeq++
    if (saveStateTimer) {
      clearTimeout(saveStateTimer)
      saveStateTimer = null
    }
    config.value = null
    configPath.value = ''
    envEntries.value = []
    saveState.value = 'idle'
  }

  return {
    config,
    configPath,
    envEntries,
    envMap,
    saveState,
    loadConfig,
    saveConfig,
    setEnvValue,
    removeEnvValue,
    loadEnvFile,
    checkEnvSecretExposure,
    reset
  }
}
