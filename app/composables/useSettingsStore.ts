import { computed, type ComputedRef } from 'vue'
import {
  type TerminalSettings,
  type QuickCommand,
  type KeybindingConfig,
  type NotificationRule,
  DEFAULT_KEYBINDINGS,
  DEFAULT_NOTIFICATION_RULES
} from '~/types/terminal'

const SETTINGS_KEY = 'mytermin_settings_v1'

export const DEFAULT_QUICK_COMMANDS: QuickCommand[] = [
  { id: '1', label: 'Run OpenCode', command: 'opencode' },
  { id: '2', label: 'Run Codex', command: 'codex' },
  { id: '3', label: 'bun run dev', command: 'bun run dev' },
  { id: '4', label: 'npm run dev', command: 'npm run dev' },
  { id: '5', label: 'git status', command: 'git status' },
  { id: '6', label: 'Clear Screen', command: 'clear' }
]

const defaultSettings: TerminalSettings = {
  fontSize: 14,
  fontFamily: 'Cascadia Code, Consolas, "Courier New", monospace',
  fontLigatures: true,
  editorFontSize: 13,
  editorTabSize: 2,
  cursorStyle: 'bar',
  cursorBlink: true,
  theme: 'tokyoNight',
  defaultShell: 'powershell.exe',
  opacity: 0.95,
  scrollback: 5000,
  enableWebgl: true,
  enableNotifications: true,
  keybindings: { ...DEFAULT_KEYBINDINGS },
  autoRestoreSession: true,
  quickCommands: DEFAULT_QUICK_COMMANDS,
  startupPresetIds: [],
  shellIntegration: true,
  notificationRules: DEFAULT_NOTIFICATION_RULES,
  useProjectConfig: true,
  customTheme: null,
  firstRunDone: false,
  copyOnSelect: false,
  editorMinimap: true,
  editorAutoSave: 'off',
  editorAutoSaveDelay: 1500,
  editorRenderWhitespace: 'selection',
  editorRenderIndentGuides: true,
  restoreProjectEditorSession: true,
  closeToTray: false,
  audioBell: false,
  githubToken: '',
  gitlabToken: ''
}

const MODIFIER_LABELS: Record<string, string> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  shift: 'Shift',
  alt: 'Alt',
  option: 'Alt',
  meta: 'Win',
  os: 'Win',
  command: 'Win',
  cmd: 'Win'
}

const MODIFIER_ORDER = ['Ctrl', 'Shift', 'Alt', 'Win']

const PRETTY_KEYS: Record<string, string> = {
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  escape: 'Esc',
  ' ': 'Space',
  space: 'Space',
  enter: 'Enter',
  backspace: 'Backspace',
  delete: 'Delete',
  tab: 'Tab',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  home: 'Home',
  end: 'End',
  insert: 'Insert'
}

// Diserialakan ulang agar "ctrl + shift + t" dan "Ctrl+Shift+T" dianggap binding sama.
export const normalizeShortcut = (shortcut: string): string => {
  if (!shortcut) return ''
  const parts = shortcut
    .split('+')
    .map(p => p.trim())
    .filter(Boolean)
  const mods: string[] = []
  let key = ''
  for (const part of parts) {
    const lower = part.toLowerCase()
    const mod = MODIFIER_LABELS[lower]
    if (mod) {
      if (!mods.includes(mod)) mods.push(mod)
    } else {
      key = PRETTY_KEYS[lower] || (part.length === 1 ? part.toUpperCase() : part)
    }
  }
  mods.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b))
  return [...mods, key].filter(Boolean).join('+')
}

// Ubah event keyboard menjadi representasi shortcut yang bisa disimpan.
// Modifier saja tidak sah sebagai binding (harus ada tombol utama).
export const shortcutFromEvent = (e: KeyboardEvent): string | null => {
  const key = e.key
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS', 'AltGraph'].includes(key)) return null

  const mods: string[] = []
  if (e.ctrlKey) mods.push('Ctrl')
  if (e.shiftKey) mods.push('Shift')
  if (e.altKey) mods.push('Alt')
  if (e.metaKey) mods.push('Win')
  if (mods.length === 0) return null

  let main = PRETTY_KEYS[key.toLowerCase()]
  if (!main) {
    if (key.length === 1) main = key.toUpperCase()
    else if (/^F\d{1,2}$/.test(key)) main = key
    else if (e.code && e.code.startsWith('Key')) main = e.code.slice(3)
    else if (e.code && e.code.startsWith('Digit')) main = e.code.slice(5)
    else if (e.code && e.code.startsWith('Numpad')) main = e.code.slice(6)
    else main = key
  }

  mods.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b))
  return [...mods, main].join('+')
}

