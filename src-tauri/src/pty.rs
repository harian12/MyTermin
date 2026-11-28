use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize, Child};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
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
// OSC 1337 ; MyTermin=<base64 json> agar xterm.js bisa.metadata tanpa parses ANSI prompt.
const POWERSHELL_INIT_SCRIPT: &str = r#"
$global:MyTerminPromptStamp = $null

function global:MyTermin-GetBranch {
  try {
    $b = (& git rev-parse --abbrev-ref HEAD 2>$null)
    if ($LASTEXITCODE -eq 0 -and $b) { return $b.Trim() } else { return '' }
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
  $now = Get-Date
  $ms = 0
  if ($global:MyTerminPromptStamp) {
    $ms = [int]($now - $global:MyTerminPromptStamp).TotalMilliseconds
  }
  $code = 0
  if ($null -ne $LASTEXITCODE) { $code = [int]$LASTEXITCODE }
  $branch = MyTermin-GetBranch
  MyTermin-Report $code $ms $branch
  $global:MyTerminPromptStamp = $now

  $loc = $executionContext.SessionState.Path.CurrentLocation.Path
  $suffix = ''
  if ($branch) { $suffix = " [$branch]" }
  "PS $loc$suffix> "
}
"#;

// Versi bash (Git Bash / MSYS) untuk shell integration yang sama.
const BASH_INIT_SCRIPT: &str = r#"
__mytermin_branch() {
  git rev-parse --abbrev-ref HEAD 2>/dev/null
}

__mytermin_report() {
  local code=$1
  local ms=$2
  local branch=$3
  local cwd
  cwd=$(pwd)
  local payload
  payload=$(printf '{"state":"idle","exit":%s,"ms":%s,"cwd":"%s","branch":"%s"}' "$code" "$ms" "$cwd" "$branch")
  local b64
  b64=$(printf '%s' "$payload" | base64 | tr -d '\n')
  printf '\033]1337;MyTermin=%s\a' "$b64"
}

__mytermin_prompt() {
  local exit_code=$?
  local now
  now=$(date +%s%3N)
  local branch
  branch=$(__mytermin_branch)
  if [ -n "$__MYTERMIN_STAMP" ]; then
    __mytermin_report "$exit_code" "$((now - __MYTERMIN_STAMP))" "$branch"
  fi
  __MYTERMIN_STAMP=$now
  local suffix=""
  [ -n "$branch" ] && suffix=" [$branch]"
  printf '\033[32m%s\033[0m%s$ ' "$(pwd)" "$suffix"
}
PS1='$(__mytermin_prompt)'
PROMPT_COMMAND=__mytermin_prompt
"#;

fn write_init_script(file_name: &str, content: &str) -> Option<String> {
    let path = std::env::temp_dir().join(file_name);
    if let Ok(existing) = std::fs::read_to_string(&path) {
        if existing == content {
            return Some(path.to_string_lossy().to_string());
        }
    }
    std::fs::write(&path, content).ok()?;
    Some(path.to_string_lossy().to_string())
}

pub struct PtySession {
    pub pid: Option<u32>,
    pub child: Box<dyn Child + Send>,
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub cwd: Option<String>,
}

#[derive(Clone, Default)]
pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
    sys: Arc<Mutex<System>>,
    // Cache statistik global: semua caller get_all_stats berbagi snapshot yang sama.
    // Mencegah N× full-process refresh tiap 2 detik ketika banyak terminal aktif.
    stats_cache: Arc<Mutex<Option<(std::time::Instant, HashMap<String, PtyStats>)>>>,
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            sys: Arc::new(Mutex::new(System::new())),
            stats_cache: Arc::new(Mutex::new(None)),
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

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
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

        // Shell boleh berupa command line utuh (mis. "wsl.exe -d Ubuntu"),
        // sehingga distro WSL bisa dipilih tanpa menambah argumen terpisah.
        let mut shell_program = target_shell.clone();
        let mut extra_args: Vec<String> = Vec::new();
        if target_shell.contains(' ') {
            let mut parts = target_shell.split_whitespace();
            if let Some(program) = parts.next() {
                shell_program = program.to_string();
                extra_args = parts.map(|p| p.to_string()).collect();
            }
        }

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
            if lower.ends_with("powershell.exe") || lower.ends_with("pwsh.exe") || lower == "powershell" || lower == "pwsh" {
                let mut setup = String::from("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Console]::InputEncoding=[System.Text.Encoding]::UTF8; chcp 65001 > $null");
                if use_shell_integration {
                    if let Some(script_path) = write_init_script("mytermin_shell_init.ps1", POWERSHELL_INIT_SCRIPT) {
                        setup.push_str(&format!("; . '{}'", script_path.replace('\'', "''")));
                    }
                }
                cmd.args(["-ExecutionPolicy", "Bypass", "-NoExit", "-NoLogo", "-Command", &setup]);
            } else if lower.ends_with("cmd.exe") || lower == "cmd" {
                cmd.args(["/K", "chcp 65001 > nul"]);
            } else if lower.ends_with("bash.exe") || lower == "bash" {
                if use_shell_integration {
                    if let Some(script_path) = write_init_script("mytermin_shell_init.sh", BASH_INIT_SCRIPT) {
                        cmd.args(["--init-file", &script_path]);
                    }
                }
            }
        }

        let mut effective_cwd: Option<String> = None;
        if let Some(dir) = cwd {
            let clean_dir = dir.trim_matches('"').trim();
            if !clean_dir.is_empty() && std::path::Path::new(clean_dir).exists() {
                cmd.cwd(clean_dir);
                effective_cwd = Some(clean_dir.to_string());
            }
        }
        if effective_cwd.is_none() {
            effective_cwd = std::env::current_dir().ok().map(|p| p.to_string_lossy().to_string());
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn command: {}", e))?;
        
        let pid = child.process_id();

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone reader: {}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take writer: {}", e))?;

        let session_id = id.clone();
        let app_handle = app.clone();
        let (tx, rx) = crossbeam_channel::bounded::<Vec<u8>>(128);

        // Reader thread membaca raw bytes dari PTY dengan backpressure channel
        std::thread::spawn(move || {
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
        });

        // Emitter thread menggabungkan burst kecil (<= 4ms / 64KB) agar WebView2 IPC tidak flood
        std::thread::spawn(move || {
            let mut leftover = Vec::new();
            let event_name = format!("pty-data-{}", session_id);
            while let Ok(first) = rx.recv() {
                let mut combined = if leftover.is_empty() {
                    first
                } else {
                    let mut c = std::mem::take(&mut leftover);
                    c.extend_from_slice(&first);
                    c
                };

                while combined.len() < 65536 {
                    match rx.try_recv() {
                        Ok(more) => combined.extend_from_slice(&more),
                        Err(_) => {
                            if combined.len() < 1024 {
                                if let Ok(more) = rx.recv_timeout(std::time::Duration::from_millis(4)) {
                                    combined.extend_from_slice(&more);
                                    continue;
                                }
                            }
                            break;
                        }
                    }
                }

                match std::str::from_utf8(&combined) {
                    Ok(valid_str) => {
                        let _ = app_handle.emit(&event_name, valid_str);
                    }
                    Err(e) => {
                        let valid_up_to = e.valid_up_to();
                        if valid_up_to > 0 {
                            if let Ok(valid_str) = std::str::from_utf8(&combined[..valid_up_to]) {
                                let _ = app_handle.emit(&event_name, valid_str);
                            }
                        }
                        if let Some(error_len) = e.error_len() {
                            let remaining_start = valid_up_to + error_len;
                            if remaining_start < combined.len() {
                                leftover = combined[remaining_start..].to_vec();
                            }
                        } else {
                            leftover = combined[valid_up_to..].to_vec();
                        }
                    }
                }
            }

            if !leftover.is_empty() {
                let data = String::from_utf8_lossy(&leftover).to_string();
                let _ = app_handle.emit(&event_name, data);
            }
            let exit_event = format!("pty-exit-{}", session_id);
            let _ = app_handle.emit(&exit_event, ());
        });

        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        sessions.insert(
            id,
            PtySession {
                pid,
                child,
                master: pair.master,
                writer,
                cwd: effective_cwd,
            },
        );

        Ok(())
    }

    pub fn write_pty(&self, id: &str, data: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        if let Some(session) = sessions.get_mut(id) {
            if let Err(e) = session.writer.write_all(data.as_bytes()) {
                // Jangan gagal jika pipe terminal sudah ditutup di Windows (os error 232 / BrokenPipe)
                if e.kind() == std::io::ErrorKind::BrokenPipe
                    || e.raw_os_error() == Some(232)
                {
                    return Ok(());
                }
                return Err(format!("Write failed: {}", e));
            }
            if let Err(e) = session.writer.flush() {
                if e.kind() == std::io::ErrorKind::BrokenPipe
                    || e.raw_os_error() == Some(232)
                {
                    return Ok(());
                }
                return Err(format!("Flush failed: {}", e));
            }
            Ok(())
        } else {
            Ok(())
        }
    }

    pub fn resize_pty(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().map_err(|e| e.to_string())?;
        if let Some(session) = sessions.get(id) {
            if let Err(e) = session.master.resize(PtySize {
                rows,
                cols,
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
        } else {
            Ok(())
        }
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
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
            }
            let _ = session.child.kill();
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

        for mut session in drained {
            if let Some(pid) = session.pid {
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    let _ = std::process::Command::new("taskkill")
                        .args(["/F", "/T", "/PID", &pid.to_string()])
                        .creation_flags(CREATE_NO_WINDOW)
                        .spawn();
                }
            }
            let _ = session.child.kill();
        }
    }

    pub fn update_session_cwd(&self, id: &str, cwd: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions.get_mut(id) {
                let clean = cwd.trim_matches('"').trim();
                if !clean.is_empty() {
                    session.cwd = Some(clean.to_string());
                }
            }
        }
    }

    pub fn get_session_cwd(&self, id: &str) -> Option<String> {
        let (raw_pid, fallback_cwd) = {
            let sessions = self.sessions.lock().ok()?;
            let session = sessions.get(id)?;
            (session.pid, session.cwd.clone())
        };

        if let Some(pid) = raw_pid {
            let parent_sys_pid = Pid::from_u32(pid);
            if let Ok(mut sys) = self.sys.lock() {
                sys.refresh_processes_specifics(
                    ProcessesToUpdate::All,
                    true,
                    ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet),
                );

                let mut relevant_pids = vec![parent_sys_pid];
                for (p_id, p_info) in sys.processes() {
                    if let Some(p_parent) = p_info.parent() {
                        if p_parent == parent_sys_pid {
                            relevant_pids.push(*p_id);
                        }
                    }
                }

                sys.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&relevant_pids),
                    true,
                    ProcessRefreshKind::nothing().with_cwd(UpdateKind::Always),
                );

                // Cek anak proses terlebih dahulu
                for (_p_id, p_info) in sys.processes() {
                    if let Some(p_parent) = p_info.parent() {
                        if p_parent == parent_sys_pid {
                            if let Some(child_cwd) = p_info.cwd() {
                                let c_str = child_cwd.to_string_lossy().to_string();
                                if !c_str.is_empty() {
                                    self.update_session_cwd(id, &c_str);
                                    return Some(c_str);
                                }
                            }
                        }
                    }
                }

                // Cek proses shell utama
                if let Some(proc) = sys.process(parent_sys_pid) {
                    if let Some(c) = proc.cwd() {
                        let path_str = c.to_string_lossy().to_string();
                        if !path_str.is_empty() {
                            self.update_session_cwd(id, &path_str);
                            return Some(path_str);
                        }
                    }
                }
            }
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

        // Salin ID dan PID sesi dengan cepat lalu lepas sessions lock
        // agar write_pty dan input user tidak terblokir selama sysinfo berjalan.
        let session_targets: Vec<(String, Option<u32>, Option<String>)> = {
            let sessions = match self.sessions.lock() {
                Ok(s) => s,
                Err(_) => return HashMap::new(),
            };
            sessions
                .iter()
                .map(|(id, s)| (id.clone(), s.pid, s.cwd.clone()))
                .collect()
        };

        let mut sys = match self.sys.lock() {
            Ok(s) => s,
            Err(_) => return HashMap::new(),
        };

        // 1. Refresh pohon proses ringan (tanpa CPU/Memory/CWD ke semua proses OS)
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_exe(UpdateKind::OnlyIfNotSet),
        );

        // 2. Kumpulkan HANYA PID proses shell dan anak-anaknya
        let mut relevant_pids: Vec<Pid> = Vec::new();
        for (_, raw_pid, _) in &session_targets {
            if let Some(pid) = raw_pid {
                let parent_sys_pid = Pid::from_u32(*pid);
                relevant_pids.push(parent_sys_pid);
                for (p_id, p_info) in sys.processes() {
                    if let Some(p_parent) = p_info.parent() {
                        if p_parent == parent_sys_pid {
                            relevant_pids.push(*p_id);
                        }
                    }
                }
            }
        }

        // 3. Refresh CPU, Memory, dan CWD HANYA untuk target yang relevan
        if !relevant_pids.is_empty() {
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&relevant_pids),
                true,
                ProcessRefreshKind::nothing()
                    .with_memory()
                    .with_cpu()
                    .with_cwd(UpdateKind::Always),
            );
        }

        let mut stats_map = HashMap::new();

        for (id, raw_pid_opt, cached_cwd) in session_targets {
            if let Some(raw_pid) = raw_pid_opt {
                let parent_sys_pid = Pid::from_u32(raw_pid);
                let mut total_cpu = 0.0f32;
                let mut is_running = false;
                let mut main_proc_name = String::new();
                let mut child_count = 0usize;

                let mut detected_cwd: Option<String> = None;

                // Ambil proses utama atau anak proses yang paling aktif
                let mut max_proc_mem = 0u64;
                if let Some(proc) = sys.process(parent_sys_pid) {
                    is_running = true;
                    total_cpu += proc.cpu_usage();
                    max_proc_mem = max_proc_mem.max(proc.memory());
                    main_proc_name = proc.name().to_string_lossy().to_string();
                    if let Some(c) = proc.cwd() {
                        let path_str = c.to_string_lossy().to_string();
                        if !path_str.is_empty() {
                            detected_cwd = Some(path_str);
                        }
                    }
                }

                // Temukan anak proses (misal: node.exe, cargo.exe, opencode.exe yang di-spawn di dalam PowerShell)
                let mut child_mem_sum = 0u64;
                for (_p_id, p_info) in sys.processes() {
                    if let Some(p_parent) = p_info.parent() {
                        if p_parent == parent_sys_pid {
                            child_count += 1;
                            total_cpu += p_info.cpu_usage();
                            child_mem_sum += p_info.memory();
                            let child_name = p_info.name().to_string_lossy().to_string();
                            if !child_name.is_empty() && child_name != "conhost.exe" {
                                main_proc_name = child_name;
                            }
                            if let Some(child_cwd) = p_info.cwd() {
                                let c_str = child_cwd.to_string_lossy().to_string();
                                if !c_str.is_empty() {
                                    detected_cwd = Some(c_str);
                                }
                            }
                        }
                    }
                }

                // Jika ada child process aktif (seperti opencode/node), gunakan memory child process utama
                // agar tidak overcount shared mapped DLLs antara parent dan child
                let effective_mem = if child_count > 0 {
                    child_mem_sum
                } else {
                    max_proc_mem
                };

                let memory_mb = (effective_mem as f32) / (1024.0 * 1024.0);

                if let Some(ref cwd_str) = detected_cwd {
                    self.update_session_cwd(&id, cwd_str);
                } else if detected_cwd.is_none() && cached_cwd.is_some() {
                    detected_cwd = cached_cwd;
                }

                stats_map.insert(
                    id.clone(),
                    PtyStats {
                        pid: Some(raw_pid),
                        process_name: if main_proc_name.is_empty() { "PowerShell".to_string() } else { main_proc_name },
                        cpu_usage: (total_cpu * 10.0).round() / 10.0,
                        memory_mb: (memory_mb * 10.0).round() / 10.0,
                        is_running,
                        child_count,
                        cwd: detected_cwd,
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
            *cache = Some((std::time::Instant::now(), stats_map.clone()));
        }

        stats_map
    }
}
