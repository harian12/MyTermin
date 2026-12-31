use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ShellInfo {
    pub name: String,
    pub path: String,
    pub icon: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct PtyStats {
    pub pid: Option<u32>,
    pub process_name: String,
    pub cpu_usage: f32,
    pub memory_mb: f32,
    pub is_running: bool,
    pub child_count: usize,
    pub cwd: Option<String>,
}

// Script injeksi shell integration untuk PowerShell.
// Mengirim status command (selesai/durasi/exit code/cwd/git branch) ke frontend lewat
// OSC 1337 ; MyTermin=<base64 json> agar xterm.js bisa membaca metadata tanpa parsing ANSI prompt.
const POWERSHELL_INIT_SCRIPT: &str = r#"
if (-not $global:MyTerminPromptStamp) {
  $global:MyTerminPromptStamp = $null
}

if (-not $global:MyTerminOrigPrompt -and (Test-Path Function:\Prompt)) {
  $existing = (Get-Command Prompt).ScriptBlock
  if ($existing -and ($existing.ToString() -notmatch 'MyTermin-Report')) {
    $global:MyTerminOrigPrompt = $existing
  }
}

function global:MyTermin-GetBranch {
  try {
    $loc = $executionContext.SessionState.Path.CurrentLocation
    if (-not $loc -or $loc.Provider.Name -ne 'FileSystem') { return '' }
    $dir = $loc.ProviderPath
    while ($dir) {
      $gitPath = [System.IO.Path]::Combine($dir, '.git')
      $headPath = [System.IO.Path]::Combine($gitPath, 'HEAD')
      if ([System.IO.File]::Exists($headPath)) {
        foreach ($raw in [System.IO.File]::ReadLines($headPath)) {
          $line = $raw.Trim()
          if ($line.StartsWith('ref: refs/heads/')) { return $line.Substring(16) }
          if ($line.StartsWith('ref: ')) { return $line.Substring(5) }
          if ($line.Length -gt 7) { return $line.Substring(0, 7) }
          return $line
        }
        return ''
      } elseif ([System.IO.File]::Exists($gitPath)) {
        $b = (& git rev-parse --abbrev-ref HEAD 2>$null)
        if ($LASTEXITCODE -eq 0 -and $b) { return $b.Trim() } else { return '' }
      }
      $parent = [System.IO.Path]::GetDirectoryName($dir)
      if (-not $parent -or $parent -eq $dir) { break }
      $dir = $parent
    }
    return ''
  } catch { return '' }
}

function global:MyTermin-Report($exitCode, $durationMs, $branch) {
  try {
    $payload = @{
      state = 'idle'
      exit = $exitCode
      ms = $durationMs
      cwd = (Get-Location).Path
      branch = $branch
    } | ConvertTo-Json -Compress
    $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload))
    # Windows PowerShell 5.1 tidak mengenal escape `e, jadi pakai [char]27.
    $esc = [char]27
    $bel = [char]7
    [Console]::Out.Write("$esc]1337;MyTermin=$b64$bel")
    [Console]::Out.Flush()
  } catch { }
}

function global:Prompt {
  # Tangkap $? dan $LASTEXITCODE pada baris pertama sebelum cmdlet apa pun mengubah nilainya
  $lastOk = $?
  $savedLastExitCode = $global:LASTEXITCODE
  $now = Get-Date
  $ms = 0
  if ($global:MyTerminPromptStamp) {
    $ms = [int]($now - $global:MyTerminPromptStamp).TotalMilliseconds
  }
  $code = 0
  if (-not $lastOk) {
    if ($null -ne $savedLastExitCode -and $savedLastExitCode -ne 0) {
      $code = [int]$savedLastExitCode
    } else {
      $code = 1
    }
  }
  $branch = MyTermin-GetBranch
  MyTermin-Report $code $ms $branch
  $global:MyTerminPromptStamp = $now
  # Kembalikan LASTEXITCODE agar perintah user berikutnya tidak melihat kode exit dari git
  $global:LASTEXITCODE = $savedLastExitCode

  if ($global:MyTerminOrigPrompt) {
    try {
      return (& $global:MyTerminOrigPrompt)
    } catch { }
  }

  $loc = $executionContext.SessionState.Path.CurrentLocation.Path
  $suffix = ''
  if ($branch) { $suffix = " [$branch]" }
  "PS $loc$suffix> "
}
"#;

// Versi bash (Git Bash / MSYS) untuk shell integration yang sama.
const BASH_INIT_SCRIPT: &str = r#"
[ -f "$HOME/.bashrc" ] && source "$HOME/.bashrc"

# Simpan PROMPT_COMMAND bawaan user agar tidak tertimpa
__MYTERMIN_ORIG_PROMPT_COMMAND="${PROMPT_COMMAND:-}"