interface ParsedShortcut {
  ctrl: boolean
  shift: boolean
  alt: boolean
  meta: boolean
  rawKey: string
  normKey: string
  isSingleChar: boolean
  isDigit: boolean
}

const MODIFIER_TOKENS = new Set(['ctrl', 'control', 'shift', 'alt', 'option', 'meta', 'win', 'command', 'os', 'cmd'])
const parsedShortcutCache = new Map<string, ParsedShortcut | null>()

const parseShortcut = (shortcut: string): ParsedShortcut | null => {
  if (!shortcut) return null
  if (parsedShortcutCache.has(shortcut)) {
    return parsedShortcutCache.get(shortcut) ?? null
  }
  const parts = shortcut.toLowerCase().split('+').map(s => s.trim()).filter(Boolean)
  let ctrl = false
  let shift = false
  let alt = false
  let meta = false
  let rawKey = ''
  for (const p of parts) {
    if (p === 'ctrl' || p === 'control') ctrl = true
    else if (p === 'shift') shift = true
    else if (p === 'alt' || p === 'option') alt = true
    else if (p === 'meta' || p === 'win' || p === 'command' || p === 'os' || p === 'cmd') meta = true
    else if (!rawKey && !MODIFIER_TOKENS.has(p)) rawKey = p
  }
  if (!rawKey) {
    if (parsedShortcutCache.size > 200) parsedShortcutCache.clear()
    parsedShortcutCache.set(shortcut, null)
    return null
  }
  const parsed: ParsedShortcut = {
    ctrl,
    shift,
    alt,
    meta,
    rawKey,
    normKey: (PRETTY_KEYS[rawKey] || rawKey).toLowerCase(),
    isSingleChar: rawKey.length === 1,
    isDigit: rawKey.length === 1 && rawKey >= '0' && rawKey <= '9'
  }
  if (parsedShortcutCache.size > 200) parsedShortcutCache.clear()
  parsedShortcutCache.set(shortcut, parsed)
  return parsed
}

const matchesParsedShortcut = (e: KeyboardEvent, parsed: ParsedShortcut): boolean => {
  if (e.ctrlKey !== parsed.ctrl) return false
  if (e.shiftKey !== parsed.shift) return false
  if (e.altKey !== parsed.alt) return false
  if (e.metaKey !== parsed.meta) return false

  const rawEventKey = e.key.toLowerCase()
  const normEventKey = (PRETTY_KEYS[rawEventKey] || rawEventKey).toLowerCase()
  if (normEventKey === parsed.normKey || rawEventKey === parsed.rawKey) return true
  if (parsed.isSingleChar) {
    const code = e.code.toLowerCase()
    if (code === `key${parsed.rawKey}`) return true
    if (parsed.isDigit && (code === `digit${parsed.rawKey}` || code === `numpad${parsed.rawKey}`)) {
      return true
    }
  }
  return false
}

const DEFAULT_PARSED_SHORTCUTS: Partial<Record<keyof KeybindingConfig, ParsedShortcut | null>> = {}
for (const [k, v] of Object.entries(DEFAULT_KEYBINDINGS)) {
  DEFAULT_PARSED_SHORTCUTS[k as keyof KeybindingConfig] = parseShortcut(v)
}

export const matchesShortcut = (e: KeyboardEvent, shortcut: string): boolean => {
  const parsed = parseShortcut(shortcut)
  return parsed ? matchesParsedShortcut(e, parsed) : false
}

export const requestDesktopNotification = async () => {
  if (typeof window !== 'undefined' && 'Notification' in window) {
    if (Notification.permission === 'default') {
      try {
        await Notification.requestPermission()
      } catch {
        // Silent
      }
    }
  }
}

export const sendDesktopNotification = (title: string, body: string) => {
  if (typeof window !== 'undefined' && 'Notification' in window) {
    if (Notification.permission === 'granted') {
      try {
        new Notification(title, {
          body,
          icon: '/icons/icon.ico'
        })
      } catch {
        // Silent
      }
    }
  }
}

