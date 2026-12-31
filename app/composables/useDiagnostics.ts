import { ref, shallowRef } from 'vue'

export interface DiagnosticEntry {
  at: number
  level: 'info' | 'warn' | 'error'
  scope: string
  message: string
}

const MAX_ENTRIES = 200
const MAX_MESSAGE_LEN = 2000

const entries = shallowRef<DiagnosticEntry[]>([])
const runtimeErrors = ref(0)

// Ring buffer error terakhir supaya bisa dilampirkan ke bug report
// tanpa perlu menggali DevTools manually.
export const useDiagnostics = () => {
  const log = (level: DiagnosticEntry['level'], scope: string, message: string) => {
    const safeMsg = message.length > MAX_MESSAGE_LEN ? `${message.slice(0, MAX_MESSAGE_LEN)}…` : message
    const entry: DiagnosticEntry = { at: Date.now(), level, scope, message: safeMsg }
    const current = entries.value
    if (current.length >= MAX_ENTRIES) {
      entries.value = [...current.slice(current.length - MAX_ENTRIES + 1), entry]
    } else {
      entries.value = [...current, entry]
    }
    if (level === 'error') runtimeErrors.value += 1
  }

  const info = (scope: string, message: string) => log('info', scope, message)
  const warn = (scope: string, message: string) => log('warn', scope, message)
  const error = (scope: string, message: string) => log('error', scope, message)

  const clear = () => {
    entries.value = []
    runtimeErrors.value = 0
  }

  const collectDebugInfo = (extra?: Record<string, unknown>): string => {
    const { settings } = useSettingsStore()
    const { workstations, activeWorkstationId } = useWorkspaceStore()
    const lines: string[] = [
      '===== MyTermin Debug Info =====',
      `Waktu: ${new Date().toISOString()}`,
      `User-Agent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'}`,
      `Platform: ${typeof navigator !== 'undefined' ? navigator.platform : 'n/a'}`,
      `Runtime errors: ${runtimeErrors.value}`,
      '',
      '--- Workstations ---',
      ...workstations.value.map(ws =>
        `  ${ws.name} [${ws.id}] layout=${ws.layout} folder=${ws.folderPath || '-'} terminals=${ws.terminals.length}`
      ),
      `  active=${activeWorkstationId.value}`,
      '',
      '--- Terminal ---',
      `  shell default: ${settings.value.defaultShell}`,
      `  font: ${settings.value.fontFamily} @ ${settings.value.fontSize}px`,
      `  theme: ${settings.value.theme}`,
      `  scrollback: ${settings.value.scrollback || 5000}`,
      `  webgl: ${settings.value.enableWebgl !== false}`,
      `  shellIntegration: ${settings.value.shellIntegration !== false}`,
      '',
      '--- Keybindings ---',
      ...Object.entries(settings.value.keybindings || {}).map(([k, v]) => `  ${k}: ${v}`),
      '',
      '--- Log (50 terakhir) ---',
      ...entries.value.slice(-50).map(e => `  [${new Date(e.at).toLocaleTimeString()}] ${e.level.toUpperCase()} ${e.scope}: ${e.message}`)
    ]

    if (extra) {
      lines.push('', '--- Extra ---', ...Object.entries(extra).map(([k, v]) => `  ${k}: ${String(v)}`))
    }

    return lines.join('\n')
  }

  return { entries, runtimeErrors, log, info, warn, error, clear, collectDebugInfo }
}