# Baca .git/HEAD langsung di pure bash untuk menghindari fork git.exe setiap Enter
__mytermin_branch() {
  local dir="$PWD" ref
  while [ -n "$dir" ]; do
    if [ -f "$dir/.git/HEAD" ]; then
      IFS= read -r ref < "$dir/.git/HEAD" 2>/dev/null || return
      case "$ref" in
        ref:\ refs/heads/*) printf '%s' "${ref#ref: refs/heads/}" ;;
        ref:\ *) printf '%s' "${ref#ref: }" ;;
        *) printf '%.7s' "$ref" ;;
      esac
      return
    elif [ -f "$dir/.git" ]; then
      git rev-parse --abbrev-ref HEAD 2>/dev/null
      return
    fi
    [ "$dir" = "/" ] && break
    local parent="${dir%/*}"
    [ "$parent" = "$dir" ] && break
    dir="${parent:-/}"
  done
}

__mytermin_now_ms() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    local t="${EPOCHREALTIME/,/.}"
    local s="${t%.*}"
    local f="${t#*.}000"
    printf '%s%s' "$s" "${f:0:3}"
  else
    local now
    now=$(date +%s%3N 2>/dev/null)
    case "$now" in
      *N*|'') printf '%s000' "$(date +%s)" ;;
      *) printf '%s' "$now" ;;
    esac
  fi
}

__mytermin_json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

__mytermin_report() {
  local code=$1
  local ms=$2
  local branch=$3
  local esc_cwd esc_branch
  esc_cwd=$(__mytermin_json_escape "$PWD")
  esc_branch=$(__mytermin_json_escape "$branch")
  local payload
  payload=$(printf '{"state":"idle","exit":%s,"ms":%s,"cwd":"%s","branch":"%s"}' "$code" "$ms" "$esc_cwd" "$esc_branch")
  local b64
  b64=$(printf '%s' "$payload" | base64 | tr -d '\n')
  printf '\033]1337;MyTermin=%s\a' "$b64"
}

__mytermin_prompt() {
  local exit_code=$?
  local now
  now=$(__mytermin_now_ms)
  local branch
  branch=$(__mytermin_branch)
  if [ -n "$__MYTERMIN_STAMP" ]; then
    __mytermin_report "$exit_code" "$((now - __MYTERMIN_STAMP))" "$branch"
  fi
  __MYTERMIN_STAMP=$now
  if [ -n "$__MYTERMIN_ORIG_PROMPT_COMMAND" ]; then
    eval "$__MYTERMIN_ORIG_PROMPT_COMMAND"
  fi
  local safe_branch=""
  if [ -n "$branch" ]; then
    safe_branch="${branch//[\$\`\\]/}"
    PS1='\[\033[32m\]\w\[\033[0m\] ['"$safe_branch"']\$ '
  else
    PS1='\[\033[32m\]\w\[\033[0m\]\$ '
  fi
}

PROMPT_COMMAND=__mytermin_prompt
"#;

fn init_script_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("MyTermin");
            }
        }
        if let Ok(user_profile) = std::env::var("USERPROFILE") {
            let trimmed = user_profile.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join(".mytermin");
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("mytermin");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join(".local").join("share").join("mytermin");
            }
        }
    }
    std::env::temp_dir().join("mytermin")
}

fn write_init_script(file_name: &str, content: &str) -> Option<String> {
    let dir = init_script_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let path = dir.join(file_name);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        if existing == content {
            return Some(path.to_string_lossy().to_string());
        }
    }
    std::fs::write(&path, content).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Some(path.to_string_lossy().to_string())
}

fn parse_shell_command(target_shell: &str) -> (String, Vec<String>) {
    let trimmed = target_shell.trim();
    if trimmed.is_empty() {
        let default = if cfg!(target_os = "windows") {
            "powershell.exe"
        } else {
            "bash"
        };
        return (default.to_string(), Vec::new());
    }

    // Jika path lengkap shell langsung ada di disk (mis. "C:\Program Files\PowerShell\7\pwsh.exe"),
    // jangan pernah di-split berdasarkan spasi.
    let unquoted = trimmed.trim_matches('"');
    if Path::new(unquoted).exists() || (trimmed != unquoted && Path::new(trimmed).exists()) {
        return (unquoted.to_string(), Vec::new());
    }

    // Jika executable dibungkus tanda kutip: "\"C:\\Program Files\\Git\\bin\\bash.exe\" --login"
    if let Some(after_open) = trimmed.strip_prefix('"') {
        if let Some(close_idx) = after_open.find('"') {
            let program = after_open[..close_idx].to_string();
            let rest = after_open[close_idx + 1..].trim();
            let args = if rest.is_empty() {
                Vec::new()
            } else {
                rest.split_whitespace().map(|p| p.to_string()).collect()
            };
            return (program, args);
        }
    }

    // Penanganan khusus "wsl.exe -d <nama distro>" agar nama distro dengan spasi tidak terpotong
    if trimmed.is_ascii() {
        let lower = trimmed.to_ascii_lowercase();
        if let Some(pos) = lower.find(" -d ") {
            let program = trimmed[..pos].trim().to_string();
            let distro = trimmed[pos + 4..].trim().trim_matches('"').to_string();
            if !program.is_empty() && !distro.is_empty() {
                return (program, vec!["-d".to_string(), distro]);
            }
        }
    } else if let Some(pos) = trimmed.find(" -d ") {
        let program = trimmed[..pos].trim().to_string();
        let distro = trimmed[pos + 4..].trim().trim_matches('"').to_string();
        if !program.is_empty() && !distro.is_empty() {
            return (program, vec!["-d".to_string(), distro]);
        }
    }

    // Shell command line umum
    let mut parts = trimmed.split_whitespace();
    if let Some(program) = parts.next() {
        let args = parts.map(|p| p.to_string()).collect();
        (program.to_string(), args)
    } else {
        (trimmed.to_string(), Vec::new())
    }
}

fn default_home_dir() -> Option<String> {
    if cfg!(target_os = "windows") {
        std::env::var("USERPROFILE")
            .ok()
            .filter(|s| !s.trim().is_empty() && Path::new(s.trim()).is_dir())
            .or_else(|| {
                std::env::var("HOME")
                    .ok()
                    .filter(|s| !s.trim().is_empty() && Path::new(s.trim()).is_dir())
            })
    } else {
        std::env::var("HOME")
            .ok()
            .filter(|s| !s.trim().is_empty() && Path::new(s.trim()).is_dir())
    }
}

fn spawn_compact_thread<F>(name: &str, f: F) -> std::io::Result<std::thread::JoinHandle<()>>
where
    F: FnOnce() + Send + 'static,
{
    std::thread::Builder::new()
        .name(name.to_string())
        .stack_size(256 * 1024)
        .spawn(f)
}

fn is_conhost_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("conhost.exe")
}

fn collect_descendants(
    root: Pid,
    children_map: &HashMap<Pid, Vec<Pid>>,
    out: &mut Vec<Pid>,
    visited: &mut HashSet<Pid>,
) {
    let mut stack = vec![root];
    while let Some(curr) = stack.pop() {
        if !visited.insert(curr) {
            continue;
        }
        out.push(curr);
        if let Some(kids) = children_map.get(&curr) {
            for kid in kids {
                if !visited.contains(kid) {
                    stack.push(*kid);
                }
            }
        }
    }
}

pub struct PtySession {
    pub pid: Option<u32>,
    pub generation: u64,
    pub child: Box<dyn Child + Send>,
    pub master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    pub resize_seq: Arc<AtomicU64>,
    pub write_tx: crossbeam_channel::Sender<Vec<u8>>,
    pub cwd: Option<String>,
    pub last_osc_cwd_at: Option<Instant>,
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    sys: Arc<Mutex<System>>,
    // Cache statistik global: semua caller get_all_stats berbagi snapshot yang sama.
    // Mencegah N× full-process refresh tiap 2 detik ketika banyak terminal aktif.
    stats_cache: Arc<Mutex<Option<(Instant, HashMap<String, PtyStats>)>>>,
    next_gen: Arc<AtomicU64>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            sys: Arc::new(Mutex::new(System::new())),
            stats_cache: Arc::new(Mutex::new(None)),
            next_gen: Arc::new(AtomicU64::new(1)),
        }
    }

    pub fn spawn_pty(
        &self,
        app: AppHandle,
        id: String,
        shell: Option<String>,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        env: Option<HashMap<String, String>>,
        shell_integration: Option<bool>,
    ) -> Result<(), String> {
        // Bila id sudah dipakai sesi lama, matikan dulu agar tidak ada proses yatim
        // yang menumpuk (insert di bawah akan menimpa sesi lama tanpa kill).
        self.kill_pty(&id)?;

        let safe_cols = cols.max(1);
        let safe_rows = rows.max(1);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open pty: {}", e))?;

        let target_shell = shell.unwrap_or_else(|| {
            if cfg!(target_os = "windows") {
                "powershell.exe".to_string()
            } else {
                "bash".to_string()
            }
        });

        let (shell_program, extra_args) = parse_shell_command(&target_shell);

        let mut cmd = CommandBuilder::new(&shell_program);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("MYTERMIN_SESSION", "1");

        if let Some(vars) = env {
            for (key, value) in vars {
                let clean_key = key.trim();
                if clean_key.is_empty() {
                    continue;
                }
                cmd.env(clean_key, value);
            }
        }

        if !extra_args.is_empty() {
            cmd.args(&extra_args);
        }

        let use_shell_integration = shell_integration.unwrap_or(false);

        if cfg!(target_os = "windows") {
            let lower = shell_program.to_lowercase();
            if lower.ends_with("powershell.exe")
                || lower.ends_with("pwsh.exe")
                || lower == "powershell"
                || lower == "pwsh"
            {
                let mut setup = String::from("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::InputEncoding=[System.Text.Encoding]::UTF8; chcp 65001 > $null");
                if use_shell_integration {
                    if let Some(script_path) =
                        write_init_script("mytermin_shell_init.ps1", POWERSHELL_INIT_SCRIPT)
                    {
                        setup.push_str(&format!("; . '{}'", script_path.replace('\'', "''")));
                    }
                }
                cmd.args([
                    "-ExecutionPolicy",
                    "Bypass",
                    "-NoExit",
                    "-NoLogo",
                    "-Command",
                    &setup,
                ]);
            } else if lower.ends_with("cmd.exe") || lower == "cmd" {
                cmd.args(["/K", "chcp 65001 > nul"]);
            } else if lower.ends_with("bash.exe") || lower == "bash" {
                if use_shell_integration {
                    if let Some(script_path) =
                        write_init_script("mytermin_shell_init.sh", BASH_INIT_SCRIPT)
                    {
                        cmd.args(["--init-file", &script_path]);
                    }
                }
            }
        }

        let mut effective_cwd: Option<String> = None;
        if let Some(dir) = cwd {
            let clean_dir = dir.trim_matches('"').trim();
            if !clean_dir.is_empty() && Path::new(clean_dir).is_dir() {
                cmd.cwd(clean_dir);
                effective_cwd = Some(clean_dir.to_string());
            }
        }
        if effective_cwd.is_none() {
            if let Some(home) = default_home_dir() {
                cmd.cwd(&home);
                effective_cwd = Some(home);
            }
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn command: {}", e))?;

        let pid = child.process_id();

        let mut reader = match pair.master.try_clone_reader() {
            Ok(r) => r,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed to clone reader: {}", e));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(w) => w,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Failed to take writer: {}", e));
            }
        };

        let generation = self.next_gen.fetch_add(1, Ordering::Relaxed);
        let master_arc = Arc::new(Mutex::new(pair.master));
        let resize_seq = Arc::new(AtomicU64::new(0));
        // Channel FIFO per-sesi agar write_pty tidak pernah memblokir thread UI ketika pipe stdin penuh
        let (write_tx, write_rx) = crossbeam_channel::bounded::<Vec<u8>>(512);
        spawn_compact_thread("pty-writer", move || {
            let mut w = writer;
            while let Ok(bytes) = write_rx.recv() {
                let mut batch = bytes;
                while batch.len() < 65536 {
                    match write_rx.try_recv() {
                        Ok(more) => batch.extend_from_slice(&more),
                        Err(_) => break,
                    }
                }
                if let Err(e) = w.write_all(&batch) {
                    if e.kind() == std::io::ErrorKind::BrokenPipe || e.raw_os_error() == Some(232) {
                        break;
                    }
                    continue;
                }
                if let Err(e) = w.flush() {
                    if e.kind() == std::io::ErrorKind::BrokenPipe || e.raw_os_error() == Some(232) {
                        break;
                    }
                }
            }
        })
        .map_err(|e| {
            let _ = child.kill();
            let _ = child.wait();
            format!("Failed to spawn pty writer thread: {}", e)
        })?;

        // Masukkan sesi ke map sebelum thread reader/emitter berjalan agar emitter exit cleanup
        // tidak pernah mengalami race condition.
        {
            let mut sessions = self.sessions.lock().map_err(|e| {
                let _ = child.kill();
                let _ = child.wait();
                e.to_string()
            })?;
            sessions.insert(
                id.clone(),
                PtySession {
                    pid,
                    generation,
                    child,
                    master: master_arc,
                    resize_seq,
                    write_tx,
                    cwd: effective_cwd,
                    last_osc_cwd_at: None,
                },
            );
        }

        let session_id = id;
        let app_handle = app;
        let sessions_ref = Arc::clone(&self.sessions);
        let cache_ref = Arc::clone(&self.stats_cache);
        let (tx, rx) = crossbeam_channel::bounded::<Vec<u8>>(128);

        // Reader thread membaca raw bytes dari PTY dengan backpressure channel
        spawn_compact_thread("pty-reader", move || {
            let mut buf = [0u8; 32768];
            loop {
                match reader.read(&mut buf) {
                    Ok(n) if n > 0 => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    _ => break,
                }
            }
        })
        .map_err(|e| format!("Failed to spawn pty reader thread: {}", e))?;

        // Emitter thread menggabungkan burst dengan batas ~16ms / 64KB agar WebView2 IPC tidak flood
        // (echo kecil tetap responsif <= 4ms, burst berkelanjutan dibatasi per frame 16ms)
        spawn_compact_thread("pty-emitter", move || {
            let mut leftover = Vec::new();
            let event_name = format!("pty-data-{}", session_id);
            let mut last_emit = Instant::now()
                .checked_sub(Duration::from_millis(20))
                .unwrap_or_else(Instant::now);
            while let Ok(first) = rx.recv() {
                let mut combined = if leftover.is_empty() {
                    first
                } else {
                    let mut c = std::mem::take(&mut leftover);
                    c.extend_from_slice(&first);
                    c
                };

                let batch_start = Instant::now();
                let max_wait = if combined.len() >= 4096 {
                    Duration::from_millis(16)
                } else {
                    Duration::from_millis(4)
                };

                while combined.len() < 65536 {
                    match rx.try_recv() {
                        Ok(more) => combined.extend_from_slice(&more),
                        Err(_) => {
                            let elapsed = batch_start.elapsed();
                            if elapsed >= max_wait {
                                break;
                            }
                            let remaining = max_wait - elapsed;
                            if let Ok(more) = rx.recv_timeout(remaining) {
                                combined.extend_from_slice(&more);
                                continue;
                            }
                            break;
                        }
                    }
                }

                // Saat output terus membanjir (chunk penuh), beri jeda minimal per frame ~16ms
                // agar event queue WebView2 tidak menumpuk hingga Not Responding.
                if combined.len() >= 32768 {
                    let since_last = last_emit.elapsed();
                    if since_last < Duration::from_millis(16) {
                        std::thread::sleep(Duration::from_millis(16) - since_last);
                    }
                }

                let mut cursor = 0usize;
                let mut out = String::new();
                while cursor < combined.len() {
                    match std::str::from_utf8(&combined[cursor..]) {
                        Ok(valid_str) => {
                            out.push_str(valid_str);
                            cursor = combined.len();
                        }
                        Err(e) => {
                            let valid_up_to = e.valid_up_to();
                            if valid_up_to > 0 {
                                if let Ok(valid_str) =
                                    std::str::from_utf8(&combined[cursor..cursor + valid_up_to])
                                {
                                    out.push_str(valid_str);
                                }
                            }
                            if let Some(error_len) = e.error_len() {
                                out.push('\u{FFFD}');
                                cursor += valid_up_to + error_len;
                            } else {
                                leftover = combined[cursor + valid_up_to..].to_vec();
                                break;
                            }
                        }
                    }
                }

                if !out.is_empty() {
                    let _ = app_handle.emit(&event_name, out);
                    last_emit = Instant::now();
                }
            }

            if !leftover.is_empty() {
                let data = String::from_utf8_lossy(&leftover).to_string();
                let _ = app_handle.emit(&event_name, data);
            }

            // Bersihkan sesi hanya jika generation masih cocok (bukan sesi baru hasil respawn).
            let removed = {
                if let Ok(mut sessions) = sessions_ref.lock() {
                    let matches = sessions
                        .get(&session_id)
                        .map(|s| s.generation == generation)
                        .unwrap_or(false);
                    if matches {
                        let item = sessions.remove(&session_id);
                        if let Ok(mut cache) = cache_ref.lock() {
                            if let Some((_, map)) = cache.as_mut() {
                                map.remove(&session_id);
                            }
                        }
                        item
                    } else {
                        None
                    }
                } else {
                    None
                }
            };

            if let Some(mut session) = removed {
                let _ = session.child.wait();
            }

            let exit_event = format!("pty-exit-{}", session_id);
            let _ = app_handle.emit(&exit_event, ());
        })
        .map_err(|e| format!("Failed to spawn pty emitter thread: {}", e))?;

        Ok(())
    }

    pub fn write_pty(&self, id: &str, data: String) -> Result<(), String> {
        let tx = {
            let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            match sessions.get(id) {
                Some(session) => session.write_tx.clone(),
                None => return Ok(()),
            }
        };

        if data.is_empty() {
            return Ok(());
        }

        // Zero-copy & non-blocking send menjaga thread UI tetap responsif saat proses child berhenti membaca stdin
        match tx.try_send(data.into_bytes()) {
            Ok(()) | Err(crossbeam_channel::TrySendError::Disconnected(_)) => Ok(()),
            Err(crossbeam_channel::TrySendError::Full(_)) => {
                Err("Buffer input terminal penuh (proses sibuk/tidak merespons)".into())
            }
        }
    }

    pub fn resize_pty(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let safe_cols = cols.max(1);
        let safe_rows = rows.max(1);
        // Clone Arc master & sequence lalu segera lepas lock sessions agar ResizePseudoConsole
        // tidak memblokir terminal lain dan ukuran lama tidak menimpa ukuran terbaru.
        let (master_arc, seq_arc, seq) = {
            let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            match sessions.get(id) {
                Some(session) => {
                    let seq = session.resize_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    (Arc::clone(&session.master), Arc::clone(&session.resize_seq), seq)
                }
                None => return Ok(()),
            }
        };
        let master = master_arc.lock().map_err(|e| e.to_string())?;
        if seq_arc.load(Ordering::SeqCst) != seq {
            return Ok(());
        }
        if let Err(e) = master.resize(PtySize {
            rows: safe_rows,
            cols: safe_cols,
            pixel_width: 0,
            pixel_height: 0,
        }) {
            let err_str = e.to_string();
            // -2147024664 (0x800700E8) adalah ERROR_NO_DATA (The pipe is being closed) saat console ditutup
            if err_str.contains("-2147024664")
                || err_str.contains("232")
                || err_str.to_lowercase().contains("pipe")
            {
                return Ok(());
            }
            return Err(format!("Resize failed: {}", err_str));
        }
        Ok(())
    }

    pub fn kill_pty(&self, id: &str) -> Result<(), String> {
        let removed = {
            let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
            let item = sessions.remove(id);
            if item.is_some() {
                if let Ok(mut cache) = self.stats_cache.lock() {
                    if let Some((_, map)) = cache.as_mut() {
                        map.remove(id);
                    }
                }
            }
            item
        };

        // Matikan proses di luar lock sessions agar input/resize terminal lain tidak terblokir
        if let Some(mut session) = removed {
            if let Some(pid) = session.pid {
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    let _ = std::process::Command::new("taskkill")
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
            }
            let _ = session.child.kill();
            let _ = session.child.wait();
        }
        Ok(())
    }

    pub fn kill_all(&self) {
        let drained: Vec<PtySession> = {
            let mut sessions = match self.sessions.lock() {
                Ok(s) => s,
                Err(_) => return,
            };
            if let Ok(mut cache) = self.stats_cache.lock() {
                *cache = None;
            }
            sessions.drain().map(|(_, s)| s).collect()
        };

        // Matikan semua proses secara paralel agar satu ConPTY lambat tidak menahan sesi lain
        let handles: Vec<_> = drained
            .into_iter()
            .map(|mut session| {
                std::thread::spawn(move || {
                    if let Some(pid) = session.pid {
                        #[cfg(target_os = "windows")]
                        {
                            use std::os::windows::process::CommandExt;
                            const CREATE_NO_WINDOW: u32 = 0x08000000;
                            let _ = std::process::Command::new("taskkill")
                                .args(["/F", "/T", "/PID", &pid.to_string()])
                                .stdout(std::process::Stdio::null())
                                .stderr(std::process::Stdio::null())
                                .creation_flags(CREATE_NO_WINDOW)
                                .spawn();
                        }
                    }
                    let _ = session.child.kill();
                    let _ = session.child.wait();
                })
            })
            .collect();

        for h in handles {
            let _ = h.join();
        }
    }

    pub fn kill_all_detached(&self) {
        let drained: Vec<PtySession> = {
            let mut sessions = match self.sessions.lock() {
                Ok(s) => s,
                Err(_) => return,
            };
            if let Ok(mut cache) = self.stats_cache.lock() {
                *cache = None;
            }
            sessions.drain().map(|(_, s)| s).collect()
        };

        for mut session in drained {
            if let Some(pid) = session.pid {
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    let _ = std::process::Command::new("taskkill")
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
            }
            let _ = session.child.kill();
            std::thread::spawn(move || {
                let _ = session.child.wait();
            });
        }
    }

    pub fn update_session_cwd(&self, id: &str, cwd: &str) {
        self.update_session_cwd_inner(id, cwd, true);
    }

    fn update_session_cwd_inner(&self, id: &str, cwd: &str, from_osc: bool) {
        let clean = cwd.trim_matches('"').trim();
        if clean.is_empty() {
            return;
        }
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions.get_mut(id) {
                if !from_osc && session.last_osc_cwd_at.is_some() {
                    // Jangan timpa CWD akurat dari OSC shell integration dengan proc.cwd() yang sering basi
                    return;
                }
                session.cwd = Some(clean.to_string());
                if from_osc {
                    session.last_osc_cwd_at = Some(Instant::now());
                }
            }
        }
    }

    pub fn get_session_cwd(&self, id: &str) -> Option<String> {
        let (raw_pid, fallback_cwd, has_osc_cwd) = {
            let sessions = self.sessions.lock().ok()?;
            let session = sessions.get(id)?;
            (
                session.pid,
                session.cwd.clone(),
                session.last_osc_cwd_at.is_some(),
            )
        };

        if has_osc_cwd && fallback_cwd.is_some() {
            return fallback_cwd;
        }

        // Cek cache stats yang masih segar (<2 detik) sebelum memindai semua proses OS
        if let Ok(cache) = self.stats_cache.lock() {
            if let Some((at, map)) = cache.as_ref() {
                if at.elapsed().as_millis() < 2000 {
                    if let Some(stats) = map.get(id) {
                        if let Some(ref c) = stats.cwd {
                            if !c.is_empty() {
                                return Some(c.clone());
                            }
                        }
                    }
                }
            }
        }

        let mut detected: Option<String> = None;

        if let Some(pid) = raw_pid {
            let parent_sys_pid = Pid::from_u32(pid);
            if let Ok(mut sys) = self.sys.lock() {
                // Refresh pohon proses minimal tanpa .with_exe
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::All,
                    true,
                    ProcessRefreshKind::nothing(),
                );

                let mut children_map: HashMap<Pid, Vec<Pid>> = HashMap::new();
                for (p_id, p_info) in sys.processes() {
                    if let Some(p_parent) = p_info.parent() {
                        children_map.entry(p_parent).or_default().push(*p_id);
                    }
                }

                let mut relevant_pids = Vec::new();
                let mut visited = HashSet::new();
                collect_descendants(parent_sys_pid, &children_map, &mut relevant_pids, &mut visited);
                relevant_pids.retain(|p| {
                    *p == parent_sys_pid
                        || sys
                            .process(*p)
                            .map(|info| !is_conhost_name(&info.name().to_string_lossy()))
                            .unwrap_or(false)
                });

                if !relevant_pids.is_empty() {
                    sys.refresh_processes_specifics(
                        ProcessesToUpdate::Some(&relevant_pids),
                        true,
                        ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always),
                    );
                }

                // Cek turunan non-conhost terlebih dahulu
                for p_id in relevant_pids.iter().skip(1) {
                    if let Some(p_info) = sys.process(*p_id) {
                        let name = p_info.name().to_string_lossy();
                        if is_conhost_name(&name) {
                            continue;
                        }
                        if let Some(child_cwd) = p_info.cwd() {
                            let c_str = child_cwd.to_string_lossy().to_string();
                            if !c_str.is_empty() {
                                detected = Some(c_str);
                                break;
                            }
                        }
                    }
                }

                // Fallback ke proses shell utama
                if detected.is_none() {
                    if let Some(proc) = sys.process(parent_sys_pid) {
                        if let Some(c) = proc.cwd() {
                            let path_str = c.to_string_lossy().to_string();
                            if !path_str.is_empty() {
                                detected = Some(path_str);
                            }
                        }
                    }
                }
            }
        }

        if let Some(c_str) = detected {
            self.update_session_cwd_inner(id, &c_str, false);
            return Some(c_str);
        }

        fallback_cwd
    }

    pub fn get_all_stats(&self) -> HashMap<String, PtyStats> {
        // Sajikan cache bila masih segar (<2 detik). Cukup 1× sysinfo refresh per tick
        // meskipun dipanggil dari banyak terminal sekaligus.
        if let Ok(cache) = self.stats_cache.lock() {
            if let Some((at, map)) = cache.as_ref() {
                if at.elapsed().as_millis() < 2000 {
                    return map.clone();
                }
            }
        }

        // Salin ID, PID, dan status OSC dengan cepat lalu lepas sessions lock
        // agar write_pty dan input user tidak terblokir selama sysinfo berjalan.
        let session_targets: Vec<(String, Option<u32>, Option<String>, bool)> = {
            let sessions = match self.sessions.lock() {
                Ok(s) => s,
                Err(_) => return HashMap::new(),
            };
            sessions
                .iter()
                .map(|(id, s)| (id.clone(), s.pid, s.cwd.clone(), s.last_osc_cwd_at.is_some()))
                .collect()
        };

        let mut sys = match self.sys.lock() {
            Ok(s) => s,
            Err(_) => return HashMap::new(),
        };

        // Re-check cache setelah memperoleh sys lock untuk menghindari refresh ganda konkuren
        if let Ok(cache) = self.stats_cache.lock() {
            if let Some((at, map)) = cache.as_ref() {
                if at.elapsed().as_millis() < 2000 {
                    return map.clone();
                }
            }
        }

        // 1. Refresh pohon proses ringan (tanpa CPU/Memory/CWD/exe ke semua proses OS)
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );

        // Bangun peta parent -> children sekali (O(P))
        let mut children_map: HashMap<Pid, Vec<Pid>> = HashMap::new();
        for (p_id, p_info) in sys.processes() {
            if let Some(p_parent) = p_info.parent() {
                children_map.entry(p_parent).or_default().push(*p_id);
            }
        }

        // 2. Kumpulkan HANYA PID proses shell dan seluruh turunannya
        let mut relevant_pids: Vec<Pid> = Vec::new();
        let mut visited: HashSet<Pid> = HashSet::new();
        let mut per_session_descendants: HashMap<String, Vec<Pid>> = HashMap::new();

        let all_have_osc_cwd = session_targets
            .iter()
            .all(|(_, raw_pid, _, has_osc)| raw_pid.is_none() || *has_osc);

        for (id, raw_pid, _, _) in &session_targets {
            if let Some(pid) = raw_pid {
                let parent_sys_pid = Pid::from_u32(*pid);
                let mut desc = Vec::new();
                let mut local_visited = HashSet::new();
                collect_descendants(parent_sys_pid, &children_map, &mut desc, &mut local_visited);
                for p in &desc {
                    if *p != parent_sys_pid {
                        if let Some(p_info) = sys.process(*p) {
                            if is_conhost_name(&p_info.name().to_string_lossy()) {
                                continue;
                            }
                        }
                    }
                    if visited.insert(*p) {
                        relevant_pids.push(*p);
                    }
                }
                per_session_descendants.insert(id.clone(), desc);
            }
        }

        // 3. Refresh CPU, Memory, dan CWD (bila perlu) HANYA untuk target non-conhost yang relevan
        if !relevant_pids.is_empty() {
            let mut kind = ProcessRefreshKind::nothing().with_memory().with_cpu();
            if !all_have_osc_cwd {
                kind = kind.with_cwd(UpdateKind::Always);
            }
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&relevant_pids),
                true,
                kind,
            );
        }

        let mut stats_map = HashMap::new();
        let mut cwd_updates: Vec<(String, String)> = Vec::new();

        for (id, raw_pid_opt, cached_cwd, has_osc_cwd) in session_targets {
            if let Some(raw_pid) = raw_pid_opt {
                let parent_sys_pid = Pid::from_u32(raw_pid);
                let mut total_cpu = 0.0f32;
                let mut is_running = false;
                let mut main_proc_name = String::new();
                let mut child_count = 0usize;
                let mut shell_mem = 0u64;
                let mut child_mem_sum = 0u64;
                let mut detected_cwd: Option<String> = None;

                if let Some(proc) = sys.process(parent_sys_pid) {
                    is_running = true;
                    total_cpu += proc.cpu_usage();
                    shell_mem = proc.memory();
                    main_proc_name = proc.name().to_string_lossy().to_string();
                    if !has_osc_cwd {
                        if let Some(c) = proc.cwd() {
                            let path_str = c.to_string_lossy().to_string();
                            if !path_str.is_empty() {
                                detected_cwd = Some(path_str);
                            }
                        }
                    }
                }

                // Evaluasi seluruh proses turunan (kecuali conhost.exe)
                if let Some(desc) = per_session_descendants.get(&id) {
                    for p_id in desc.iter().skip(1) {
                        if let Some(p_info) = sys.process(*p_id) {
                            let child_name = p_info.name().to_string_lossy().to_string();
                            if is_conhost_name(&child_name) {
                                continue;
                            }
                            child_count += 1;
                            total_cpu += p_info.cpu_usage();
                            child_mem_sum += p_info.memory();
                            if !child_name.is_empty() {
                                main_proc_name = child_name;
                            }
                            if !has_osc_cwd {
                                if let Some(child_cwd) = p_info.cwd() {
                                    let c_str = child_cwd.to_string_lossy().to_string();
                                    if !c_str.is_empty() {
                                        detected_cwd = Some(c_str);
                                    }
                                }
                            }
                        }
                    }
                }

                // Ambil nilai maksimum antara memory shell dan total turunan non-conhost
                // agar PowerShell idle tidak pernah tampak 5 MB dan tidak double-count DLL bersama
                let effective_mem = if child_count > 0 {
                    shell_mem.max(child_mem_sum)
                } else {
                    shell_mem
                };

                let memory_mb = (effective_mem as f32) / (1024.0 * 1024.0);

                let final_cwd = if has_osc_cwd {
                    cached_cwd
                } else if let Some(ref cwd_str) = detected_cwd {
                    cwd_updates.push((id.clone(), cwd_str.clone()));
                    detected_cwd
                } else {
                    cached_cwd
                };

                stats_map.insert(
                    id.clone(),
                    PtyStats {
                        pid: Some(raw_pid),
                        process_name: if main_proc_name.is_empty() {
                            "PowerShell".to_string()
                        } else {
                            main_proc_name
                        },
                        cpu_usage: (total_cpu * 10.0).round() / 10.0,
                        memory_mb: (memory_mb * 10.0).round() / 10.0,
                        is_running,
                        child_count,
                        cwd: final_cwd,
                    },
                );
            } else {
                stats_map.insert(
                    id.clone(),
                    PtyStats {
                        pid: None,
                        process_name: "PowerShell".to_string(),
                        cpu_usage: 0.0,
                        memory_mb: 0.0,
                        is_running: true,
                        child_count: 0,
                        cwd: cached_cwd,
                    },
                );
            }
        }

        if let Ok(mut cache) = self.stats_cache.lock() {
            *cache = Some((Instant::now(), stats_map.clone()));
        }

        drop(sys);

        // Terapkan update CWD di luar sys lock
        for (id, cwd_str) in cwd_updates {
            self.update_session_cwd_inner(&id, &cwd_str, false);
        }

        stats_map
    }
}