let sharedAudioCtx: AudioContext | null = null

export const getSharedAudioContext = (): AudioContext | null => {
  if (typeof window === 'undefined') return null
  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
    if (!AudioCtx) return null
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx()
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {})
    }
    return sharedAudioCtx
  } catch {
    return null
  }
}

export const playCompletionChime = () => {
  const ctx = getSharedAudioContext()
  if (!ctx) return
  try {
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(587.33, ctx.currentTime) // D5
    osc.frequency.setValueAtTime(880, ctx.currentTime + 0.08) // A5
    gain.gain.setValueAtTime(0.12, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.35)
  } catch {}
}

const isPlainObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

let settingsInitialized = false
let saveSettingsTimer: ReturnType<typeof setTimeout> | null = null
let latestSettingsRef: { value: TerminalSettings } | null = null
let settingsDirty = false
let cachedKbRef: KeybindingConfig | undefined
let cachedParsedKb: Partial<Record<keyof KeybindingConfig, ParsedShortcut | null>> | null = null
let singletonConflicts: ComputedRef<Record<string, string[]>> | null = null
let singletonHasActiveOutputRules: ComputedRef<boolean> | null = null

const getParsedActionShortcut = (
  keybindings: KeybindingConfig | undefined,
  action: keyof KeybindingConfig
): ParsedShortcut | null => {
  if (!keybindings) return DEFAULT_PARSED_SHORTCUTS[action] ?? null
  if (keybindings !== cachedKbRef || !cachedParsedKb) {
    cachedKbRef = keybindings
    const next: Partial<Record<keyof KeybindingConfig, ParsedShortcut | null>> = {}
    for (const [k, v] of Object.entries(keybindings)) {
      if (typeof v === 'string') {
        next[k as keyof KeybindingConfig] = parseShortcut(v)
      }
    }
    cachedParsedKb = next
  }
  const cached = cachedParsedKb[action]
  return cached !== undefined ? cached : (DEFAULT_PARSED_SHORTCUTS[action] ?? null)
}

const generateSettingsId = (prefix: string) =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const VALID_CURSOR_STYLES = new Set(['block', 'underline', 'bar'])
const VALID_AUTO_SAVE = new Set(['off', 'afterDelay', 'onFocusChange'])
const VALID_WHITESPACE = new Set(['none', 'boundary', 'selection', 'all'])
const VALID_RULE_KINDS = new Set(['keyword', 'regex', 'exit-code', 'terminal-name', 'duration'])

