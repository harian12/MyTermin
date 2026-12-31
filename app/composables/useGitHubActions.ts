import { computed } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { GitHubActionRun, GitHubActionJob, GitHubActionStep } from '~/types/terminal'

export type GitCiProvider = 'github' | 'gitlab' | 'unknown'

export interface RemoteRepoInfo {
  provider: GitCiProvider
  host: string
  owner: string
  repo: string
  projectPath: string
  encodedPath: string
  remoteUrl: string
}

const isTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export const parseGitRemote = (url: string): RemoteRepoInfo | null => {
  if (!url) return null
  const clean = url.trim()

  let host = ''
  let path = ''

  // Format SCP: git@host:group/project(.git) atau git@host:2222/group/project(.git)
  const sshScpMatch = clean.match(/^[a-zA-Z0-9_\-]+@([a-zA-Z0-9.\-]+):(.+?)(?:\.git)?(?:\/)?$/)
  if (sshScpMatch && sshScpMatch[1] && sshScpMatch[2]) {
    host = sshScpMatch[1].toLowerCase()
    path = sshScpMatch[2].replace(/^\/+/, '')
    // Jika ada prefix port numerik pada URL SCP (mis. git@selfhost:2222/org/repo)
    const portPrefixMatch = path.match(/^\d{2,5}\/(.+\/.+)$/)
    if (portPrefixMatch && portPrefixMatch[1]) {
      path = portPrefixMatch[1]
    }
  } else {
    // Format URL: http(s):// atau ssh://
    try {
      const normalized = clean.startsWith('ssh://') ? clean.replace('ssh://', 'http://') : clean
      const parsedUrl = new URL(normalized)
      host = parsedUrl.hostname.toLowerCase()
      path = parsedUrl.pathname.replace(/^\/+/, '').replace(/\.git\/?$/, '')
    } catch {
      return null
    }
  }

  if (!host || !path) return null

  let provider: GitCiProvider = 'unknown'
  if (host === 'github.com') {
    provider = 'github'
  } else if (host === 'gitlab.com' || host.includes('gitlab')) {
    provider = 'gitlab'
  }

  const parts = path.split('/')
  const repo = parts[parts.length - 1] || ''
  const owner = parts.slice(0, -1).join('/') || ''

  return {
    provider,
    host,
    owner,
    repo,
    projectPath: path,
    encodedPath: encodeURIComponent(path),
    remoteUrl: url
  }
}

// Kompatibilitas mundur
export const parseGitHubRemote = (url: string) => parseGitRemote(url)

let pollTimer: ReturnType<typeof setInterval> | null = null
let cachedRepoPath = ''
let detectSeq = 0
let fetchSeq = 0
let jobsSeq = 0
let activePollRunId = 0
const CLI_CACHE_TTL_MS = 60_000
const cliAvailabilityCache: Partial<Record<GitCiProvider, { available: boolean; checkedAt: number }>> = {}
const activeControllers = new Set<AbortController>()

const abortAllRequests = () => {
  for (const controller of activeControllers) {
    try {
      controller.abort()
    } catch {
      // Ignore abort errors
    }
  }
  activeControllers.clear()
}

const fetchWithTimeout = async (
  url: string,
  options: RequestInit = {},
  timeoutMs = 15000
): Promise<Response> => {
  const controller = new AbortController()
  activeControllers.add(controller)
  const timeoutId = setTimeout(() => {
    controller.abort()
  }, timeoutMs)

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    })
  } finally {
    clearTimeout(timeoutId)
    activeControllers.delete(controller)
  }
}

const isAbortError = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false
  return (err as { name?: string }).name === 'AbortError'
}

const normRepoPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

const isSafeHttpUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export const useGitHubActions = () => {
  const { activeWorkstation } = useWorkspaceStore()
  const { settings } = useSettingsStore()

  const runs = useState<GitHubActionRun[]>('github-actions-runs', () => [])
  const selectedRun = useState<GitHubActionRun | null>('github-actions-selected-run', () => null)
  const jobs = useState<GitHubActionJob[]>('github-actions-jobs', () => [])
  const isLoadingRuns = useState<boolean>('github-actions-loading-runs', () => false)
  const isLoadingJobs = useState<boolean>('github-actions-loading-jobs', () => false)
  const isActionBusy = useState<boolean>('github-actions-busy', () => false)
  const errorMsg = useState<string | null>('github-actions-error', () => null)
  const repoInfo = useState<RemoteRepoInfo | null>('github-actions-repo-info', () => null)
  const activeBranchFilter = useState<string>('github-actions-branch-filter', () => 'all')
  const isCliAvailable = useState<boolean>('github-actions-cli-avail', () => false)
  const dataSource = useState<'cli' | 'api' | null>('github-actions-data-source', () => null)

  const autoRefreshEnabled = useState<boolean>('github-actions-auto-refresh-pref', () => true)
  const isPollingActive = useState<boolean>('github-actions-polling-active', () => false)
  const isSyncingLive = useState<boolean>('github-actions-syncing-live', () => false)
  const pollCountdown = useState<number>('github-actions-poll-countdown', () => 6)
  const lastSyncTime = useState<string>('github-actions-last-sync-time', () => '')

  const currentRepoPath = () => activeWorkstation.value?.folderPath || ''

  const resetRepoState = () => {
    detectSeq++
    fetchSeq++
    jobsSeq++
    activePollRunId++
    abortAllRequests()
    runs.value = []
    selectedRun.value = null
    jobs.value = []
    errorMsg.value = null
    repoInfo.value = null
    dataSource.value = null
    isLoadingRuns.value = false
    isLoadingJobs.value = false
    isSyncingLive.value = false
    cachedRepoPath = ''
  }

  const resetCliCache = () => {
    delete cliAvailabilityCache.github
    delete cliAvailabilityCache.gitlab
    delete cliAvailabilityCache.unknown
  }

  const runningCount = computed(() => {
    return runs.value.filter((r) => r.status === 'in_progress' || r.status === 'queued').length
  })

  const resolveToken = async (host: string, customToken?: string): Promise<string> => {
    if (customToken && customToken.trim()) {
      return customToken.trim()
    }
    if (isTauri()) {
      try {
        const autoToken = await invoke<string>('git_get_credential_token', { host })
        if (autoToken && autoToken.trim()) {
          return autoToken.trim()
        }
      } catch {
        // Fallback
      }
    }
    return ''
  }

  const detectRepo = async (path?: string): Promise<RemoteRepoInfo | null> => {
    const targetPath = path || currentRepoPath()
    const normTarget = normRepoPath(targetPath)
    if (!targetPath || !isTauri()) {
      resetRepoState()
      return null
    }

    if (cachedRepoPath && cachedRepoPath !== normTarget) {
      resetRepoState()
    }

    const seq = ++detectSeq
    try {
      const url = await invoke<string>('git_get_remote_url', { repoPath: targetPath })
      if (seq !== detectSeq || normRepoPath(currentRepoPath()) !== normTarget) return null
      const parsed = parseGitRemote(url)
      if (parsed) {
        repoInfo.value = parsed
        cachedRepoPath = normTarget
        return repoInfo.value
      } else {
        repoInfo.value = null
        cachedRepoPath = normTarget
        errorMsg.value = `Remote URL bukan repositori GitHub atau GitLab yang valid: ${url}`
        return null
      }
    } catch (e: any) {
      if (seq !== detectSeq || normRepoPath(currentRepoPath()) !== normTarget) return null
      repoInfo.value = null
      cachedRepoPath = normTarget
      errorMsg.value = `Gagal membaca remote origin: ${e?.message || e}`
      return null
    }
  }

  const checkCliAvailable = async (provider: GitCiProvider, forceRefresh = false): Promise<boolean> => {
    if (!isTauri()) return false
    const cached = cliAvailabilityCache[provider]
    if (!forceRefresh && cached && Date.now() - cached.checkedAt < CLI_CACHE_TTL_MS) {
      isCliAvailable.value = cached.available
      return cached.available
    }
    try {
      let avail = false
      if (provider === 'github') {
        avail = await invoke<boolean>('gh_is_available')
      } else if (provider === 'gitlab') {
        avail = await invoke<boolean>('glab_is_available')
      }
      cliAvailabilityCache[provider] = { available: avail, checkedAt: Date.now() }
      isCliAvailable.value = avail
      return avail
    } catch {
      cliAvailabilityCache[provider] = { available: false, checkedAt: Date.now() }
      isCliAvailable.value = false
      return false
    }
  }

  const mapGitLabStatus = (st: string): { status: string; conclusion: string | null } => {
    switch (st) {
      case 'success':
        return { status: 'completed', conclusion: 'success' }
      case 'failed':
        return { status: 'completed', conclusion: 'failure' }
      case 'canceled':
      case 'cancelled':
        return { status: 'completed', conclusion: 'cancelled' }
      case 'skipped':
        return { status: 'completed', conclusion: 'skipped' }
      case 'running':
        return { status: 'in_progress', conclusion: null }
      case 'pending':
      case 'created':
      case 'preparing':
      case 'waiting_for_resource':
      case 'manual':
      case 'scheduled':
        return { status: 'queued', conclusion: null }
      default:
        return { status: st || 'unknown', conclusion: null }
    }
  }

  const fetchRuns = async (branch?: string, silent = false, forceRefreshCli = false) => {
    const path = currentRepoPath()
    const normPath = normRepoPath(path)
    if (!path) {
      resetRepoState()
      if (!silent) errorMsg.value = 'Workstation belum memilih folder proyek.'
      return
    }

    if (cachedRepoPath && cachedRepoPath !== normPath) {
      resetRepoState()
    }

    const seq = ++fetchSeq
    if (!silent) {
      isLoadingRuns.value = true
      errorMsg.value = null
    }

    try {
      const repo = (repoInfo.value && cachedRepoPath === normPath) ? repoInfo.value : (await detectRepo(path))
      if (seq !== fetchSeq || normRepoPath(currentRepoPath()) !== normPath) return
      if (!repo) {
        if (!silent) isLoadingRuns.value = false
        return
      }

      if (forceRefreshCli) {
        resetCliCache()
      }
      await checkCliAvailable(repo.provider, forceRefreshCli)
      if (seq !== fetchSeq || normRepoPath(currentRepoPath()) !== normPath) return

      let nextRuns: GitHubActionRun[] | null = null
      let nextSource: 'cli' | 'api' | null = null

      // ========================
      // 1. GITHUB ACTIONS FLOW
      // ========================
      if (repo.provider === 'github') {
        let cliSuccess = false
        if (isCliAvailable.value) {
          try {
            const cliRaw = await invoke<string>('gh_run_list', {
              repoPath: path,
              branch: branch && branch !== 'all' ? branch : null,
              limit: 30
            })
            const parsedList = JSON.parse(cliRaw)
            if (Array.isArray(parsedList)) {
              nextRuns = parsedList.map((item: any) => ({
                id: item.databaseId || item.id,
                name: item.workflowName || item.name || 'Workflow Run',
                displayTitle: item.displayTitle || item.name || `#${item.number}`,
                headBranch: item.headBranch || '',
                headSha: item.headSha || '',
                event: item.event || '',
                status: item.status || 'unknown',
                conclusion: item.conclusion || null,
                createdAt: item.createdAt || '',
                updatedAt: item.updatedAt || '',
                url: item.url || '',
                runNumber: item.number || 0
              }))
              nextSource = 'cli'
              cliSuccess = true
            }
          } catch {
            cliSuccess = false
          }
        }

        if (!cliSuccess) {
          let apiUrl = `https://api.github.com/repos/${repo.projectPath}/actions/runs?per_page=30&_t=${Date.now()}`
          if (branch && branch !== 'all') {
            apiUrl += `&branch=${encodeURIComponent(branch)}`
          }

          const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'MyTermin'
          }
          const token = await resolveToken(repo.host, settings.value.githubToken)
          if (token) {
            headers['Authorization'] = `Bearer ${token}`
          }

          const res = await fetchWithTimeout(apiUrl, { headers, cache: 'no-store' })
          if (!res.ok) {
            if (res.status === 404) {
              throw new Error(`Repositori ${repo.projectPath} tidak ditemukan atau private (masukkan GitHub Token di Pengaturan).`)
            } else if (res.status === 403 || res.status === 401) {
              throw new Error(`Rate limit terlampaui atau autentikasi ditolak. Masukkan GitHub Token di Pengaturan.`)
            } else {
              throw new Error(`GitHub API HTTP ${res.status}: ${res.statusText}`)
            }
          }

          const data = await res.json()
          nextRuns = (data.workflow_runs || []).map((r: any) => ({
            id: r.id,
            name: r.name || 'Workflow Run',
            displayTitle: r.display_title || r.name || `#${r.run_number}`,
            headBranch: r.head_branch || '',
            headSha: r.head_sha || '',
            event: r.event || '',
            status: r.status || 'unknown',
            conclusion: r.conclusion || null,
            createdAt: r.created_at || '',
            updatedAt: r.updated_at || '',
            url: r.html_url || '',
            runNumber: r.run_number || 0,
            actorName: r.actor?.login,
            actorAvatar: r.actor?.avatar_url
          }))
          nextSource = 'api'
        }
      }
      // ========================
      // 2. GITLAB CI/CD FLOW
      // ========================
      else if (repo.provider === 'gitlab') {
        let cliSuccess = false
        if (isCliAvailable.value) {
          try {
            const cliRaw = await invoke<string>('glab_pipeline_list', {
              repoPath: path,
              limit: 30
            })
            const parsedList = JSON.parse(cliRaw)
            if (Array.isArray(parsedList)) {
              const mapped = parsedList.map((item: any) => {
                const norm = mapGitLabStatus(item.status)
                return {
                  id: item.id,
                  name: `Pipeline #${item.iid || item.id}`,
                  displayTitle: `Pipeline #${item.iid || item.id} (${item.ref || 'branch'})`,
                  headBranch: item.ref || '',
                  headSha: item.sha || '',
                  event: item.source || 'pipeline',
                  status: norm.status,
                  conclusion: norm.conclusion,
                  createdAt: item.created_at || item.createdAt || '',
                  updatedAt: item.updated_at || item.updatedAt || '',
                  url: item.web_url || item.webUrl || '',
                  runNumber: item.iid || item.id
                }
              })
              nextRuns = (branch && branch !== 'all')
                ? mapped.filter((r) => r.headBranch === branch)
                : mapped
              nextSource = 'cli'
              cliSuccess = true
            }
          } catch {
            cliSuccess = false
          }
        }

        if (!cliSuccess) {
          let apiUrl = `https://${repo.host}/api/v4/projects/${repo.encodedPath}/pipelines?per_page=30&_t=${Date.now()}`
          if (branch && branch !== 'all') {
            apiUrl += `&ref=${encodeURIComponent(branch)}`
          }

          const headers: Record<string, string> = {
            Accept: 'application/json'
          }
          const token = await resolveToken(repo.host, settings.value.gitlabToken)
          if (token) {
            headers['PRIVATE-TOKEN'] = token
          }

          const res = await fetchWithTimeout(apiUrl, { headers, cache: 'no-store' })
          if (!res.ok) {
            if (res.status === 404) {
              throw new Error(`Project GitLab ${repo.projectPath} tidak ditemukan atau private (masukkan GitLab Token di Pengaturan).`)
            } else if (res.status === 401 || res.status === 403) {
              throw new Error(`Autentikasi GitLab ditolak. Masukkan GitLab Personal Access Token di Pengaturan.`)
            } else {
              throw new Error(`GitLab API HTTP ${res.status}: ${res.statusText}`)
            }
          }

          const data = await res.json()
          if (Array.isArray(data)) {
            nextRuns = data.map((p: any) => {
              const norm = mapGitLabStatus(p.status)
              return {
                id: p.id,
                name: p.name || `Pipeline #${p.iid || p.id}`,
                displayTitle: `Pipeline #${p.iid || p.id} (${p.ref})`,
                headBranch: p.ref || '',
                headSha: p.sha || '',
                event: p.source || 'pipeline',
                status: norm.status,
                conclusion: norm.conclusion,
                createdAt: p.created_at || '',
                updatedAt: p.updated_at || '',
                url: p.web_url || '',
                runNumber: p.iid || p.id
              }
            })
            nextSource = 'api'
          }
        }
      } else {
        throw new Error(`Remote repository (${repo.host}) bukan GitHub atau GitLab.`)
      }

      if (seq !== fetchSeq || normRepoPath(currentRepoPath()) !== normPath) return

      errorMsg.value = null
      if (nextRuns !== null) {
        runs.value = nextRuns
      }
      if (nextSource !== null) {
        dataSource.value = nextSource
      }

      // Auto-pilih run pertama atau sinkronkan run yang terpilih
      if (runs.value.length > 0 && !selectedRun.value) {
        await selectRun(runs.value[0] || null, silent)
      } else if (selectedRun.value) {
        const found = runs.value.find((r) => r.id === selectedRun.value?.id)
        if (found) {
          selectedRun.value = found
          // Selalu perbarui status jobs pada run terpilih agar step tidak membeku di status lama
          await selectRun(found, true)
        } else {
          selectedRun.value = runs.value[0] || null
          if (selectedRun.value) {
            await selectRun(selectedRun.value, silent)
          } else {
            jobs.value = []
          }
        }
      }
    } catch (e: any) {
      if (seq !== fetchSeq || normRepoPath(currentRepoPath()) !== normPath) return
      if (isAbortError(e)) return
      if (!silent) {
        errorMsg.value = e?.message || String(e)
        runs.value = []
      }
    } finally {
      if (!silent && seq === fetchSeq) {
        isLoadingRuns.value = false
      }
    }
  }

  const selectRun = async (run: GitHubActionRun | null, silent = false) => {
    const seq = ++jobsSeq
    const path = currentRepoPath()
    const normPath = normRepoPath(path)
    selectedRun.value = run
    if (!silent) {
      jobs.value = []
      isLoadingJobs.value = true
    }
    if (!run) {
      if (!silent) isLoadingJobs.value = false
      return
    }

    try {
      const repo = repoInfo.value
      if (!repo) return

      let nextJobs: GitHubActionJob[] | null = null

      // ========================
      // 1. GITHUB JOBS
      // ========================
      if (repo.provider === 'github') {
        let cliJobsSuccess = false
        if (dataSource.value === 'cli' && path) {
          try {
            const cliRaw = await invoke<string>('gh_run_view_jobs', {
              repoPath: path,
              runId: run.id
            })
            const parsed = JSON.parse(cliRaw)
            if (parsed && Array.isArray(parsed.jobs)) {
              nextJobs = parsed.jobs.map((j: any) => ({
                id: j.databaseId || j.id,
                name: j.name,
                status: j.status,
                conclusion: j.conclusion || null,
                startedAt: j.startedAt,
                completedAt: j.completedAt,
                url: j.url,
                steps: (j.steps || []).map((s: any, idx: number) => ({
                  name: s.name,
                  status: s.status,
                  conclusion: s.conclusion || null,
                  number: s.number || idx + 1
                }))
              }))
              cliJobsSuccess = true
            }
          } catch {
            cliJobsSuccess = false
          }
        }

        if (!cliJobsSuccess) {
          const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'MyTermin'
          }
          const token = await resolveToken(repo.host, settings.value.githubToken)
          if (token) {
            headers['Authorization'] = `Bearer ${token}`
          }

          const res = await fetchWithTimeout(`https://api.github.com/repos/${repo.projectPath}/actions/runs/${run.id}/jobs?_t=${Date.now()}`, {
            headers,
            cache: 'no-store'
          })
          if (res.ok) {
            const data = await res.json()
            nextJobs = (data.jobs || []).map((j: any) => ({
              id: j.id,
              name: j.name,
              status: j.status,
              conclusion: j.conclusion || null,
              startedAt: j.started_at,
              completedAt: j.completed_at,
              url: j.html_url,
              steps: (j.steps || []).map((s: any) => ({
                name: s.name,
                status: s.status,
                conclusion: s.conclusion || null,
                number: s.number
              }))
            }))
          }
        }
      }
      // ========================
      // 2. GITLAB JOBS
      // ========================
      else if (repo.provider === 'gitlab') {
        const headers: Record<string, string> = {
          Accept: 'application/json'
        }
        const token = await resolveToken(repo.host, settings.value.gitlabToken)
        if (token) {
          headers['PRIVATE-TOKEN'] = token
        }

        const res = await fetchWithTimeout(`https://${repo.host}/api/v4/projects/${repo.encodedPath}/pipelines/${run.id}/jobs?_t=${Date.now()}`, {
          headers,
          cache: 'no-store'
        })
        if (res.ok) {
          const data = await res.json()
          if (Array.isArray(data)) {
            nextJobs = data.map((j: any) => {
              const norm = mapGitLabStatus(j.status)
              return {
                id: j.id,
                name: j.stage ? `[${j.stage}] ${j.name}` : j.name,
                status: norm.status,
                conclusion: norm.conclusion,
                startedAt: j.started_at,
                completedAt: j.finished_at,
                url: j.web_url,
                steps: []
              }
            })
          }
        }
      }

      if (seq !== jobsSeq || normRepoPath(currentRepoPath()) !== normPath) return
      if (nextJobs !== null) {
        jobs.value = nextJobs
      }
    } catch (e: any) {
      if (!silent && seq === jobsSeq && !isAbortError(e)) {
        jobs.value = []
      }
    } finally {
      if (!silent && seq === jobsSeq) {
        isLoadingJobs.value = false
      }
    }
  }

  const startPolling = (intervalSec = 6) => {
    stopPolling()
    isPollingActive.value = true
    pollCountdown.value = intervalSec

    pollTimer = setInterval(async () => {
      if (!isPollingActive.value) return
      if (typeof document !== 'undefined' && document.hidden) return
      const path = currentRepoPath()
      if (!path) return

      // Jangan kurangi countdown saat proses sinkronisasi sedang berjalan
      if (isSyncingLive.value) return

      if (pollCountdown.value > 1) {
        pollCountdown.value--
        return
      }

      // Hit countdown 1 -> 0: Mulai proses sinkronisasi fresh
      const pollId = ++activePollRunId
      pollCountdown.value = 0
      isSyncingLive.value = true
      try {
        // fetchRuns sudah otomatis memanggil selectRun untuk run terpilih
        await fetchRuns(activeBranchFilter.value, true)
        if (pollId === activePollRunId && isPollingActive.value) {
          const now = new Date()
          lastSyncTime.value = now.toLocaleTimeString(undefined, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
          })
        }
      } catch {
        // silent
      } finally {
        if (pollId === activePollRunId) {
          isSyncingLive.value = false
          pollCountdown.value = intervalSec
        }
      }
    }, 1000)
  }

  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    activePollRunId++
    abortAllRequests()
    isPollingActive.value = false
    isSyncingLive.value = false
  }

  const rerunRun = async (runId: number): Promise<{ ok: boolean; error?: string }> => {
    isActionBusy.value = true
    const path = currentRepoPath()
    const repo = repoInfo.value
    if (!repo) {
      isActionBusy.value = false
      return { ok: false, error: 'Repositori belum terdeteksi.' }
    }

    try {
      if (repo.provider === 'github') {
        if (dataSource.value === 'cli' && path) {
          await invoke('gh_run_rerun', { repoPath: path, runId })
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }

        const token = await resolveToken(repo.host, settings.value.githubToken)
        if (!token) {
          return { ok: false, error: 'GitHub Token belum dikonfigurasi dan gh CLI tidak tersedia.' }
        }
        const res = await fetchWithTimeout(`https://api.github.com/repos/${repo.projectPath}/actions/runs/${runId}/rerun`, {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'MyTermin',
            Authorization: `Bearer ${token}`
          }
        })
        if (res.ok) {
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }
        return { ok: false, error: `GitHub API HTTP ${res.status}: ${res.statusText}` }
      } else if (repo.provider === 'gitlab') {
        if (dataSource.value === 'cli' && path) {
          await invoke('glab_pipeline_retry', { repoPath: path, pipelineId: runId })
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }

        const token = await resolveToken(repo.host, settings.value.gitlabToken)
        if (!token) {
          return { ok: false, error: 'GitLab Token belum dikonfigurasi dan glab CLI tidak tersedia.' }
        }
        const res = await fetchWithTimeout(`https://${repo.host}/api/v4/projects/${repo.encodedPath}/pipelines/${runId}/retry`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'PRIVATE-TOKEN': token
          }
        })
        if (res.ok) {
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }
        return { ok: false, error: `GitLab API HTTP ${res.status}: ${res.statusText}` }
      }
      return { ok: false, error: `Provider ${repo.provider} tidak didukung.` }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) }
    } finally {
      isActionBusy.value = false
    }
  }

  const cancelRun = async (runId: number): Promise<{ ok: boolean; error?: string }> => {
    isActionBusy.value = true
    const path = currentRepoPath()
    const repo = repoInfo.value
    if (!repo) {
      isActionBusy.value = false
      return { ok: false, error: 'Repositori belum terdeteksi.' }
    }

    try {
      if (repo.provider === 'github') {
        if (dataSource.value === 'cli' && path) {
          await invoke('gh_run_cancel', { repoPath: path, runId })
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }

        const token = await resolveToken(repo.host, settings.value.githubToken)
        if (!token) {
          return { ok: false, error: 'GitHub Token belum dikonfigurasi dan gh CLI tidak tersedia.' }
        }
        const res = await fetchWithTimeout(`https://api.github.com/repos/${repo.projectPath}/actions/runs/${runId}/cancel`, {
          method: 'POST',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'MyTermin',
            Authorization: `Bearer ${token}`
          }
        })
        if (res.ok) {
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }
        return { ok: false, error: `GitHub API HTTP ${res.status}: ${res.statusText}` }
      } else if (repo.provider === 'gitlab') {
        if (dataSource.value === 'cli' && path) {
          await invoke('glab_pipeline_cancel', { repoPath: path, pipelineId: runId })
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }

        const token = await resolveToken(repo.host, settings.value.gitlabToken)
        if (!token) {
          return { ok: false, error: 'GitLab Token belum dikonfigurasi dan glab CLI tidak tersedia.' }
        }
        const res = await fetchWithTimeout(`https://${repo.host}/api/v4/projects/${repo.encodedPath}/pipelines/${runId}/cancel`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'PRIVATE-TOKEN': token
          }
        })
        if (res.ok) {
          await fetchRuns(activeBranchFilter.value)
          return { ok: true }
        }
        return { ok: false, error: `GitLab API HTTP ${res.status}: ${res.statusText}` }
      }
      return { ok: false, error: `Provider ${repo.provider} tidak didukung.` }
    } catch (e: any) {
      return { ok: false, error: e?.message || String(e) }
    } finally {
      isActionBusy.value = false
    }
  }

  const openInBrowser = async (url: string) => {
    if (!url || !isSafeHttpUrl(url)) return
    if (isTauri()) {
      try {
        await invoke('open_url', { url })
      } catch {
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  return {
    runs,
    selectedRun,
    jobs,
    isLoadingRuns,
    isLoadingJobs,
    isActionBusy,
    errorMsg,
    repoInfo,
    activeBranchFilter,
    isGhCliAvailable: isCliAvailable,
    isCliAvailable,
    dataSource,
    runningCount,
    autoRefreshEnabled,
    isPollingActive,
    isSyncingLive,
    pollCountdown,
    lastSyncTime,
    resetRepoState,
    resetCliCache,
    detectRepo,
    fetchRuns,
    selectRun,
    startPolling,
    stopPolling,
    rerunRun,
    cancelRun,
    openInBrowser
  }
}