const sanitizeLoadedSettings = (parsed: Record<string, any>): Partial<TerminalSettings> => {
  const out: Partial<TerminalSettings> = { ...parsed }

  const clampOrDrop = (field: keyof TerminalSettings, min: number, max: number) => {
    const val = parsed[field]
    if (typeof val === 'number' && Number.isFinite(val)) {
      ;(out as any)[field] = Math.max(min, Math.min(max, val))
    } else {
      delete (out as any)[field]
    }
  }

  clampOrDrop('fontSize', 8, 32)
  clampOrDrop('editorFontSize', 10, 24)
  clampOrDrop('editorTabSize', 1, 8)
  clampOrDrop('scrollback', 1000, 50000)
  clampOrDrop('editorAutoSaveDelay', 500, 5000)
  clampOrDrop('opacity', 0.1, 1)

  if (!VALID_CURSOR_STYLES.has(parsed.cursorStyle)) delete out.cursorStyle
  if (!VALID_AUTO_SAVE.has(parsed.editorAutoSave)) delete out.editorAutoSave
  if (!VALID_WHITESPACE.has(parsed.editorRenderWhitespace)) delete out.editorRenderWhitespace

  const boolFields: (keyof TerminalSettings)[] = [
    'fontLigatures', 'cursorBlink', 'enableWebgl', 'enableNotifications',
    'autoRestoreSession', 'shellIntegration', 'useProjectConfig', 'firstRunDone',
    'copyOnSelect', 'editorMinimap', 'editorRenderIndentGuides',
    'restoreProjectEditorSession', 'closeToTray', 'audioBell'
  ]
  for (const field of boolFields) {
    if (parsed[field] !== undefined && typeof parsed[field] !== 'boolean') {
      delete (out as any)[field]
    }
  }

  const strFields: (keyof TerminalSettings)[] = [
    'fontFamily', 'theme', 'defaultShell', 'aiTool', 'aiCommand', 'githubToken', 'gitlabToken'
  ]
  for (const field of strFields) {
    if (parsed[field] !== undefined && typeof parsed[field] !== 'string') {
      delete (out as any)[field]
    }
  }

  if (parsed.startupPresetIds !== undefined) {
    out.startupPresetIds = Array.isArray(parsed.startupPresetIds)
      ? parsed.startupPresetIds.filter((id): id is string => typeof id === 'string')
      : []
  }

  if (parsed.customTheme !== undefined && parsed.customTheme !== null) {
    if (!isPlainObject(parsed.customTheme) || !isPlainObject(parsed.customTheme.theme)) {
      delete out.customTheme
    }
  }

  if (parsed.keybindings !== undefined) {
    if (isPlainObject(parsed.keybindings)) {
      const cleanKb: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed.keybindings)) {
        if (typeof v === 'string') cleanKb[k] = v
      }
      out.keybindings = { ...DEFAULT_KEYBINDINGS, ...cleanKb }
    } else {
      delete out.keybindings
    }
  }

  if (parsed.notificationRules !== undefined) {
    if (Array.isArray(parsed.notificationRules)) {
      out.notificationRules = parsed.notificationRules.filter((r: any) =>
        isPlainObject(r) &&
        typeof r.id === 'string' &&
        typeof r.label === 'string' &&
        VALID_RULE_KINDS.has(r.kind) &&
        typeof r.pattern === 'string' &&
        typeof r.enabled === 'boolean' &&
        typeof r.notifyOnSuccess === 'boolean' &&
        typeof r.cooldownSec === 'number' && Number.isFinite(r.cooldownSec)
      )
    } else {
      delete out.notificationRules
    }
  }

  // Preserve explicit empty array quickCommands: []
  if (parsed.quickCommands !== undefined) {
    if (Array.isArray(parsed.quickCommands)) {
      out.quickCommands = parsed.quickCommands.filter((q: any) =>
        isPlainObject(q) &&
        typeof q.id === 'string' &&
        typeof q.label === 'string' &&
        typeof q.command === 'string'
      )
    } else {
      delete out.quickCommands
    }
  }

  return out
}

const doSaveSettings = () => {
  if (typeof window === 'undefined' || !latestSettingsRef) return
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(latestSettingsRef.value))
    settingsDirty = false
  } catch (e) {
    console.error('Failed to save settings:', e)
  }
}

export const flushSettingsSave = () => {
  if (saveSettingsTimer) {
    clearTimeout(saveSettingsTimer)
    saveSettingsTimer = null
  }
  if (settingsDirty) {
    doSaveSettings()
  }
}

export const useSettingsStore = () => {
  const settings = useState<TerminalSettings>('terminal-settings', () => defaultSettings)
  latestSettingsRef = settings

  const initSettings = (force = false) => {
    if (typeof window === 'undefined' || (settingsInitialized && !force)) return
    settingsInitialized = true
    try {
      const raw = localStorage.getItem(SETTINGS_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (!isPlainObject(parsed)) return
        settings.value = {
          ...defaultSettings,
          ...sanitizeLoadedSettings(parsed)
        }
      }
    } catch (e) {
      console.error('Failed to load settings:', e)
    }
  }

  const isShortcut = (e: KeyboardEvent, action: keyof KeybindingConfig): boolean => {
    const parsed = getParsedActionShortcut(settings.value.keybindings, action)
    return parsed ? matchesParsedShortcut(e, parsed) : false
  }

  const updateSettings = (newSettings: Partial<TerminalSettings>) => {
    settings.value = { ...settings.value, ...newSettings }
    latestSettingsRef = settings
    settingsDirty = true
    if (typeof window !== 'undefined') {
      if (saveSettingsTimer) clearTimeout(saveSettingsTimer)
      saveSettingsTimer = setTimeout(() => {
        saveSettingsTimer = null
        if (settingsDirty) doSaveSettings()
      }, 250)
    }
  }

  const addQuickCommand = (label: string, command: string) => {
    const list = settings.value.quickCommands ?? DEFAULT_QUICK_COMMANDS
    const newItem: QuickCommand = {
      id: generateSettingsId('cmd'),
      label: label.trim(),
      command: command.trim()
    }
    updateSettings({ quickCommands: [...list, newItem] })
  }

  const removeQuickCommand = (id: string) => {
    const list = settings.value.quickCommands ?? DEFAULT_QUICK_COMMANDS
    updateSettings({ quickCommands: list.filter(item => item.id !== id) })
  }

  const resetQuickCommands = () => {
    updateSettings({ quickCommands: [...DEFAULT_QUICK_COMMANDS] })
  }

  const addNotificationRule = (rule?: Partial<NotificationRule>) => {
    const list = settings.value.notificationRules || []
    updateSettings({
      notificationRules: [
        ...list,
        {
          id: generateSettingsId('rule'),
          label: 'Rule Baru',
          kind: 'keyword',
          pattern: '',
          enabled: true,
          notifyOnSuccess: true,
          cooldownSec: 30,
          ...rule
        }
      ]
    })
  }

  const updateNotificationRule = (id: string, patch: Partial<NotificationRule>) => {
    const list = settings.value.notificationRules || []
    updateSettings({
      notificationRules: list.map(r => (r.id === id ? { ...r, ...patch } : r))
    })
  }

  const removeNotificationRule = (id: string) => {
    const list = settings.value.notificationRules || []
    updateSettings({ notificationRules: list.filter(r => r.id !== id) })
  }

  // Aksi yang memakai binding sama persis (termasuk default) — ditampilkan sebagai peringatan di Pengaturan.
  const computeConflicts = () => {
    const kb = { ...DEFAULT_KEYBINDINGS, ...(settings.value.keybindings || {}) }
    const map: Record<string, string[]> = {}
    for (const [action, combo] of Object.entries(kb)) {
      if (!combo) continue
      const normalized = normalizeShortcut(combo)
      if (!normalized) continue
      map[normalized] ||= []
      map[normalized]!.push(action)
    }
    const result: Record<string, string[]> = {}
    for (const [combo, actions] of Object.entries(map)) {
      if (actions.length > 1) result[combo] = actions
    }
    return result
  }

  const computeHasActiveOutputRules = () =>
    settings.value.enableNotifications !== false &&
    (settings.value.notificationRules || []).some(
      r => r.enabled && (r.kind === 'keyword' || r.kind === 'regex')
    )

  const findKeybindingConflicts =
    typeof window !== 'undefined'
      ? (singletonConflicts ||= computed<Record<string, string[]>>(computeConflicts))
      : computed<Record<string, string[]>>(computeConflicts)

  const hasActiveOutputRules =
    typeof window !== 'undefined'
      ? (singletonHasActiveOutputRules ||= computed<boolean>(computeHasActiveOutputRules))
      : computed<boolean>(computeHasActiveOutputRules)

  const exportSettingsJson = (): string => {
    const sanitized: TerminalSettings = {
      ...settings.value,
      githubToken: '',
      gitlabToken: ''
    }
    return JSON.stringify(sanitized, null, 2)
  }

  const importSettingsJson = (raw: string) => {
    const parsed = JSON.parse(raw)
    if (!isPlainObject(parsed)) {
      throw new Error('Format JSON pengaturan tidak valid: harus berupa objek.')
    }
    const sanitized = sanitizeLoadedSettings(parsed)
    const preservedGithubToken =
      typeof parsed.githubToken === 'string' && parsed.githubToken.trim()
        ? parsed.githubToken
        : settings.value.githubToken
    const preservedGitlabToken =
      typeof parsed.gitlabToken === 'string' && parsed.gitlabToken.trim()
        ? parsed.gitlabToken
        : settings.value.gitlabToken
    updateSettings({
      ...sanitized,
      githubToken: preservedGithubToken,
      gitlabToken: preservedGitlabToken,
      keybindings: isPlainObject(sanitized.keybindings)
        ? { ...DEFAULT_KEYBINDINGS, ...sanitized.keybindings }
        : { ...DEFAULT_KEYBINDINGS, ...(settings.value.keybindings || {}) }
    })
    flushSettingsSave()
  }

  return {
    settings,
    initSettings,
    updateSettings,
    flushSettingsSave,
    addQuickCommand,
    removeQuickCommand,
    resetQuickCommands,
    addNotificationRule,
    updateNotificationRule,
    removeNotificationRule,
    findKeybindingConflicts,
    hasActiveOutputRules,
    exportSettingsJson,
    importSettingsJson,
    isShortcut,
    requestDesktopNotification
  }
}
