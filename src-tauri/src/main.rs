// Prevents additional console window on Windows in release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod pty;

use pty::{PtyManager, PtyStats, ShellInfo};
use std::collections::HashMap;
use std::path::Path;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

async fn run_blocking<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

#[tauri::command]
async fn create_pty(
    app: AppHandle,
    state: State<'_, PtyManager>,
    id: String,
    shell: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    env: Option<HashMap<String, String>>,
    shell_integration: Option<bool>,
) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.spawn_pty(app, id, shell, cwd, cols, rows, env, shell_integration)).await
}

#[tauri::command]
fn write_pty(state: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    state.write_pty(&id, data)
}

#[tauri::command]
async fn resize_pty(
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.resize_pty(&id, cols, rows)).await
}

#[tauri::command]
async fn kill_pty(state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.kill_pty(&id)).await
}

#[tauri::command]
async fn kill_all_ptys(state: State<'_, PtyManager>) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        manager.kill_all();
        Ok(())
    }).await
}

#[tauri::command]
async fn get_all_pty_stats(state: State<'_, PtyManager>) -> Result<HashMap<String, PtyStats>, String> {
    let manager = state.inner().clone();
    run_blocking(move || Ok(manager.get_all_stats())).await
}

#[tauri::command]
async fn get_pty_cwd(state: State<'_, PtyManager>, id: String) -> Result<Option<String>, String> {
    let manager = state.inner().clone();
    run_blocking(move || Ok(manager.get_session_cwd(&id))).await
}

#[tauri::command]
fn set_pty_cwd(state: State<'_, PtyManager>, id: String, cwd: String) {
    state.update_session_cwd(&id, &cwd);
}

#[tauri::command]
async fn get_available_shells() -> Result<Vec<ShellInfo>, String> {
    run_blocking(|| {
        let mut shells = Vec::new();

        if cfg!(target_os = "windows") {
            // PowerShell 7 (pwsh)
            if Path::new("C:\\Program Files\\PowerShell\\7\\pwsh.exe").exists() {
                shells.push(ShellInfo {
                    name: "PowerShell 7".into(),
                    path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe".into(),
                    icon: "powershell".into(),
                });
            }
            // Windows PowerShell (5.1)
            shells.push(ShellInfo {
                name: "Windows PowerShell".into(),
                path: "powershell.exe".into(),
                icon: "powershell".into(),
            });
            // Command Prompt
            shells.push(ShellInfo {
                name: "Command Prompt".into(),
                path: "cmd.exe".into(),
                icon: "terminal".into(),
            });
            // Git Bash
            if Path::new("C:\\Program Files\\Git\\bin\\bash.exe").exists() {
                shells.push(ShellInfo {
                    name: "Git Bash".into(),
                    path: "C:\\Program Files\\Git\\bin\\bash.exe".into(),
                    icon: "git".into(),
                });
            }
            // WSL
            shells.push(ShellInfo {
                name: "WSL (Default)".into(),
                path: "wsl.exe".into(),
                icon: "linux".into(),
            });
            // Distro WSL terinstall sebagai pilihan shell terpisah
            for distro in list_wsl_distros() {
                shells.push(ShellInfo {
                    name: format!("WSL: {}", distro),
                    path: format!("wsl.exe -d {}", distro),
                    icon: "linux".into(),
                });
            }
        } else {
            shells.push(ShellInfo {
                name: "Bash".into(),
                path: "/bin/bash".into(),
                icon: "terminal".into(),
            });
            shells.push(ShellInfo {
                name: "Zsh".into(),
                path: "/bin/zsh".into(),
                icon: "terminal".into(),
            });
        }

        Ok(shells)
    }).await
}

const MAX_TEMP_BYTES: usize = 50 * 1024 * 1024;

const IGNORED_NAMES: &[&str] = &[
    ".git", "node_modules", "target", ".nuxt", ".output", "dist", ".cargo", ".idea", ".vscode",
    "package-lock.json", "Cargo.lock", "pnpm-lock.yaml", "yarn.lock", "bun.lockb",
    "build", ".next", ".svelte-kit", "vendor", "__pycache__",
    ".venv", "venv", "env", ".turbo", ".cache", "coverage",
];

const IGNORED_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "ico", "webp", "bmp", "tiff", "mp4", "mp3", "wav", "ogg",
    "zip", "tar", "gz", "7z", "rar", "exe", "dll", "so", "dylib", "bin", "iso", "pdf",
    "woff", "woff2", "ttf", "eot", "pyc", "class", "o", "obj", "map",
    "wasm", "db", "sqlite", "sqlite3", "lockb", "pack",
];

fn is_ignored_name(name: &str) -> bool {
    #[cfg(windows)]
    {
        IGNORED_NAMES.iter().any(|n| n.eq_ignore_ascii_case(name))
    }
    #[cfg(not(windows))]
    {
        IGNORED_NAMES.contains(&name)
    }
}

fn is_ignored_ext(ext: &str) -> bool {
    IGNORED_EXTENSIONS.iter().any(|e| e.eq_ignore_ascii_case(ext))
}

fn meta_is_reparse_point(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn is_symlink_or_junction(ft: &std::fs::FileType, path: &Path) -> bool {
    if ft.is_symlink() {
        return true;
    }
    // Di Windows hanya cek FILE_ATTRIBUTE_REPARSE_POINT untuk direktori (junction),
    // agar file placeholder cloud OneDrive (regular file reparse point) tidak ikut dilewati.
    #[cfg(windows)]
    if ft.is_dir() {
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            return meta_is_reparse_point(&meta);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    false
}

fn write_file_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    write_file_atomic_opt(path, content, true)
}

fn write_file_atomic_opt(path: &Path, content: &[u8], sync_file: bool) -> Result<(), String> {
    use std::io::Write;
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp_path = parent.join(format!(".{}.mytermin_tmp_{}", base, uuid::Uuid::new_v4().simple()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp_path)?;
        f.write_all(content)?;
        if sync_file {
            f.sync_all()?;
        }
        drop(f);
        // Di Windows Defender / file watcher dapat memicu sharing violation singkat saat rename
        let mut last_err = None;
        for attempt in 0..3 {
            match std::fs::rename(&tmp_path, path) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    let retryable = matches!(e.raw_os_error(), Some(5) | Some(32) | Some(33));
                    last_err = Some(e);
                    if !retryable || attempt == 2 {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20 * (attempt as u64 + 1)));
                }
            }
        }
        Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename failed")))
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e.to_string());
    }
    Ok(())
}

fn sanitize_temp_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|f| f.to_str())
        .unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control()
                || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                c
            }
        })
        .take(120)
        .collect();
    cleaned.trim_matches(|c| c == '.' || c == ' ').to_string()
}

fn prune_stale_mytermin_temp_files() {
    use std::sync::atomic::{AtomicU64, Ordering};
    static LAST_PRUNE_SECS: AtomicU64 = AtomicU64::new(0);
    const PRUNE_INTERVAL_SECS: u64 = 60 * 60;

    let now = std::time::SystemTime::now();
    let now_secs = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let last = LAST_PRUNE_SECS.load(Ordering::Relaxed);
    if now_secs > 0 && last > 0 && now_secs.saturating_sub(last) < PRUNE_INTERVAL_SECS {
        return;
    }
    if now_secs > 0
        && LAST_PRUNE_SECS
            .compare_exchange(last, now_secs, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }

    let max_age = std::time::Duration::from_secs(24 * 60 * 60);
    if let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if !name_str.starts_with("mytermin_") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if !meta.is_file() {
                    continue;
                }
                if let Ok(modified) = meta.modified() {
                    if now.duration_since(modified).map(|d| d > max_age).unwrap_or(false) {
                        let _ = std::fs::remove_file(entry.path());
                    }
                }
            }
        }
    }
}

fn is_windows_abs_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return true;
    }
    if s.starts_with("\\\\") && s.len() > 2 {
        return true;
    }
    false
}

fn sanitize_bracketed_paste(content: &str) -> String {
    if content.contains("\x1b[200~") || content.contains("\x1b[201~") {
        content
            .replace("\x1b[200~", "")
            .replace("\x1b[201~", "")
    } else {
        content.to_string()
    }
}

fn percent_decode_header(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
async fn save_temp_file_raw(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => {
            if b.len() > MAX_TEMP_BYTES {
                return Err("Ukuran file melebihi batas maksimum (50MB)".into());
            }
            b.clone()
        }
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("Body raw binary diperlukan".into());
        }
    };
    let filename = request
        .headers()
        .get("x-filename")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_header)
        .unwrap_or_default();
    let is_image = request
        .headers()
        .get("x-is-image")
        .and_then(|v| v.to_str().ok())
        .map(|s| s == "1")
        .unwrap_or(false);

    run_blocking(move || {
        prune_stale_mytermin_temp_files();
        let temp_path = if is_image {
            let ext = filename
                .chars()
                .filter(|c| c.is_alphanumeric())
                .take(10)
                .collect::<String>();
            let clean_ext = if ext.is_empty() { "png".to_string() } else { ext };
            std::env::temp_dir().join(format!("mytermin_img_{}.{}", uuid::Uuid::new_v4(), clean_ext))
        } else {
            let file_stem = sanitize_temp_filename(&filename);
            let safe_filename = if file_stem.is_empty() {
                format!("mytermin_file_{}.bin", uuid::Uuid::new_v4())
            } else {
                format!("mytermin_{}_{}", uuid::Uuid::new_v4(), file_stem)
            };
            std::env::temp_dir().join(safe_filename)
        };

        std::fs::write(&temp_path, raw_bytes).map_err(|e| e.to_string())?;
        Ok(temp_path.to_string_lossy().to_string())
    }).await
}

#[tauri::command]
async fn get_clipboard_files() -> Result<Vec<String>, String> {
    run_blocking(|| {
        #[cfg(target_os = "windows")]
        {
            if let Ok(_clip) = clipboard_win::Clipboard::new_attempts(10) {
                if let Ok(files) = clipboard_win::get_clipboard(clipboard_win::formats::FileList) {
                    return Ok(files);
                }
            }
        }
        Ok(Vec::new())
    }).await
}

#[tauri::command]
async fn paste_from_clipboard(state: State<'_, PtyManager>, id: String) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        // OpenCode membaca attachment dari bracketed paste, bukan input PTY biasa.
        // Bersihkan marker ESC[200~ / ESC[201~ di dalam konten untuk mencegah breakout injection.
        let bracketed_paste = |content: &str| {
            format!("\x1b[200~{}\x1b[201~", sanitize_bracketed_paste(content))
        };

        // Buka clipboard Windows sekali saja untuk mengecek FileList, image, dan text.
        #[cfg(target_os = "windows")]
        {
            if let Ok(_clip) = clipboard_win::Clipboard::new_attempts(10) {
                let files: Vec<String> = clipboard_win::get_clipboard(clipboard_win::formats::FileList)
                    .unwrap_or_default();
                if !files.is_empty() {
                    let quoted: Vec<String> = files
                        .iter()
                        .map(|f| format!("\"{}\"", sanitize_bracketed_paste(f)))
                        .collect();
                    let joined = format!("{} ", quoted.join(" "));
                    let payload = bracketed_paste(&joined);
                    return manager.write_pty(&id, payload);
                }

                if clipboard_win::is_format_avail(clipboard_win::formats::CF_DIB)
                    || clipboard_win::is_format_avail(clipboard_win::formats::CF_BITMAP)
                {
                    let payload = bracketed_paste("");
                    return manager.write_pty(&id, payload);
                }

                if let Ok(text) = clipboard_win::get_clipboard_string() {
                    if !text.is_empty() {
                        let clean_text = sanitize_bracketed_paste(&text);
                        let trimmed = clean_text.trim();
                        if is_windows_abs_path(trimmed) && trimmed.contains(' ') && !trimmed.starts_with('"') {
                            let quoted = format!("\"{}\" ", trimmed);
                            return manager.write_pty(&id, quoted);
                        }
                        let payload = bracketed_paste(&clean_text);
                        return manager.write_pty(&id, payload);
                    }
                    return Ok(());
                }
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            if clipboard_has_image() {
                let payload = bracketed_paste("");
                return manager.write_pty(&id, payload);
            }

            // Fallback via arboard
            let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
            if let Ok(text) = clipboard.get_text() {
                if !text.is_empty() {
                    let clean_text = sanitize_bracketed_paste(&text);
                    let trimmed = clean_text.trim();
                    if is_windows_abs_path(trimmed) && trimmed.contains(' ') && !trimmed.starts_with('"') {
                        let quoted = format!("\"{}\" ", trimmed);
                        return manager.write_pty(&id, quoted);
                    }
                    let payload = bracketed_paste(&clean_text);
                    return manager.write_pty(&id, payload);
                }
            }
        }

        Ok(())
    }).await
}

#[cfg(not(target_os = "windows"))]
fn clipboard_has_image() -> bool {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_image())
        .is_ok()
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: Option<u64>,
}

#[tauri::command]
async fn pick_folder() -> Result<Option<String>, String> {
    let folder = rfd::AsyncFileDialog::new()
        .set_title("Pilih Folder Project")
        .pick_folder()
        .await;

    Ok(folder.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
async fn read_directory(path: String) -> Result<Vec<FileEntry>, String> {
    run_blocking(move || {
        let p = Path::new(&path);
        match std::fs::metadata(p) {
            Ok(m) if m.is_dir() => {}
            _ => return Err("Direktori tidak ditemukan".into()),
        }

        let read_res = std::fs::read_dir(p).map_err(|e| e.to_string())?;
        let mut entries = Vec::new();

        for entry in read_res.flatten() {
            let entry_path = entry.path();
            let file_type = entry.file_type().ok();
            let (is_dir, size) = if let Some(ft) = file_type {
                if ft.is_symlink() {
                    // Ikuti symlink satu level hanya untuk tampilan direktori (bukan rekursi)
                    let meta = std::fs::metadata(&entry_path).ok();
                    let d = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                    let s = if !d { meta.map(|m| m.len()) } else { None };
                    (d, s)
                } else {
                    let d = ft.is_dir();
                    let s = if !d {
                        entry.metadata().ok().map(|m| m.len())
                    } else {
                        None
                    };
                    (d, s)
                }
            } else {
                (false, None)
            };
            let name = entry.file_name().to_string_lossy().to_string();

            entries.push(FileEntry {
                name,
                path: entry_path.to_string_lossy().to_string(),
                is_dir,
                size,
            });
        }

        entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));

        Ok(entries)
    }).await
}

#[tauri::command]
async fn read_file_content(path: String) -> Result<String, String> {
    run_blocking(move || {
        let p = Path::new(&path);
        let metadata = std::fs::metadata(p).map_err(|_| "File tidak ditemukan atau berupa folder".to_string())?;
        if metadata.is_dir() {
            return Err("File tidak ditemukan atau berupa folder".into());
        }
        if metadata.len() > 5 * 1024 * 1024 {
            return Err("Ukuran file terlalu besar (> 5MB)".into());
        }

        std::fs::read_to_string(p).map_err(|e| format!("Gagal membaca file: {}", e))
    }).await
}

#[tauri::command]
async fn save_file_content(path: String, content: String) -> Result<(), String> {
    run_blocking(move || {
        let p = Path::new(&path);
        if p.is_dir() {
            return Err("Path target berupa folder".into());
        }

        write_file_atomic(p, content.as_bytes()).map_err(|e| format!("Gagal menyimpan file: {}", e))
    }).await
}

fn normalize_path_lexical(p: &Path) -> String {
    let raw = p.to_string_lossy().replace('\\', "/");
    let mut prefix = String::new();
    let mut rest = raw.as_str();

    // Pertahankan drive prefix (mis. "C:") atau UNC prefix ("//server/share")
    if rest.starts_with("//") {
        let after = &rest[2..];
        let mut parts = after.splitn(3, '/');
        if let (Some(server), Some(share)) = (parts.next(), parts.next()) {
            if !server.is_empty() && !share.is_empty() {
                prefix = format!("//{}/{}", server, share);
                rest = parts.next().unwrap_or("");
            }
        }
    } else if rest.len() >= 2 && rest.as_bytes()[0].is_ascii_alphabetic() && rest.as_bytes()[1] == b':' {
        prefix = rest[..2].to_string();
        rest = &rest[2..];
    } else if rest.starts_with('/') {
        prefix = String::new();
    }

    let is_abs = rest.starts_with('/') || !prefix.is_empty();
    let mut segs: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if !segs.is_empty() && *segs.last().unwrap() != ".." {
                segs.pop();
            } else if !is_abs {
                segs.push(seg);
            }
        } else {
            segs.push(seg);
        }
    }

    let joined = if !prefix.is_empty() {
        if segs.is_empty() {
            prefix
        } else {
            format!("{}/{}", prefix, segs.join("/"))
        }
    } else if raw.starts_with('/') {
        format!("/{}", segs.join("/"))
    } else {
        segs.join("/")
    };

    let trimmed = joined.trim_end_matches('/');
    let result = if trimmed.is_empty() && raw.starts_with('/') {
        "/".to_string()
    } else {
        trimmed.to_string()
    };

    if cfg!(windows) {
        result.to_lowercase()
    } else {
        result
    }
}

fn is_same_or_subpath(parent: &Path, child: &Path) -> bool {
    let p_str = normalize_path_lexical(parent);
    let c_str = normalize_path_lexical(child);
    if p_str.is_empty() {
        return false;
    }
    if p_str == "/" {
        return c_str.starts_with('/');
    }
    c_str == p_str || c_str.starts_with(&format!("{}/", p_str))
}

#[tauri::command]
async fn create_file(path: String) -> Result<(), String> {
    run_blocking(move || {
        let p = Path::new(&path);
        if let Some(parent) = p.parent() {
            if !parent.exists() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
        }
        if p.exists() {
            return Err("File sudah ada".into());
        }
        std::fs::write(p, "").map_err(|e| format!("Gagal membuat file: {}", e))
    }).await
}

#[tauri::command]
async fn create_dir(path: String) -> Result<(), String> {
    run_blocking(move || {
        let p = Path::new(&path);
        if p.exists() {
            return Err("Folder sudah ada".into());
        }
        std::fs::create_dir_all(p).map_err(|e| format!("Gagal membuat folder: {}", e))
    }).await
}

#[tauri::command]
async fn rename_path(old_path: String, new_path: String) -> Result<(), String> {
    run_blocking(move || {
        let old_trimmed = old_path.trim_end_matches(|c| c == '/' || c == '\\');
        let new_trimmed = new_path.trim_end_matches(|c| c == '/' || c == '\\');
        let old_p = Path::new(if old_trimmed.is_empty() { old_path.as_str() } else { old_trimmed });
        let new_p = Path::new(if new_trimmed.is_empty() { new_path.as_str() } else { new_trimmed });
        if !old_p.exists() {
            return Err("Path asal tidak ditemukan".into());
        }

        let is_case_only_rename = old_p.to_string_lossy().eq_ignore_ascii_case(&new_p.to_string_lossy())
            && old_p.to_string_lossy() != new_p.to_string_lossy();

        if new_p.exists() && !is_case_only_rename {
            return Err("Path tujuan sudah ada".into());
        }
        if old_p.is_dir() && is_same_or_subpath(old_p, new_p) && !is_case_only_rename {
            return Err("Tidak dapat memindahkan folder ke dalam dirinya sendiri".into());
        }
        if let Some(parent) = new_p.parent() {
            if !parent.as_os_str().is_empty() && !parent.exists() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        if is_case_only_rename {
            let parent = old_p
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            let old_name = old_p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("rename");
            let temp_p = parent.join(format!("{}_{}.tmp", old_name, uuid::Uuid::new_v4().simple()));
            std::fs::rename(old_p, &temp_p).map_err(|e| format!("Gagal mengubah nama: {}", e))?;
            if let Err(e) = std::fs::rename(&temp_p, new_p) {
                // Rollback ke nama asli agar file/folder tidak hilang dengan nama temp
                let _ = std::fs::rename(&temp_p, old_p);
                return Err(format!("Gagal mengubah nama: {}", e));
            }
            return Ok(());
        }
        std::fs::rename(old_p, new_p).map_err(|e| format!("Gagal memindahkan / mengubah nama: {}", e))
    }).await
}

fn copy_dir_all(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> std::io::Result<()> {
    std::fs::create_dir_all(&dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let path = entry.path();
        if is_symlink_or_junction(&ty, &path) {
            continue;
        }
        if ty.is_dir() {
            copy_dir_all(path, dst.as_ref().join(entry.file_name()))?;
        } else {
            std::fs::copy(path, dst.as_ref().join(entry.file_name()))?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn copy_path(src: String, dst: String) -> Result<(), String> {
    run_blocking(move || {
        let src_p = Path::new(&src);
        let dst_p = Path::new(&dst);
        if !src_p.exists() {
            return Err("Path sumber tidak ditemukan".into());
        }
        if dst_p.exists() {
            return Err("Path tujuan sudah ada".into());
        }
        if src_p.is_dir() && is_same_or_subpath(src_p, dst_p) {
            return Err("Tidak dapat menyalin folder ke dalam dirinya sendiri".into());
        }
        if let Some(parent) = dst_p.parent() {
            if !parent.exists() {
                let _ = std::fs::create_dir_all(parent);
            }
        }
        if src_p.is_dir() {
            copy_dir_all(src_p, dst_p).map_err(|e| format!("Gagal menyalin folder: {}", e))
        } else {
            std::fs::copy(src_p, dst_p).map_err(|e| format!("Gagal menyalin file: {}", e))?;
            Ok(())
        }
    }).await
}

#[tauri::command]
async fn path_exists(path: String) -> Result<bool, String> {
    run_blocking(move || Ok(Path::new(&path).exists())).await
}

fn clear_readonly_recursive(path: &Path) {
    let mut stack = vec![path.to_path_buf()];
    while let Some(curr) = stack.pop() {
        let meta = match std::fs::symlink_metadata(&curr) {
            Ok(m) => m,
            Err(_) => continue,
        };
        let ft = meta.file_type();
        if meta_is_reparse_point(&meta) {
            continue;
        }
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(&curr, perms);
        }
        if ft.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&curr) {
                for entry in entries.flatten() {
                    stack.push(entry.path());
                }
            }
        }
    }
}

#[tauri::command]
async fn delete_path(path: String) -> Result<(), String> {
    run_blocking(move || {
        let p = Path::new(&path);
        let sym_meta = std::fs::symlink_metadata(p).map_err(|_| "Path tidak ditemukan".to_string())?;
        let ft = sym_meta.file_type();

        // Jika symlink atau junction Windows, hapus link-nya saja tanpa menyentuh target
        if meta_is_reparse_point(&sym_meta) {
            let is_dir_link = ft.is_dir() || std::fs::metadata(p).map(|m| m.is_dir()).unwrap_or(false);
            if cfg!(windows) && is_dir_link {
                return std::fs::remove_dir(p)
                    .or_else(|_| std::fs::remove_file(p))
                    .map_err(|e| format!("Gagal menghapus link folder: {}", e));
            }
            return std::fs::remove_file(p)
                .map_err(|e| format!("Gagal menghapus link: {}", e));
        }

        if ft.is_dir() {
            clear_readonly_recursive(p);
            std::fs::remove_dir_all(p).map_err(|e| format!("Gagal menghapus folder: {}", e))
        } else {
            let mut perms = sym_meta.permissions();
            if perms.readonly() {
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(p, perms);
            }
            std::fs::remove_file(p).map_err(|e| format!("Gagal menghapus file: {}", e))
        }
    }).await
}

#[tauri::command]
async fn resolve_import_path(base_paths: Vec<String>, extensions: Vec<String>) -> Result<Option<String>, String> {
    run_blocking(move || {
        for base in &base_paths {
            let base_p = Path::new(base);
            if base_p.is_file() {
                return Ok(Some(base.clone()));
            }
            for ext in &extensions {
                let candidate = format!("{}{}", base, ext);
                let cp = Path::new(&candidate);
                if cp.is_file() {
                    return Ok(Some(candidate));
                }
            }
        }
        Ok(None)
    }).await
}

#[tauri::command]
async fn list_all_files(root_path: String, max_files: Option<usize>) -> Result<Vec<String>, String> {
    run_blocking(move || {
        let root = Path::new(&root_path);
        if !root.exists() || !root.is_dir() {
            return Err("Root folder tidak valid".into());
        }

        let max_limit = max_files.unwrap_or(3000);
        let mut results = Vec::new();
        // Gunakan BFS (VecDeque) agar file di level atas tidak tergusur folder dalam saat mencapai batas
        let mut queue = std::collections::VecDeque::new();
        queue.push_back(root.to_path_buf());

        while let Some(dir) = queue.pop_front() {
            if results.len() >= max_limit {
                break;
            }

            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let file_name = entry.file_name();
                    let name_str = file_name.to_string_lossy();
                    if is_ignored_name(name_str.as_ref()) {
                        continue;
                    }

                    let ft = match entry.file_type() {
                        Ok(ft) => ft,
                        Err(_) => continue,
                    };
                    let path = entry.path();
                    if is_symlink_or_junction(&ft, &path) {
                        continue;
                    }

                    if ft.is_dir() {
                        queue.push_back(path);
                    } else if ft.is_file() {
                        if let Ok(rel) = path.strip_prefix(root) {
                            results.push(rel.to_string_lossy().replace('\\', "/"));
                        }
                        if results.len() >= max_limit {
                            break;
                        }
                    }
                }
            }
        }

        results.sort();
        Ok(results)
    }).await
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitCommitItem {
    hash: String,
    short_hash: String,
    message: String,
    author: String,
    relative_time: String,
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitGraphNode {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    author: String,
    author_email: String,
    date: String,
    relative_time: String,
    subject: String,
    body: String,
    refs: Vec<String>,
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitCommitDiffFile {
    path: String,
    status: String, // "added", "modified", "deleted", "renamed"
    old_path: Option<String>,
    insertions: usize,
    deletions: usize,
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitCommitDetail {
    hash: String,
    short_hash: String,
    parents: Vec<String>,
    author: String,
    author_email: String,
    date: String,
    relative_time: String,
    subject: String,
    body: String,
    refs: Vec<String>,
    files: Vec<GitCommitDiffFile>,
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitFileDiffContent {
    path: String,
    old_path: Option<String>,
    original: String,
    modified: String,
    is_binary: bool,
    is_truncated: bool,
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitBranchCompareResult {
    base_branch: String,
    compare_branch: String,
    ahead_count: usize,
    behind_count: usize,
    ahead_commits: Vec<GitCommitItem>,
    behind_commits: Vec<GitCommitItem>,
    changed_files: Vec<GitCommitDiffFile>,
}

#[derive(serde::Serialize, Clone, Debug)]
struct ListeningPortInfo {
    protocol: String,
    local_address: String,
    port: u16,
    pid: u32,
    process_name: String,
}

#[derive(serde::Serialize, Clone)]
struct GitFileEntry {
    path: String,
    name: String,
    status: String,
    is_staged: bool,
    is_untracked: bool,
}

#[derive(serde::Serialize)]
struct GitStatusOverview {
    branch: String,
    staged: Vec<GitFileEntry>,
    unstaged: Vec<GitFileEntry>,
    untracked: Vec<GitFileEntry>,
}

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_BLOB_VIEW_BYTES: usize = 5 * 1024 * 1024;
const MAX_COMPARE_COMMITS: usize = 200;

fn new_git_cmd(root: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new("git");
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn new_git_readonly_cmd(root: &Path) -> std::process::Command {
    let mut cmd = new_git_cmd(root);
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd
}

const DEFAULT_MAX_CMD_OUTPUT: usize = 16 * 1024 * 1024;

fn kill_process_tree_best_effort(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id();
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn read_pipe_capped<R: std::io::Read>(reader: R, max_bytes: usize) -> (Vec<u8>, bool) {
    read_pipe_capped_ext(reader, max_bytes, false, false, None)
}

fn read_pipe_capped_ext<R: std::io::Read>(
    mut reader: R,
    max_bytes: usize,
    stop_on_trunc: bool,
    stop_on_binary: bool,
    abort_signal: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> (Vec<u8>, bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16384];
    let mut truncated = false;
    let mut checked_binary_len = 0usize;
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() < max_bytes {
                    let keep = (max_bytes - buf.len()).min(n);
                    buf.extend_from_slice(&chunk[..keep]);
                    if stop_on_binary && checked_binary_len < 8000 {
                        let end = buf.len().min(8000);
                        if buf[checked_binary_len..end].contains(&0) {
                            if let Some(ref flag) = abort_signal {
                                flag.store(true, std::sync::atomic::Ordering::Release);
                            }
                            break;
                        }
                        checked_binary_len = end;
                    }
                    if keep < n {
                        truncated = true;
                        if stop_on_trunc {
                            if let Some(ref flag) = abort_signal {
                                flag.store(true, std::sync::atomic::Ordering::Release);
                            }
                            break;
                        }
                    }
                } else {
                    truncated = true;
                    if stop_on_trunc {
                        if let Some(ref flag) = abort_signal {
                            flag.store(true, std::sync::atomic::Ordering::Release);
                        }
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }
    drop(reader);
    (buf, truncated)
}

fn run_cmd_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    run_cmd_with_timeout_inner(cmd, None, timeout, DEFAULT_MAX_CMD_OUTPUT)
}

fn run_cmd_with_timeout_capped_abort(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
    max_output_bytes: usize,
    stop_on_binary: bool,
) -> Result<(std::process::Output, bool /*stdout_truncated*/, bool /*aborted_early*/), String> {
    run_cmd_with_timeout_inner_ext(cmd, None, timeout, max_output_bytes, true, stop_on_binary)
}

fn run_cmd_with_timeout_stdin(
    cmd: &mut std::process::Command,
    input: &[u8],
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    run_cmd_with_timeout_inner(cmd, Some(input), timeout, DEFAULT_MAX_CMD_OUTPUT)
}

fn run_cmd_with_timeout_inner(
    cmd: &mut std::process::Command,
    input: Option<&[u8]>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
) -> Result<std::process::Output, String> {
    let (out, _, _) = run_cmd_with_timeout_inner_ext(cmd, input, timeout, max_output_bytes, false, false)?;
    Ok(out)
}

fn run_cmd_with_timeout_inner_ext(
    cmd: &mut std::process::Command,
    input: Option<&[u8]>,
    timeout: std::time::Duration,
    max_output_bytes: usize,
    stop_on_trunc: bool,
    stop_on_binary: bool,
) -> Result<(std::process::Output, bool, bool), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicBool, Ordering};
    if input.is_some() {
        cmd.stdin(std::process::Stdio::piped());
    } else {
        cmd.stdin(std::process::Stdio::null());
    }
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;

    if let Some(bytes) = input {
        if let Some(mut stdin) = child.stdin.take() {
            let owned = bytes.to_vec();
            std::thread::spawn(move || {
                let _ = stdin.write_all(&owned);
            });
        }
    }

    let early_abort = stop_on_trunc || stop_on_binary;
    let abort_signal = if early_abort {
        Some(std::sync::Arc::new(AtomicBool::new(false)))
    } else {
        None
    };

    let stdout_handle = child.stdout.take().map(|stdout| {
        let cap = max_output_bytes;
        let sig = abort_signal.clone();
        std::thread::spawn(move || read_pipe_capped_ext(stdout, cap, stop_on_trunc, stop_on_binary, sig))
    });

    let stderr_handle = child.stderr.take().map(|stderr| {
        let cap = 1024 * 1024;
        std::thread::spawn(move || read_pipe_capped(stderr, cap).0)
    });

    let start = std::time::Instant::now();
    let mut aborted_early = false;
    #[cfg(not(windows))]
    let mut sleep_ms = 5u64;
    let status = loop {
        if let Some(ref sig) = abort_signal {
            if sig.load(Ordering::Acquire) {
                aborted_early = true;
                kill_process_tree_best_effort(&mut child);
                break child.try_wait().ok().flatten().unwrap_or_else(|| {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::ExitStatusExt;
                        std::process::ExitStatus::from_raw(1)
                    }
                    #[cfg(not(windows))]
                    {
                        use std::os::unix::process::ExitStatusExt;
                        std::process::ExitStatus::from_raw(1)
                    }
                });
            }
        }

        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                let elapsed = start.elapsed();
                if elapsed >= timeout {
                    kill_process_tree_best_effort(&mut child);
                    // Jangan join tanpa batas bila grandchild eksternal tetap memegang pipe
                    if let Some(h) = stdout_handle {
                        let _ = std::thread::spawn(move || {
                            let _ = h.join();
                        });
                    }
                    if let Some(h) = stderr_handle {
                        let _ = std::thread::spawn(move || {
                            let _ = h.join();
                        });
                    }
                    return Err(format!("Perintah melebihi batas waktu ({}s)", timeout.as_secs()));
                }
                #[cfg(windows)]
                {
                    use std::os::windows::io::AsRawHandle;
                    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
                    use windows::Win32::System::Threading::WaitForSingleObject;
                    let remaining_ms = timeout.saturating_sub(elapsed).as_millis().min(u32::MAX as u128) as u32;
                    let wait_ms = if early_abort {
                        remaining_ms.min(25)
                    } else {
                        remaining_ms
                    };
                    let handle = HANDLE(child.as_raw_handle());
                    let wait_res = unsafe { WaitForSingleObject(handle, wait_ms) };
                    if wait_res == WAIT_OBJECT_0 {
                        continue;
                    }
                }
                #[cfg(not(windows))]
                {
                    std::thread::sleep(std::time::Duration::from_millis(sleep_ms));
                    sleep_ms = (sleep_ms * 2).min(25);
                }
            }
            Err(e) => {
                kill_process_tree_best_effort(&mut child);
                return Err(e.to_string());
            }
        }
    };

    let (stdout, stdout_truncated) = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = if aborted_early {
        if let Some(h) = stderr_handle {
            let _ = std::thread::spawn(move || {
                let _ = h.join();
            });
        }
        Vec::new()
    } else {
        stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default()
    };

    Ok((
        std::process::Output {
            status,
            stdout,
            stderr,
        },
        stdout_truncated,
        aborted_early,
    ))
}

fn validate_git_ref(r: &str) -> Result<String, String> {
    let trimmed = r.trim();
    if trimmed.is_empty() {
        return Err("Ref/hash git tidak boleh kosong".into());
    }
    if trimmed.starts_with('-') {
        return Err("Ref/hash git tidak valid (tidak boleh diawali '-')".into());
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("Ref/hash git mengandung karakter tidak valid".into());
    }
    Ok(trimmed.to_string())
}

fn unquote_git_path(s: &str) -> String {
    let trimmed = s.strip_prefix('"').and_then(|x| x.strip_suffix('"'));
    match trimmed {
        Some(inner) => inner
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
            .replace('\\', "/"),
        None => s.replace('\\', "/"),
    }
}

fn parse_porcelain_entry(line: &str) -> Option<(char, char, String)> {
    let bytes = line.as_bytes();
    if bytes.len() < 4 {
        return None;
    }
    let x = bytes[0] as char;
    let y = bytes[1] as char;
    let raw_path = &line[3..];
    // Pada rename/copy ("R  old -> new" atau "C  old -> new"), ambil path tujuan
    let dest = if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
        if let Some((_, new_part)) = raw_path.rsplit_once(" -> ") {
            new_part
        } else {
            raw_path
        }
    } else {
        raw_path
    };
    Some((x, y, unquote_git_path(dest)))
}

fn parse_status_branch_header(header: &str) -> String {
    let body = header.strip_prefix("## ").unwrap_or(header).trim();
    if let Some(rest) = body.strip_prefix("No commits yet on ") {
        return rest.trim().to_string();
    }
    if let Some(rest) = body.strip_prefix("Initial commit on ") {
        return rest.trim().to_string();
    }
    if body.starts_with("HEAD (no branch)") {
        return String::new();
    }
    body.split("...")
        .next()
        .unwrap_or("")
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_string()
}

fn parse_git_diff_files(name_status_z: &[u8], numstat_z: &[u8]) -> Vec<GitCommitDiffFile> {
    let mut numstat_map: HashMap<String, (usize, usize)> = HashMap::new();
    let mut n_tokens = numstat_z.split(|&b| b == 0);
    while let Some(tok) = n_tokens.next() {
        if tok.is_empty() {
            continue;
        }
        let s = String::from_utf8_lossy(tok);
        let mut parts = s.splitn(3, '\t');
        let ins = parts.next().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
        let del = parts.next().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
        let rest = parts.next().unwrap_or("");
        let path_key = if rest.is_empty() {
            // Rename format dengan -z: "<ins>\t<del>\t\0<old>\0<new>\0"
            let _old = n_tokens.next();
            match n_tokens.next() {
                Some(new_b) => String::from_utf8_lossy(new_b).replace('\\', "/"),
                None => continue,
            }
        } else {
            rest.replace('\\', "/")
        };
        numstat_map.insert(path_key, (ins, del));
    }

    let mut files = Vec::new();
    let mut tokens = name_status_z.split(|&b| b == 0);
    while let Some(status_tok) = tokens.next() {
        if status_tok.is_empty() {
            continue;
        }
        let code = String::from_utf8_lossy(status_tok);
        let first = code.chars().next().unwrap_or('M');
        let (status, old_path, path) = match first {
            'R' | 'C' => {
                let old_p = match tokens.next() {
                    Some(b) => Some(String::from_utf8_lossy(b).replace('\\', "/")),
                    None => break,
                };
                let new_p = match tokens.next() {
                    Some(b) => String::from_utf8_lossy(b).replace('\\', "/"),
                    None => break,
                };
                let st = if first == 'R' { "renamed" } else { "added" };
                (st.to_string(), old_p, new_p)
            }
            'A' => {
                let p = match tokens.next() {
                    Some(b) => String::from_utf8_lossy(b).replace('\\', "/"),
                    None => break,
                };
                ("added".to_string(), None, p)
            }
            'D' => {
                let p = match tokens.next() {
                    Some(b) => String::from_utf8_lossy(b).replace('\\', "/"),
                    None => break,
                };
                ("deleted".to_string(), None, p)
            }
            _ => {
                let p = match tokens.next() {
                    Some(b) => String::from_utf8_lossy(b).replace('\\', "/"),
                    None => break,
                };
                ("modified".to_string(), None, p)
            }
        };

        let (insertions, deletions) = numstat_map.get(&path).copied().unwrap_or((0, 0));
        files.push(GitCommitDiffFile {
            path,
            status,
            old_path,
            insertions,
            deletions,
        });
    }
    files
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|&b| b == 0)
}

fn git_read_blob_checked(root: &Path, spec: &str, max_bytes: usize) -> Option<(Vec<u8>, bool /*truncated*/, bool /*binary*/)> {
    // 1 proses saja dengan buffer pipe terbatas (max_bytes + 1) dan early-abort saat truncated/binary
    let mut show_cmd = new_git_readonly_cmd(root);
    show_cmd.args(["cat-file", "blob", spec]);
    let (out, pipe_trunc, aborted_early) = run_cmd_with_timeout_capped_abort(
        &mut show_cmd,
        std::time::Duration::from_secs(15),
        max_bytes.saturating_add(1),
        true,
    )
    .ok()?;
    if !aborted_early && !out.status.success() {
        return None;
    }
    if is_binary_bytes(&out.stdout) {
        return Some((Vec::new(), false, true));
    }
    let truncated = pipe_trunc || aborted_early || out.stdout.len() > max_bytes;
    let bytes = if out.stdout.len() > max_bytes {
        out.stdout[..max_bytes].to_vec()
    } else {
        out.stdout
    };
    Some((bytes, truncated, false))
}

fn list_git_remotes(root: &Path) -> Vec<String> {
    let mut cmd = new_git_readonly_cmd(root);
    cmd.arg("remote");
    if let Ok(out) = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10)) {
        if out.status.success() {
            return String::from_utf8_lossy(&out.stdout)
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect();
        }
    }
    Vec::new()
}

#[tauri::command]
async fn get_git_status_overview(repo_path: String) -> Result<GitStatusOverview, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }

        let mut status_cmd = new_git_readonly_cmd(root);
        status_cmd.args(["-c", "core.quotepath=false", "status", "--porcelain=v1", "-b"]);
        let status_out = run_cmd_with_timeout(&mut status_cmd, std::time::Duration::from_secs(15))?;
        let text = String::from_utf8_lossy(&status_out.stdout);

        let mut branch = String::new();
        let mut staged = Vec::new();
        let mut unstaged = Vec::new();
        let mut untracked = Vec::new();

        for line in text.lines() {
            if line.starts_with("## ") {
                branch = parse_status_branch_header(line);
                continue;
            }
            let (x, y, file_path) = match parse_porcelain_entry(line) {
                Some(parsed) => parsed,
                None => continue,
            };
            let name = file_path.rsplit('/').next().unwrap_or(&file_path).to_string();

            if x == '?' && y == '?' {
                untracked.push(GitFileEntry {
                    path: file_path,
                    name,
                    status: "?".into(),
                    is_staged: false,
                    is_untracked: true,
                });
            } else {
                if x != ' ' {
                    staged.push(GitFileEntry {
                        path: file_path.clone(),
                        name: name.clone(),
                        status: x.to_string(),
                        is_staged: true,
                        is_untracked: false,
                    });
                }
                if y != ' ' {
                    unstaged.push(GitFileEntry {
                        path: file_path,
                        name,
                        status: y.to_string(),
                        is_staged: false,
                        is_untracked: false,
                    });
                }
            }
        }

        Ok(GitStatusOverview {
            branch,
            staged,
            unstaged,
            untracked,
        })
    }).await
}

fn git_get_file_head_sync(repo_path: &str, rel_path: &str) -> Result<String, String> {
    let root = Path::new(repo_path);
    if !root.exists() {
        return Err("Path tidak ditemukan".into());
    }
    let norm_path = rel_path.replace('\\', "/");
    let spec = format!("HEAD:{}", norm_path);
    match git_read_blob_checked(root, &spec, MAX_BLOB_VIEW_BYTES) {
        Some((_, _, true)) => Ok(String::new()),
        Some((bytes, _, false)) => Ok(String::from_utf8_lossy(&bytes).to_string()),
        None => Ok(String::new()),
    }
}

#[tauri::command]
async fn git_get_file_head(repo_path: String, rel_path: String) -> Result<String, String> {
    run_blocking(move || git_get_file_head_sync(&repo_path, &rel_path)).await
}

#[tauri::command]
async fn git_get_file_index(repo_path: String, rel_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let norm_path = rel_path.replace('\\', "/");
        let spec = format!(":{}", norm_path);
        match git_read_blob_checked(root, &spec, MAX_BLOB_VIEW_BYTES) {
            Some((_, _, true)) => Ok(String::new()),
            Some((bytes, _, false)) => Ok(String::from_utf8_lossy(&bytes).to_string()),
            None => git_get_file_head_sync(&repo_path, &rel_path),
        }
    }).await
}

#[tauri::command]
async fn git_stage_content(repo_path: String, rel_path: String, content: String) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }

        let norm_path = rel_path.replace('\\', "/");

        // Pertahankan mode file yang sudah ada di index (mis. 100755)
        let mode = {
            let mut ls_cmd = new_git_readonly_cmd(root);
            ls_cmd.args(["ls-files", "-s", "--", &norm_path]);
            match run_cmd_with_timeout(&mut ls_cmd, std::time::Duration::from_secs(10)) {
                Ok(out) if out.status.success() => {
                    let s = String::from_utf8_lossy(&out.stdout);
                    let m = s.split_whitespace().next().unwrap_or("");
                    if matches!(m, "100644" | "100755" | "120000") {
                        m.to_string()
                    } else {
                        "100644".to_string()
                    }
                }
                _ => "100644".to_string(),
            }
        };

        let mut hash_cmd = new_git_cmd(root);
        hash_cmd.args(["hash-object", "-w", "--stdin"]);
        let output = run_cmd_with_timeout_stdin(
            &mut hash_cmd,
            content.as_bytes(),
            std::time::Duration::from_secs(15),
        )
        .map_err(|e| format!("Gagal menjalankan git hash-object: {}", e))?;

        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }

        let blob_sha = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if blob_sha.is_empty() {
            return Err("Blob SHA kosong dari git hash-object".into());
        }

        let mut update_cmd = new_git_cmd(root);
        update_cmd
            .args(["update-index", "--add", "--cacheinfo"])
            .arg(format!("{},{},{}", mode, blob_sha, norm_path));

        let update_out = run_cmd_with_timeout(&mut update_cmd, std::time::Duration::from_secs(15))
            .map_err(|e| format!("Git update-index error: {}", e))?;

        if !update_out.status.success() {
            return Err(String::from_utf8_lossy(&update_out.stderr).to_string());
        }

        Ok(())
    }).await
}

#[tauri::command]
async fn git_stage(repo_path: String, rel_path: String) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.arg("add").arg("--").arg(&rel_path);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_unstage(repo_path: String, rel_path: String) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.args(["restore", "--staged", "--"]).arg(&rel_path);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let mut reset_cmd = new_git_cmd(root);
            reset_cmd.args(["reset", "HEAD", "--"]).arg(&rel_path);
            let reset_out = run_cmd_with_timeout(&mut reset_cmd, std::time::Duration::from_secs(30))?;
            if !reset_out.status.success() {
                return Err(String::from_utf8_lossy(&reset_out.stderr).to_string());
            }
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_stage_all(repo_path: String) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.args(["add", "-A"]);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).to_string());
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_stage_many(repo_path: String, rel_paths: Vec<String>) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if rel_paths.is_empty() {
            return Ok(());
        }
        // Gunakan chunk agar tidak melampaui batas panjang command line Windows (~32KB)
        for chunk in rel_paths.chunks(100) {
            let mut cmd = new_git_cmd(root);
            cmd.arg("add").arg("--");
            for p in chunk {
                cmd.arg(p);
            }
            let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
            if !output.status.success() {
                return Err(String::from_utf8_lossy(&output.stderr).to_string());
            }
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_unstage_many(repo_path: String, rel_paths: Vec<String>) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if rel_paths.is_empty() {
            return Ok(());
        }
        for chunk in rel_paths.chunks(100) {
            let mut cmd = new_git_cmd(root);
            cmd.args(["restore", "--staged", "--"]);
            for p in chunk {
                cmd.arg(p);
            }
            let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
            if !output.status.success() {
                let mut reset_cmd = new_git_cmd(root);
                reset_cmd.args(["reset", "HEAD", "--"]);
                for p in chunk {
                    reset_cmd.arg(p);
                }
                let reset_out = run_cmd_with_timeout(&mut reset_cmd, std::time::Duration::from_secs(30))?;
                if !reset_out.status.success() {
                    return Err(String::from_utf8_lossy(&reset_out.stderr).to_string());
                }
            }
        }
        Ok(())
    }).await
}

#[derive(serde::Deserialize)]
struct GitDiscardItem {
    path: String,
    is_untracked: bool,
}

fn discard_untracked_file(root: &Path, rel_path: &str) -> Result<(), String> {
    if Path::new(rel_path)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_)))
    {
        return Err("Path tidak valid".into());
    }
    let target = root.join(rel_path);
    let sym_meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };
    let ft = sym_meta.file_type();
    if meta_is_reparse_point(&sym_meta) {
        let is_dir_link = ft.is_dir() || std::fs::metadata(&target).map(|m| m.is_dir()).unwrap_or(false);
        if cfg!(windows) && is_dir_link {
            std::fs::remove_dir(&target)
                .or_else(|_| std::fs::remove_file(&target))
                .map_err(|e| e.to_string())?;
        } else {
            std::fs::remove_file(&target).map_err(|e| e.to_string())?;
        }
    } else if ft.is_dir() {
        clear_readonly_recursive(&target);
        std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
    } else {
        let mut perms = sym_meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(&target, perms);
        }
        std::fs::remove_file(&target).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn git_discard_many(repo_path: String, items: Vec<GitDiscardItem>) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut tracked: Vec<String> = Vec::new();
        let mut errors: Vec<String> = Vec::new();

        for item in items {
            if item.is_untracked {
                if let Err(e) = discard_untracked_file(root, &item.path) {
                    errors.push(format!("{}: {}", item.path, e));
                }
            } else {
                tracked.push(item.path);
            }
        }

        for chunk in tracked.chunks(100) {
            let mut cmd = new_git_cmd(root);
            cmd.args(["restore", "--"]);
            for p in chunk {
                cmd.arg(p);
            }
            match run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30)) {
                Ok(output) if output.status.success() => {}
                Ok(output) => {
                    let mut co_cmd = new_git_cmd(root);
                    co_cmd.args(["checkout", "HEAD", "--"]);
                    for p in chunk {
                        co_cmd.arg(p);
                    }
                    match run_cmd_with_timeout(&mut co_cmd, std::time::Duration::from_secs(30)) {
                        Ok(co_out) if co_out.status.success() => {}
                        Ok(co_out) => {
                            let err = String::from_utf8_lossy(&co_out.stderr).trim().to_string();
                            errors.push(if err.is_empty() {
                                String::from_utf8_lossy(&output.stderr).trim().to_string()
                            } else {
                                err
                            });
                        }
                        Err(e) => errors.push(e),
                    }
                }
                Err(e) => errors.push(e),
            }
        }

        if !errors.is_empty() {
            return Err(errors.into_iter().take(5).collect::<Vec<_>>().join("\n"));
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_unstage_all(repo_path: String) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.args(["restore", "--staged", "."]);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let mut reset_cmd = new_git_cmd(root);
            reset_cmd.args(["reset", "HEAD"]);
            let reset_out = run_cmd_with_timeout(&mut reset_cmd, std::time::Duration::from_secs(30))?;
            if !reset_out.status.success() {
                let err = String::from_utf8_lossy(&reset_out.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    String::from_utf8_lossy(&output.stderr).trim().to_string()
                } else {
                    err
                });
            }
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_discard(repo_path: String, rel_path: String, is_untracked: bool) -> Result<(), String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if is_untracked {
            // Cegah path traversal keluar dari root repo
            if Path::new(&rel_path)
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::RootDir | std::path::Component::Prefix(_)))
            {
                return Err("Path tidak valid".into());
            }
            let target = root.join(&rel_path);
            let sym_meta = match std::fs::symlink_metadata(&target) {
                Ok(m) => m,
                Err(_) => return Ok(()),
            };
            let ft = sym_meta.file_type();
            if meta_is_reparse_point(&sym_meta) {
                let is_dir_link = ft.is_dir() || std::fs::metadata(&target).map(|m| m.is_dir()).unwrap_or(false);
                if cfg!(windows) && is_dir_link {
                    std::fs::remove_dir(&target)
                        .or_else(|_| std::fs::remove_file(&target))
                        .map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_file(&target).map_err(|e| e.to_string())?;
                }
            } else if ft.is_dir() {
                clear_readonly_recursive(&target);
                std::fs::remove_dir_all(&target).map_err(|e| e.to_string())?;
            } else {
                let mut perms = sym_meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = std::fs::set_permissions(&target, perms);
                }
                std::fs::remove_file(&target).map_err(|e| e.to_string())?;
            }
        } else {
            let mut cmd = new_git_cmd(root);
            cmd.args(["restore", "--"]).arg(&rel_path);
            let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
            if !output.status.success() {
                let mut co_cmd = new_git_cmd(root);
                co_cmd.args(["checkout", "HEAD", "--"]).arg(&rel_path);
                let co_out = run_cmd_with_timeout(&mut co_cmd, std::time::Duration::from_secs(30))?;
                if !co_out.status.success() {
                    let err = String::from_utf8_lossy(&co_out.stderr).trim().to_string();
                    return Err(if err.is_empty() {
                        String::from_utf8_lossy(&output.stderr).trim().to_string()
                    } else {
                        err
                    });
                }
            }
        }
        Ok(())
    }).await
}

#[tauri::command]
async fn git_push(repo_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.arg("push");
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(60))
            .map_err(|e| format!("Push error: {}", e))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_pull(repo_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let mut cmd = new_git_cmd(root);
        cmd.args(["pull", "--no-edit"]);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(60))
            .map_err(|e| format!("Pull error: {}", e))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_get_branches(repo_path: String) -> Result<Vec<String>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let remotes = list_git_remotes(root);
        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["branch", "-a", "--format=%(refname:short)"]);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut unique_branches = Vec::new();
        let mut seen = std::collections::HashSet::new();

        for l in text.lines() {
            let trimmed = l.trim();
            if trimmed.is_empty() || trimmed.ends_with("/HEAD") {
                continue;
            }
            if remotes.iter().any(|r| r == trimmed) || trimmed == "origin" {
                continue;
            }
            let mut clean = trimmed;
            for r in &remotes {
                let prefix = format!("{}/", r);
                if let Some(stripped) = trimmed.strip_prefix(&prefix) {
                    clean = stripped;
                    break;
                }
            }
            if clean == trimmed {
                if let Some(stripped) = trimmed.strip_prefix("origin/") {
                    clean = stripped;
                }
            }
            if !clean.is_empty() && seen.insert(clean.to_string()) {
                unique_branches.push(clean.to_string());
            }
        }
        Ok(unique_branches)
    }).await
}

#[tauri::command]
async fn git_switch_branch(repo_path: String, branch_name: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let validated = validate_git_ref(&branch_name)?;
        let mut clean_name = validated.as_str();
        if clean_name.contains('/') {
            let remotes = list_git_remotes(root);
            for r in &remotes {
                let prefix = format!("{}/", r);
                if let Some(stripped) = clean_name.strip_prefix(&prefix) {
                    clean_name = stripped;
                    break;
                }
            }
            if let Some(stripped) = clean_name.strip_prefix("origin/") {
                clean_name = stripped;
            }
        }
        let mut cmd = new_git_cmd(root);
        cmd.arg("checkout").arg(clean_name);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_create_branch(repo_path: String, branch_name: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let clean_name = validate_git_ref(&branch_name)?;
        let mut cmd = new_git_cmd(root);
        cmd.args(["checkout", "-b"]).arg(&clean_name);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_get_log(repo_path: String, limit: Option<usize>) -> Result<Vec<GitCommitItem>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let max = limit.unwrap_or(15).clamp(1, 500);
        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["-c", "core.quotepath=false", "log"])
            .arg(format!("-n{}", max))
            .arg("--pretty=format:%H%x1f%s%x1f%an%x1f%cr");
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let mut items = Vec::new();
        for line in text.lines() {
            let parts: Vec<&str> = line.splitn(4, '\x1f').collect();
            if parts.len() == 4 {
                let full_hash = parts[0].to_string();
                let short_hash = if full_hash.len() >= 7 { full_hash[..7].to_string() } else { full_hash.clone() };
                items.push(GitCommitItem {
                    hash: full_hash,
                    short_hash,
                    message: parts[1].to_string(),
                    author: parts[2].to_string(),
                    relative_time: parts[3].to_string(),
                });
            }
        }
        Ok(items)
    }).await
}

#[tauri::command]
async fn git_get_graph(repo_path: String, limit: Option<usize>) -> Result<Vec<GitGraphNode>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let max = limit.unwrap_or(100).clamp(1, 1000);
        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["-c", "core.quotepath=false", "log"])
            .arg("--all")
            .arg("--topo-order")
            .arg(format!("-n{}", max))
            .arg("--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%ci%x1f%cr%x1f%s%x1f%D%x1e");

        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(20))?;
        if !output.status.success() {
            return Ok(Vec::new());
        }

        let raw = String::from_utf8_lossy(&output.stdout);
        let mut nodes = Vec::new();

        for record in raw.split('\x1e') {
            let trimmed = record.trim();
            if trimmed.is_empty() {
                continue;
            }
            let fields: Vec<&str> = trimmed.split('\x1f').collect();
            if fields.len() >= 8 {
                let hash = fields[0].trim().to_string();
                if hash.is_empty() {
                    continue;
                }
                let short_hash = if hash.len() >= 7 { hash[..7].to_string() } else { hash.clone() };
                let parents: Vec<String> = fields[1]
                    .split_whitespace()
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .collect();
                let author = fields[2].to_string();
                let author_email = fields[3].to_string();
                let date = fields[4].to_string();
                let relative_time = fields[5].to_string();
                let subject = fields[6].to_string();

                let refs: Vec<String> = if !fields[7].trim().is_empty() {
                    fields[7]
                        .split(',')
                        .map(|r| r.trim().to_string())
                        .filter(|r| !r.is_empty())
                        .collect()
                } else {
                    Vec::new()
                };

                nodes.push(GitGraphNode {
                    hash,
                    short_hash,
                    parents,
                    author,
                    author_email,
                    date,
                    relative_time,
                    subject,
                    body: String::new(),
                    refs,
                });
            }
        }

        Ok(nodes)
    }).await
}

#[tauri::command]
async fn git_get_commit_detail(repo_path: String, commit_hash: String) -> Result<GitCommitDetail, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let valid_hash = validate_git_ref(&commit_hash)?;

        let (info_res, ns_bytes, stat_bytes) = std::thread::scope(|s| {
            let info_h = s.spawn(|| {
                let mut info_cmd = new_git_readonly_cmd(root);
                info_cmd
                    .args(["-c", "core.quotepath=false", "show", "-s"])
                    .arg("--pretty=format:%H%x1f%P%x1f%an%x1f%ae%x1f%ci%x1f%cr%x1f%s%x1f%b%x1f%D")
                    .arg(&valid_hash);
                run_cmd_with_timeout(&mut info_cmd, std::time::Duration::from_secs(15))
            });
            let ns_h = s.spawn(|| {
                let mut ns_cmd = new_git_readonly_cmd(root);
                ns_cmd
                    .args(["-c", "core.quotepath=false", "show", "--name-status", "-M", "-z", "--format=", "--first-parent"])
                    .arg(&valid_hash);
                run_cmd_with_timeout(&mut ns_cmd, std::time::Duration::from_secs(15))
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| o.stdout)
                    .unwrap_or_default()
            });
            let stat_h = s.spawn(|| {
                let mut stat_cmd = new_git_readonly_cmd(root);
                stat_cmd
                    .args(["-c", "core.quotepath=false", "show", "--numstat", "-M", "-z", "--format=", "--first-parent"])
                    .arg(&valid_hash);
                run_cmd_with_timeout(&mut stat_cmd, std::time::Duration::from_secs(15))
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| o.stdout)
                    .unwrap_or_default()
            });
            (
                info_h.join().unwrap_or_else(|_| Err("Thread panic".into())),
                ns_h.join().unwrap_or_default(),
                stat_h.join().unwrap_or_default(),
            )
        });

        let info_output = info_res?;
        if !info_output.status.success() {
            return Err("Gagal membaca detail commit".into());
        }

        let raw_info = String::from_utf8_lossy(&info_output.stdout);
        let fields: Vec<&str> = raw_info.split('\x1f').collect();
        if fields.len() < 9 {
            return Err("Format commit detail tidak sesuai".into());
        }

        let hash = fields[0].trim().to_string();
        let short_hash = if hash.len() >= 7 { hash[..7].to_string() } else { hash.clone() };
        let parents: Vec<String> = fields[1].split_whitespace().map(|s| s.to_string()).collect();
        let author = fields[2].to_string();
        let author_email = fields[3].to_string();
        let date = fields[4].to_string();
        let relative_time = fields[5].to_string();
        let subject = fields[6].to_string();
        let body = fields[7].trim().to_string();
        let refs: Vec<String> = if !fields[8].trim().is_empty() {
            fields[8].split(',').map(|r| r.trim().to_string()).collect()
        } else {
            Vec::new()
        };

        let files = parse_git_diff_files(&ns_bytes, &stat_bytes);

        Ok(GitCommitDetail {
            hash,
            short_hash,
            parents,
            author,
            author_email,
            date,
            relative_time,
            subject,
            body,
            refs,
            files,
        })
    }).await
}

#[tauri::command]
async fn git_checkout_commit(repo_path: String, target: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_target = validate_git_ref(&target)?;
        let mut cmd = new_git_cmd(root);
        cmd.arg("checkout").arg(&valid_target);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_revert_commit(
    repo_path: String,
    commit_hash: String,
    mainline: Option<u32>,
) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_hash = validate_git_ref(&commit_hash)?;
        let mut cmd = new_git_cmd(root);
        cmd.args(["revert", "--no-edit"]);
        if let Some(m) = mainline {
            if m >= 1 {
                cmd.args(["-m", &m.to_string()]);
            }
        }
        cmd.arg(&valid_hash);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_get_commit_file_diff(
    repo_path: String,
    commit_hash: String,
    file_path: String,
    old_path: Option<String>,
) -> Result<GitFileDiffContent, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let valid_hash = validate_git_ref(&commit_hash)?;

        let parent = {
            let mut cmd = new_git_readonly_cmd(root);
            cmd.args(["rev-parse", "--verify", "--quiet"])
                .arg(format!("{}^", valid_hash));
            match run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10)) {
                Ok(out) if out.status.success() => {
                    let hash = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if hash.is_empty() { None } else { Some(hash) }
                }
                _ => None,
            }
        };

        let normalize = |p: &str| p.replace('\\', "/");

        let parent_path = old_path.clone().unwrap_or_else(|| file_path.clone());
        let orig_spec = parent
            .as_ref()
            .map(|rev| format!("{}:{}", rev, normalize(&parent_path)));
        let mod_spec = format!("{}:{}", valid_hash, normalize(&file_path));

        let (orig_res, mod_res) = std::thread::scope(|s| {
            let orig_h = s.spawn(|| {
                orig_spec
                    .as_deref()
                    .and_then(|spec| git_read_blob_checked(root, spec, MAX_DIFF_BYTES))
            });
            let mod_h = s.spawn(|| git_read_blob_checked(root, &mod_spec, MAX_DIFF_BYTES));
            (
                orig_h.join().ok().flatten(),
                mod_h.join().ok().flatten(),
            )
        });

        let orig_binary = orig_res.as_ref().map(|(_, _, b)| *b).unwrap_or(false);
        let mod_binary = mod_res.as_ref().map(|(_, _, b)| *b).unwrap_or(false);

        if orig_binary || mod_binary {
            return Ok(GitFileDiffContent {
                path: file_path,
                old_path,
                original: String::new(),
                modified: String::new(),
                is_binary: true,
                is_truncated: false,
            });
        }

        let (original, original_truncated) = match orig_res {
            Some((bytes, trunc, _)) => (String::from_utf8_lossy(&bytes).to_string(), trunc),
            None => (String::new(), false),
        };
        let (modified, modified_truncated) = match mod_res {
            Some((bytes, trunc, _)) => (String::from_utf8_lossy(&bytes).to_string(), trunc),
            None => (String::new(), false),
        };

        Ok(GitFileDiffContent {
            path: file_path,
            old_path,
            original,
            modified,
            is_binary: false,
            is_truncated: original_truncated || modified_truncated,
        })
    }).await
}

#[tauri::command]
async fn git_reset_to_commit(repo_path: String, commit_hash: String, mode: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_hash = validate_git_ref(&commit_hash)?;
        let mut cmd = new_git_cmd(root);
        let flag = match mode.as_str() {
            "hard" => "--hard",
            "soft" => "--soft",
            _ => "--mixed",
        };
        cmd.arg("reset").arg(flag).arg(&valid_hash);
        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn git_compare_branches(
    repo_path: String,
    base_branch: String,
    compare_branch: String,
) -> Result<GitBranchCompareResult, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let base_valid = validate_git_ref(&base_branch)?;
        let compare_valid = validate_git_ref(&compare_branch)?;

        let parse_commits = |range: String| -> Vec<GitCommitItem> {
            let mut cmd = new_git_readonly_cmd(root);
            cmd.args(["-c", "core.quotepath=false", "log"])
                .arg(format!("-n{}", MAX_COMPARE_COMMITS))
                .arg(&range)
                .arg("--pretty=format:%H%x1f%s%x1f%an%x1f%cr");
            let mut list = Vec::new();
            if let Ok(output) = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15)) {
                if output.status.success() {
                    let text = String::from_utf8_lossy(&output.stdout);
                    for line in text.lines() {
                        let parts: Vec<&str> = line.splitn(4, '\x1f').collect();
                        if parts.len() == 4 {
                            let hash = parts[0].to_string();
                            let short_hash = if hash.len() >= 7 { hash[..7].to_string() } else { hash.clone() };
                            list.push(GitCommitItem {
                                hash,
                                short_hash,
                                message: parts[1].to_string(),
                                author: parts[2].to_string(),
                                relative_time: parts[3].to_string(),
                            });
                        }
                    }
                }
            }
            list
        };

        let triple_dot = format!("{}...{}", base_valid, compare_valid);
        let ahead_range = format!("{}..{}", base_valid, compare_valid);
        let behind_range = format!("{}..{}", compare_valid, base_valid);

        let ((behind_count, ahead_count), ahead_commits, behind_commits, ns_bytes, stat_bytes) =
            std::thread::scope(|s| {
                let count_h = s.spawn(|| {
                    let mut count_cmd = new_git_readonly_cmd(root);
                    count_cmd
                        .args(["rev-list", "--left-right", "--count"])
                        .arg(&triple_dot);
                    match run_cmd_with_timeout(&mut count_cmd, std::time::Duration::from_secs(15)) {
                        Ok(out) if out.status.success() => {
                            let s = String::from_utf8_lossy(&out.stdout);
                            let mut parts = s.split_whitespace();
                            let left = parts.next().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
                            let right = parts.next().and_then(|v| v.parse::<usize>().ok()).unwrap_or(0);
                            (left, right)
                        }
                        _ => (0, 0),
                    }
                });
                let ahead_h = s.spawn(|| parse_commits(ahead_range));
                let behind_h = s.spawn(|| parse_commits(behind_range));
                let ns_h = s.spawn(|| {
                    let mut ns_cmd = new_git_readonly_cmd(root);
                    ns_cmd.args(["-c", "core.quotepath=false", "diff", "--name-status", "-M", "-z", &triple_dot]);
                    run_cmd_with_timeout(&mut ns_cmd, std::time::Duration::from_secs(15))
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| o.stdout)
                        .unwrap_or_default()
                });
                let stat_h = s.spawn(|| {
                    let mut diff_cmd = new_git_readonly_cmd(root);
                    diff_cmd.args(["-c", "core.quotepath=false", "diff", "--numstat", "-M", "-z", &triple_dot]);
                    run_cmd_with_timeout(&mut diff_cmd, std::time::Duration::from_secs(15))
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| o.stdout)
                        .unwrap_or_default()
                });
                (
                    count_h.join().unwrap_or((0, 0)),
                    ahead_h.join().unwrap_or_default(),
                    behind_h.join().unwrap_or_default(),
                    ns_h.join().unwrap_or_default(),
                    stat_h.join().unwrap_or_default(),
                )
            });

        let changed_files = parse_git_diff_files(&ns_bytes, &stat_bytes);

        Ok(GitBranchCompareResult {
            base_branch,
            compare_branch,
            ahead_count,
            behind_count,
            ahead_commits,
            behind_commits,
            changed_files,
        })
    }).await
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitBlobChecked {
    content: String,
    is_binary: bool,
    is_truncated: bool,
}

#[tauri::command]
async fn git_get_file_at_ref_checked(
    repo_path: String,
    git_ref: String,
    rel_path: String,
) -> Result<GitBlobChecked, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_ref = validate_git_ref(&git_ref)?;
        let spec = format!("{}:{}", valid_ref, rel_path.replace('\\', "/"));
        match git_read_blob_checked(root, &spec, MAX_BLOB_VIEW_BYTES) {
            Some((_, _, true)) => Ok(GitBlobChecked {
                content: String::new(),
                is_binary: true,
                is_truncated: false,
            }),
            Some((bytes, trunc, false)) => Ok(GitBlobChecked {
                content: String::from_utf8_lossy(&bytes).to_string(),
                is_binary: false,
                is_truncated: trunc,
            }),
            None => Ok(GitBlobChecked {
                content: String::new(),
                is_binary: false,
                is_truncated: false,
            }),
        }
    }).await
}

#[tauri::command]
async fn git_get_file_at_ref(repo_path: String, git_ref: String, rel_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_ref = validate_git_ref(&git_ref)?;
        let spec = format!("{}:{}", valid_ref, rel_path.replace('\\', "/"));
        match git_read_blob_checked(root, &spec, MAX_BLOB_VIEW_BYTES) {
            Some((_, _, true)) => Ok(String::new()),
            Some((bytes, _, false)) => Ok(String::from_utf8_lossy(&bytes).to_string()),
            None => Ok(String::new()),
        }
    }).await
}

#[tauri::command]
async fn git_merge_branch(repo_path: String, source_branch: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        let valid_branch = validate_git_ref(&source_branch)?;
        let mut cmd = new_git_cmd(root);
        cmd.args(["merge", "--no-edit"]).arg(&valid_branch);

        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(if err.is_empty() { String::from_utf8_lossy(&output.stdout).to_string() } else { err });
        }

        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    }).await
}

#[tauri::command]
async fn get_git_status(repo_path: String) -> Result<HashMap<String, String>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }

        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["-c", "core.quotepath=false", "status", "--porcelain"]);

        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15))
            .map_err(|e| format!("Git error: {}", e))?;
        if !output.status.success() {
            return Ok(HashMap::new());
        }

        let text = String::from_utf8_lossy(&output.stdout);
        let mut status_map = HashMap::new();

        for line in text.lines() {
            let (x, y, file_rel) = match parse_porcelain_entry(line) {
                Some(parsed) => parsed,
                None => continue,
            };
            let status_code = format!("{}{}", x, y).trim().to_string();
            status_map.insert(file_rel, status_code);
        }

        Ok(status_map)
    }).await
}

#[derive(serde::Serialize)]
struct SearchResultItem {
    file_path: String,
    rel_path: String,
    line_number: usize,
    line_content: String,
    col_start: usize,
    col_end: usize,
}

#[tauri::command]
async fn get_git_branch(repo_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }

        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["branch", "--show-current"]);

        let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10))
            .map_err(|e| format!("Git error: {}", e))?;
        if !output.status.success() {
            return Ok("".into());
        }

        let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok(branch)
    }).await
}

#[derive(serde::Serialize)]
struct GitBlameLine {
    commit: String,
    author: String,
    date: String,
    summary: String,
}

#[tauri::command]
async fn git_blame_line(repo_path: String, file_path: String, line: usize) -> Result<Option<GitBlameLine>, String> {
    run_blocking(move || {
        let repo = Path::new(&repo_path);
        if !repo.exists() || line == 0 {
            return Ok(None);
        }
        let mut cmd = new_git_readonly_cmd(repo);
        let line_arg = format!("{},{}", line, line);
        cmd.arg("blame")
            .arg("-L")
            .arg(&line_arg)
            .arg("--porcelain")
            .arg("--")
            .arg(&file_path);

        let output = match run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15)) {
            Ok(o) => o,
            Err(_) => return Ok(None),
        };

        if !output.status.success() {
            return Ok(None);
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut commit = String::new();
        let mut author = String::new();
        let mut summary = String::new();
        let mut author_time: i64 = 0;

        for (idx, line_str) in stdout.lines().enumerate() {
            if idx == 0 {
                commit = line_str.split_whitespace().next().unwrap_or("").chars().take(8).collect();
            } else if line_str.starts_with("author ") {
                author = line_str.trim_start_matches("author ").to_string();
            } else if line_str.starts_with("author-time ") {
                author_time = line_str.trim_start_matches("author-time ").parse().unwrap_or(0);
            } else if line_str.starts_with("summary ") {
                summary = line_str.trim_start_matches("summary ").to_string();
            }
        }

        let date = if author_time > 0 {
            use std::time::{SystemTime, UNIX_EPOCH};
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);
            let diff = now.saturating_sub(author_time);
            if diff < 60 {
                "baru saja".into()
            } else if diff < 3600 {
                format!("{}m lalu", diff / 60)
            } else if diff < 86400 {
                format!("{}j lalu", diff / 3600)
            } else if diff < 86400 * 30 {
                format!("{}h lalu", diff / 86400)
            } else if diff < 86400 * 365 {
                format!("{}bln lalu", diff / (86400 * 30))
            } else {
                format!("{}th lalu", diff / (86400 * 365))
            }
        } else {
            String::new()
        };

        if commit.is_empty() || commit.starts_with("0000000") {
            return Ok(Some(GitBlameLine {
                commit: "uncommitted".into(),
                author: "You".into(),
                date: "now".into(),
                summary: "Perubahan belum di-commit".into(),
            }));
        }

        Ok(Some(GitBlameLine {
            commit,
            author,
            date,
            summary,
        }))
    }).await
}

#[tauri::command]
async fn git_commit(repo_path: String, message: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        if message.trim().is_empty() {
            return Err("Pesan commit tidak boleh kosong".into());
        }

        let mut check_staged = new_git_cmd(root);
        check_staged.args(["diff", "--staged", "--quiet"]);
        let has_staged = match run_cmd_with_timeout(&mut check_staged, std::time::Duration::from_secs(15)) {
            Ok(out) => out.status.code() == Some(1),
            Err(_) => false,
        };

        if !has_staged {
            let mut add_cmd = new_git_cmd(root);
            add_cmd.args(["add", "-A"]);
            let add_out = run_cmd_with_timeout(&mut add_cmd, std::time::Duration::from_secs(30))
                .map_err(|e| format!("Git add error: {}", e))?;
            if !add_out.status.success() {
                return Err(String::from_utf8_lossy(&add_out.stderr).to_string());
            }
        }

        let mut commit_cmd = new_git_cmd(root);
        commit_cmd.args(["commit", "-m"]).arg(&message);
        let commit_out = run_cmd_with_timeout(&mut commit_cmd, std::time::Duration::from_secs(60))
            .map_err(|e| format!("Git commit error: {}", e))?;
        if !commit_out.status.success() {
            let err_str = String::from_utf8_lossy(&commit_out.stderr).to_string();
            return if err_str.is_empty() {
                Err(String::from_utf8_lossy(&commit_out.stdout).to_string())
            } else {
                Err(err_str)
            };
        }

        Ok(String::from_utf8_lossy(&commit_out.stdout).to_string())
    }).await
}

fn replace_case_insensitive_safe(content: &str, query: &str, replacement: &str) -> (String, usize) {
    if query.is_empty() {
        return (content.to_string(), 0);
    }
    // Fast path ASCII: byte index 1-to-1 identik
    if content.is_ascii() && query.is_ascii() {
        let lower_content = content.to_ascii_lowercase();
        let lower_query = query.to_ascii_lowercase();
        let mut result = String::with_capacity(content.len());
        let mut last_idx = 0;
        let mut count = 0;
        while let Some(pos) = lower_content[last_idx..].find(&lower_query) {
            let actual_idx = last_idx + pos;
            result.push_str(&content[last_idx..actual_idx]);
            result.push_str(replacement);
            last_idx = actual_idx + lower_query.len();
            count += 1;
        }
        if count == 0 {
            return (content.to_string(), 0);
        }
        result.push_str(&content[last_idx..]);
        return (result, count);
    }

    // Unicode-safe fallback via regex (linear-time, UTF-8 safe, tanpa alokasi vec per-char sebesar file)
    let re = match regex::RegexBuilder::new(&regex::escape(query))
        .case_insensitive(true)
        .build()
    {
        Ok(r) => r,
        Err(_) => return (content.to_string(), 0),
    };
    let mut count = 0usize;
    let replaced = re.replace_all(content, |_: &regex::Captures| {
        count += 1;
        replacement
    });
    if count == 0 {
        return (content.to_string(), 0);
    }
    (replaced.into_owned(), count)
}

fn find_ascii_case_insensitive(haystack: &[u8], needle_lower: &[u8]) -> Option<usize> {
    if needle_lower.is_empty() {
        return Some(0);
    }
    if needle_lower.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle_lower.len())
        .position(|w| w.eq_ignore_ascii_case(needle_lower))
}

fn find_case_insensitive_char_range_with_buf(
    line: &str,
    lower_query: &[char],
    mapped: &mut Vec<(usize, char)>,
) -> Option<(usize, usize)> {
    if lower_query.is_empty() {
        return Some((0, 0));
    }
    // Pemetaan (char_idx_asli, char_lowercase) dengan buffer scratch agar tidak alokasi ulang tiap baris
    mapped.clear();
    for (c_idx, ch) in line.chars().enumerate() {
        for lc in ch.to_lowercase() {
            mapped.push((c_idx, lc));
        }
    }
    let q_len = lower_query.len();
    if mapped.len() < q_len {
        return None;
    }
    for i in 0..=mapped.len() - q_len {
        let at_char_start = i == 0 || mapped[i].0 != mapped[i - 1].0;
        if at_char_start
            && mapped[i..i + q_len]
                .iter()
                .zip(lower_query.iter())
                .all(|(m, q)| m.1 == *q)
        {
            let start_char = mapped[i].0;
            let end_char = mapped[i + q_len - 1].0 + 1;
            return Some((start_char, end_char));
        }
    }
    None
}

fn find_case_insensitive_char_range(line: &str, query: &str, match_case: bool) -> Option<(usize, usize)> {
    if query.is_empty() {
        return Some((0, 0));
    }
    if match_case {
        let byte_idx = line.find(query)?;
        let char_start = line[..byte_idx].chars().count();
        let char_len = query.chars().count();
        return Some((char_start, char_start + char_len));
    }
    if line.is_ascii() && query.is_ascii() {
        let q_lower = query.to_ascii_lowercase();
        let byte_idx = find_ascii_case_insensitive(line.as_bytes(), q_lower.as_bytes())?;
        return Some((byte_idx, byte_idx + query.len()));
    }
    let lower_query: Vec<char> = query.to_lowercase().chars().collect();
    let mut mapped = Vec::new();
    find_case_insensitive_char_range_with_buf(line, &lower_query, &mut mapped)
}

fn truncate_line_centered(line: &str, match_char_start: usize, match_char_end: usize, max_chars: usize) -> String {
    let trimmed_start_chars = line.len() - line.trim_start().len();
    let lead_chars = line[..trimmed_start_chars].chars().count();
    let trimmed = line.trim();
    let total_chars = trimmed.chars().count();
    if total_chars <= max_chars {
        return trimmed.to_string();
    }

    let rel_start = match_char_start.saturating_sub(lead_chars).min(total_chars);
    let rel_end = match_char_end.saturating_sub(lead_chars).min(total_chars);
    let match_len = rel_end.saturating_sub(rel_start);

    let (win_start, win_end) = if rel_end <= max_chars {
        (0, max_chars)
    } else {
        let context = max_chars.saturating_sub(match_len) / 2;
        let s = rel_start.saturating_sub(context);
        let e = (s + max_chars).min(total_chars);
        let s = e.saturating_sub(max_chars);
        (s, e)
    };

    let mut out = String::with_capacity(max_chars + 16);
    if win_start > 0 {
        out.push('…');
    }
    for ch in trimmed.chars().skip(win_start).take(win_end - win_start) {
        out.push(ch);
    }
    if win_end < total_chars {
        out.push('…');
    }
    out
}

static LATEST_SEARCH_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

#[tauri::command]
fn cancel_search() {
    LATEST_SEARCH_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

fn compile_glob_regex(pattern: &str) -> Option<regex::Regex> {
    let mut clean = pattern.trim().replace('\\', "/");
    if clean.is_empty() {
        return None;
    }
    if let Some(stripped) = clean.strip_prefix("./") {
        clean = stripped.to_string();
    }
    let has_wild = clean.contains('*') || clean.contains('?');
    let mut reg_str = String::with_capacity(clean.len() * 2 + 16);
    if !has_wild {
        let trimmed = clean.trim_matches('/');
        let esc = regex::escape(trimmed);
        // Cocokkan segmen folder atau nama file persis (tanpa false-positive substring seperti app -> wrapper)
        reg_str.push_str(&format!(r"(?i)(?:^|/){}(?:/|$)", esc));
    } else {
        // Pola wildcard tanpa slash (mis. "*.ts") cocok di root maupun subfolder seperti VS Code
        if !clean.contains('/') {
            reg_str.push_str("(?i)^(?:.*/)?");
        } else {
            reg_str.push_str("(?i)^");
        }
        let bytes = clean.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'*' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    if i + 2 < bytes.len() && bytes[i + 2] == b'/' {
                        reg_str.push_str("(?:.*/)?");
                        i += 3;
                    } else {
                        reg_str.push_str(".*");
                        i += 2;
                    }
                } else {
                    reg_str.push_str("[^/]*");
                    i += 1;
                }
            } else if bytes[i] == b'?' {
                reg_str.push_str("[^/]");
                i += 1;
            } else {
                let ch = clean[i..].chars().next().unwrap();
                let mut buf = [0u8; 4];
                reg_str.push_str(&regex::escape(ch.encode_utf8(&mut buf)));
                i += ch.len_utf8();
            }
        }
        reg_str.push('$');
    }
    regex::RegexBuilder::new(&reg_str)
        .size_limit(512 * 1024)
        .build()
        .ok()
}

fn compile_search_regex(
    query: &str,
    match_case: bool,
    use_regex: bool,
    whole_word: bool,
) -> Result<regex::Regex, String> {
    let core = if use_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let pattern = if whole_word {
        format!(r"\b(?:{})\b", core)
    } else {
        core
    };
    regex::RegexBuilder::new(&pattern)
        .case_insensitive(!match_case)
        .size_limit(2 * 1024 * 1024)
        .build()
        .map_err(|e| format!("Regex tidak valid: {}", e))
}

fn apply_preserve_case_rust(matched: &str, replacement: &str) -> String {
    if matched.is_empty() || replacement.is_empty() {
        return replacement.to_string();
    }
    let has_alpha = matched.chars().any(|c| c.is_alphabetic());
    if !has_alpha {
        return replacement.to_string();
    }
    if matched.chars().all(|c| !c.is_alphabetic() || c.is_uppercase()) && matched.len() > 1 {
        return replacement.to_uppercase();
    }
    if matched.chars().all(|c| !c.is_alphabetic() || c.is_lowercase()) {
        return replacement.to_lowercase();
    }
    let mut m_chars = matched.chars();
    let first_upper = m_chars.next().map(|c| c.is_uppercase()).unwrap_or(false);
    if first_upper && m_chars.all(|c| !c.is_alphabetic() || c.is_lowercase()) {
        let mut r_chars = replacement.chars();
        if let Some(first) = r_chars.next() {
            let mut out = first.to_uppercase().to_string();
            out.push_str(&r_chars.as_str().to_lowercase());
            return out;
        }
    }
    replacement.to_string()
}

fn path_matches_patterns(rel_path: &str, includes: &[regex::Regex], excludes: &[regex::Regex]) -> bool {
    if !includes.is_empty() && !includes.iter().any(|r| r.is_match(rel_path)) {
        return false;
    }
    if excludes.iter().any(|r| r.is_match(rel_path)) {
        return false;
    }
    true
}

#[tauri::command]
async fn search_in_files(
    root_path: String,
    query: String,
    match_case: bool,
    max_results: Option<usize>,
    use_regex: Option<bool>,
    whole_word: Option<bool>,
    include_patterns: Option<Vec<String>>,
    exclude_patterns: Option<Vec<String>>,
    search_id: Option<u64>,
) -> Result<Vec<SearchResultItem>, String> {
    let my_id = LATEST_SEARCH_ID.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let _ = search_id;
    run_blocking(move || {
        use std::sync::atomic::Ordering;
        let root = Path::new(&root_path);
        if !root.exists() || !root.is_dir() {
            return Err("Folder root tidak valid".into());
        }

        let is_regex_mode = use_regex.unwrap_or(false);
        let is_whole_word = whole_word.unwrap_or(false);
        if query.is_empty() || (!is_regex_mode && query.trim().is_empty()) {
            return Ok(Vec::new());
        }

        let compiled_re = if is_regex_mode || is_whole_word {
            Some(compile_search_regex(&query, match_case, is_regex_mode, is_whole_word)?)
        } else {
            None
        };

        let includes: Vec<regex::Regex> = include_patterns
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| compile_glob_regex(&p))
            .collect();
        let excludes: Vec<regex::Regex> = exclude_patterns
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| compile_glob_regex(&p))
            .collect();

        let limit = max_results.unwrap_or(200).clamp(1, 2000);
        let mut results = Vec::new();
        let mut stack = vec![root.to_path_buf()];

        let query_ascii = query.is_ascii();
        let query_lower_ascii = if !match_case && query_ascii && compiled_re.is_none() {
            query.to_ascii_lowercase()
        } else {
            String::new()
        };
        let lower_query_unicode: Vec<char> = if !match_case && !query_ascii && compiled_re.is_none() {
            query.to_lowercase().chars().collect()
        } else {
            Vec::new()
        };
        let mut unicode_mapped_buf: Vec<(usize, char)> = Vec::new();
        let has_patterns = !includes.is_empty() || !excludes.is_empty();
        let mut scanned_files = 0usize;
        const MAX_SCANNED_FILES: usize = 25_000;
        const MAX_LINE_CHARS: usize = 400;

        while let Some(dir) = stack.pop() {
            if results.len() >= limit
                || scanned_files >= MAX_SCANNED_FILES
                || LATEST_SEARCH_ID.load(Ordering::Relaxed) != my_id
            {
                break;
            }

            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    if results.len() >= limit
                        || scanned_files >= MAX_SCANNED_FILES
                        || LATEST_SEARCH_ID.load(Ordering::Relaxed) != my_id
                    {
                        break;
                    }

                    let file_name = entry.file_name();
                    let name_str = file_name.to_string_lossy();
                    if is_ignored_name(name_str.as_ref()) {
                        continue;
                    }

                    let ft = match entry.file_type() {
                        Ok(ft) => ft,
                        Err(_) => continue,
                    };
                    let path = entry.path();
                    if ft.is_dir() {
                        if is_symlink_or_junction(&ft, &path) {
                            continue;
                        }
                        stack.push(path);
                    } else if ft.is_file() {
                        if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                            if is_ignored_ext(ext) {
                                continue;
                            }
                        }

                        let mut cached_rel: Option<String> = None;
                        if has_patterns {
                            let rel_str = path
                                .strip_prefix(root)
                                .map(|p| p.to_string_lossy().replace('\\', "/"))
                                .unwrap_or_else(|_| name_str.to_string());
                            if !path_matches_patterns(&rel_str, &includes, &excludes) {
                                continue;
                            }
                            cached_rel = Some(rel_str);
                        }

                        if is_symlink_or_junction(&ft, &path) {
                            continue;
                        }

                        if let Ok(metadata) = entry.metadata() {
                            if metadata.len() > 1024 * 1024 {
                                continue;
                            }
                        }

                        scanned_files += 1;

                        let bytes = match std::fs::read(&path) {
                            Ok(b) => b,
                            Err(_) => continue,
                        };
                        if is_binary_bytes(&bytes) {
                            continue;
                        }
                        let content = match String::from_utf8(bytes) {
                            Ok(s) => s,
                            Err(_) => continue,
                        };

                        let mut cached_file_path: Option<String> = None;

                        for (line_idx, line) in content.lines().enumerate() {
                            if line.len() > 10_000 {
                                // Hindari stall pada file minified satu baris raksasa
                                continue;
                            }
                            let matched = if let Some(ref re) = compiled_re {
                                re.find(line).and_then(|m| {
                                    if m.start() == m.end() {
                                        return None;
                                    }
                                    let cs = line[..m.start()].chars().count();
                                    let cl = m.as_str().chars().count();
                                    Some((cs, cs + cl))
                                })
                            } else if match_case {
                                find_case_insensitive_char_range(line, &query, true)
                            } else if query_ascii && line.is_ascii() {
                                find_ascii_case_insensitive(line.as_bytes(), query_lower_ascii.as_bytes())
                                    .map(|pos| (pos, pos + query.len()))
                            } else if !query_ascii {
                                find_case_insensitive_char_range_with_buf(
                                    line,
                                    &lower_query_unicode,
                                    &mut unicode_mapped_buf,
                                )
                            } else {
                                find_case_insensitive_char_range(line, &query, false)
                            };

                            if let Some((col_start, col_end)) = matched {
                                let fp = cached_file_path
                                    .get_or_insert_with(|| path.to_string_lossy().to_string());
                                let rp = cached_rel.get_or_insert_with(|| {
                                    path.strip_prefix(root)
                                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                                        .unwrap_or_else(|_| name_str.to_string())
                                });
                                results.push(SearchResultItem {
                                    file_path: fp.clone(),
                                    rel_path: rp.clone(),
                                    line_number: line_idx + 1,
                                    line_content: truncate_line_centered(line, col_start, col_end, MAX_LINE_CHARS),
                                    col_start,
                                    col_end,
                                });

                                if results.len() >= limit {
                                    break;
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(results)
    }).await
}

#[tauri::command]
async fn replace_in_files(
    root_path: String,
    query: String,
    replacement: String,
    match_case: bool,
    target_files: Option<Vec<String>>,
    use_regex: Option<bool>,
    whole_word: Option<bool>,
    preserve_case: Option<bool>,
) -> Result<usize, String> {
    run_blocking(move || {
        let root = Path::new(&root_path);
        if !root.exists() || !root.is_dir() {
            return Err("Folder root tidak valid".into());
        }

        if query.is_empty() {
            return Ok(0);
        }

        let is_regex_mode = use_regex.unwrap_or(false);
        let is_whole_word = whole_word.unwrap_or(false);
        let keep_case = preserve_case.unwrap_or(false);

        let compiled_re = if is_regex_mode || is_whole_word || keep_case {
            let re = compile_search_regex(&query, match_case, is_regex_mode, is_whole_word)?;
            // Tolak empty match sekali sebelum iterasi file agar regex seperti `a*` / `^` / `$` tidak merusak file
            if re.find("").is_some() {
                return Err("Pola regex tidak boleh cocok dengan string kosong saat Replace".into());
            }
            Some(re)
        } else {
            None
        };

        let canon_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());

        let files_to_process: Vec<std::path::PathBuf> = if let Some(files) = target_files {
            let mut validated = Vec::new();
            for raw in files {
                let p = std::path::PathBuf::from(&raw);
                // Tolak traversal ".."
                if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
                    continue;
                }
                let sym_meta = match std::fs::symlink_metadata(&p) {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                if meta_is_reparse_point(&sym_meta) {
                    continue;
                }
                if !sym_meta.is_file() || sym_meta.len() > 2 * 1024 * 1024 {
                    continue;
                }
                let canon_target = match std::fs::canonicalize(&p) {
                    Ok(c) => c,
                    Err(_) => continue,
                };
                if !is_same_or_subpath(&canon_root, &canon_target) {
                    continue;
                }
                validated.push(canon_target);
            }
            validated
        } else {
            let mut list = Vec::new();
            let mut stack = vec![root.to_path_buf()];

            while let Some(dir) = stack.pop() {
                if list.len() >= 5000 {
                    break;
                }
                if let Ok(entries) = std::fs::read_dir(&dir) {
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        let name_str = name.to_string_lossy();
                        if is_ignored_name(name_str.as_ref()) {
                            continue;
                        }
                        let ft = match entry.file_type() {
                            Ok(ft) => ft,
                            Err(_) => continue,
                        };
                        let path = entry.path();
                        if ft.is_dir() {
                            if is_symlink_or_junction(&ft, &path) {
                                continue;
                            }
                            stack.push(path);
                        } else if ft.is_file() {
                            if let Some(ext) = path.extension().and_then(|s| s.to_str()) {
                                if is_ignored_ext(ext) {
                                    continue;
                                }
                            }
                            if is_symlink_or_junction(&ft, &path) {
                                continue;
                            }
                            if let Ok(meta) = entry.metadata() {
                                if meta.len() <= 2 * 1024 * 1024 {
                                    list.push(path);
                                }
                            }
                        }
                    }
                }
            }
            list
        };

        let mut total_replacements = 0usize;
        let mut errors: Vec<String> = Vec::new();

        for path in files_to_process {
            let content = match std::fs::read_to_string(&path) {
                Ok(c) => c,
                Err(_) => continue,
            };
            let (new_content, count) = if let Some(ref re) = compiled_re {
                let mut file_count = 0usize;
                let replaced = re.replace_all(&content, |caps: &regex::Captures| {
                    file_count += 1;
                    let matched = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                    if keep_case {
                        apply_preserve_case_rust(matched, &replacement)
                    } else if is_regex_mode {
                        let mut expanded = String::new();
                        caps.expand(&replacement, &mut expanded);
                        expanded
                    } else {
                        replacement.clone()
                    }
                });
                if file_count > 0 {
                    (replaced.into_owned(), file_count)
                } else {
                    (content, 0)
                }
            } else if match_case {
                let count = content.matches(&query).count();
                if count > 0 {
                    (content.replace(&query, &replacement), count)
                } else {
                    (content, 0)
                }
            } else {
                replace_case_insensitive_safe(&content, &query, &replacement)
            };

            if count > 0 {
                // Bulk replace memakai sync_file=false agar ratusan file cepat di NTFS/Defender
                match write_file_atomic_opt(&path, new_content.as_bytes(), false) {
                    Ok(()) => total_replacements += count,
                    Err(e) => errors.push(format!("{}: {}", path.to_string_lossy(), e)),
                }
            }
        }

        if !errors.is_empty() {
            let sample = errors.iter().take(3).cloned().collect::<Vec<_>>().join("; ");
            return Err(format!(
                "Berhasil mengganti {} kemunculan, namun gagal menulis {} file: {}",
                total_replacements,
                errors.len(),
                sample
            ));
        }

        Ok(total_replacements)
    }).await
}

#[cfg(windows)]
fn shell_execute_open(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let op: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let target_w: Vec<u16> = OsStr::new(target)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let res = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(target_w.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (res.0 as isize) <= 32 {
        return Err(format!("ShellExecuteW gagal (kode {})", res.0 as isize));
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_explorer(path: String) -> Result<(), String> {
    run_blocking(move || {
        let p = Path::new(&path);
        if !p.exists() {
            return Err("Path tidak ditemukan".into());
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let win_path = path.replace('/', "\\");
            let mut cmd = std::process::Command::new("explorer");
            cmd.creation_flags(0x08000000);
            if p.is_file() {
                cmd.raw_arg(format!("/select,\"{}\"", win_path.replace('"', "")));
            } else {
                cmd.arg(win_path);
            }
            cmd.spawn().map_err(|e| format!("Gagal membuka explorer: {}", e))?;
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg("-R")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Gagal membuka finder: {}", e))?;
        }

        #[cfg(target_os = "linux")]
        {
            let target = if p.is_file() {
                p.parent().unwrap_or(p).to_string_lossy().to_string()
            } else {
                path
            };
            std::process::Command::new("xdg-open")
                .arg(target)
                .spawn()
                .map_err(|e| format!("Gagal membuka file manager: {}", e))?;
        }

        Ok(())
    }).await
}

#[tauri::command]
async fn open_path_default(path: String) -> Result<(), String> {
    run_blocking(move || {
        if path.contains('\0') {
            return Err("Path tidak valid".into());
        }
        let p = Path::new(&path);
        if !p.exists() {
            return Err("Path tidak ditemukan".into());
        }

        #[cfg(windows)]
        {
            let win_path = path.replace('/', "\\");
            shell_execute_open(&win_path).map_err(|e| format!("Gagal membuka file: {}", e))?;
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Gagal membuka file: {}", e))?;
        }

        #[cfg(target_os = "linux")]
        {
            std::process::Command::new("xdg-open")
                .arg(&path)
                .spawn()
                .map_err(|e| format!("Gagal membuka file: {}", e))?;
        }

        Ok(())
    }).await
}

#[cfg(windows)]
fn collect_listening_tcp_rows() -> Vec<(u16, u32, String)> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6TABLE_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    let mut raw_items: Vec<(u16, u32, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    // IPv4 listeners (retry saat buffer tidak cukup karena tabel port berubah)
    let mut size: u32 = 0;
    unsafe {
        let _ = GetExtendedTcpTable(None, &mut size, false, AF_INET.0 as u32, TCP_TABLE_OWNER_PID_LISTENER, 0);
        for _ in 0..3 {
            if size == 0 {
                break;
            }
            let mut buf = vec![0u8; size as usize];
            let ret = GetExtendedTcpTable(
                Some(buf.as_mut_ptr() as *mut _),
                &mut size,
                false,
                AF_INET.0 as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            );
            if ret == 0 {
                let table = &*(buf.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
                let rows = std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize);
                for row in rows {
                    let port = u16::from_be(row.dwLocalPort as u16);
                    let pid = row.dwOwningPid;
                    let ip = std::net::Ipv4Addr::from(row.dwLocalAddr.to_ne_bytes());
                    if seen.insert((port, pid)) {
                        raw_items.push((port, pid, format!("{}:{}", ip, port)));
                    }
                }
                break;
            } else if ret != 122 {
                break;
            }
        }
    }

    // IPv6 listeners
    let mut size6: u32 = 0;
    unsafe {
        let _ = GetExtendedTcpTable(None, &mut size6, false, AF_INET6.0 as u32, TCP_TABLE_OWNER_PID_LISTENER, 0);
        for _ in 0..3 {
            if size6 == 0 {
                break;
            }
            let mut buf6 = vec![0u8; size6 as usize];
            let ret = GetExtendedTcpTable(
                Some(buf6.as_mut_ptr() as *mut _),
                &mut size6,
                false,
                AF_INET6.0 as u32,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            );
            if ret == 0 {
                let table6 = &*(buf6.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID);
                let rows6 = std::slice::from_raw_parts(table6.table.as_ptr(), table6.dwNumEntries as usize);
                for row in rows6 {
                    let port = u16::from_be(row.dwLocalPort as u16);
                    let pid = row.dwOwningPid;
                    let ip = std::net::Ipv6Addr::from(row.ucLocalAddr);
                    if seen.insert((port, pid)) {
                        raw_items.push((port, pid, format!("[{}]:{}", ip, port)));
                    }
                }
                break;
            } else if ret != 122 {
                break;
            }
        }
    }

    raw_items
}

#[tauri::command]
async fn get_listening_ports() -> Result<Vec<ListeningPortInfo>, String> {
    run_blocking(|| {
        let mut ports = Vec::new();

        #[cfg(windows)]
        {
            let raw_items = collect_listening_tcp_rows();
            let mut pids: Vec<sysinfo::Pid> = raw_items
                .iter()
                .map(|(_, pid, _)| sysinfo::Pid::from_u32(*pid))
                .collect();
            pids.sort_unstable();
            pids.dedup();

            let mut sys = sysinfo::System::new();
            if !pids.is_empty() {
                sys.refresh_processes_specifics(
                    sysinfo::ProcessesToUpdate::Some(&pids),
                    true,
                    sysinfo::ProcessRefreshKind::nothing(),
                );
            }

            for (port, pid, local_addr) in raw_items {
                let proc_pid = sysinfo::Pid::from_u32(pid);
                let process_name = sys.process(proc_pid)
                    .map(|p| p.name().to_string_lossy().to_string())
                    .unwrap_or_else(|| "Unknown".to_string());

                ports.push(ListeningPortInfo {
                    protocol: "TCP".to_string(),
                    local_address: local_addr,
                    port,
                    pid,
                    process_name,
                });
            }
        }

        #[cfg(not(windows))]
        {
            let mut cmd = std::process::Command::new("lsof");
            cmd.arg("-iTCP").arg("-sTCP:LISTEN").arg("-n").arg("-P");
            if let Ok(output) = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10)) {
                if output.status.success() {
                    let text = String::from_utf8_lossy(&output.stdout);
                    for line in text.lines().skip(1) {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        if parts.len() >= 9 {
                            let proc_name = parts[0].to_string();
                            let pid = parts[1].parse::<u32>().unwrap_or(0);
                            let name_col = parts[8];
                            if let Some(port_str) = name_col.split(':').last() {
                                if let Ok(port) = port_str.parse::<u16>() {
                                    ports.push(ListeningPortInfo {
                                        protocol: "TCP".to_string(),
                                        local_address: name_col.to_string(),
                                        port,
                                        pid,
                                        process_name: proc_name,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        ports.sort_by_key(|p| p.port);
        Ok(ports)
    }).await
}

#[tauri::command]
async fn kill_process_by_pid(pid: u32, tree: Option<bool>) -> Result<(), String> {
    run_blocking(move || {
        let kill_tree = tree.unwrap_or(true);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new("taskkill");
            cmd.arg("/F");
            if kill_tree {
                cmd.arg("/T");
            }
            cmd.arg("/PID").arg(pid.to_string());
            cmd.creation_flags(0x08000000);
            let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(15))?;
            if !output.status.success() {
                let err = String::from_utf8_lossy(&output.stderr).to_string();
                return Err(if err.trim().is_empty() { "Gagal mematikan proses".to_string() } else { err });
            }
            Ok(())
        }

        #[cfg(not(windows))]
        {
            let mut cmd = std::process::Command::new("kill");
            cmd.arg("-9").arg(pid.to_string());
            let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10))?;
            if !output.status.success() {
                return Err("Gagal mematikan proses".to_string());
            }
            Ok(())
        }
    }).await
}

// ===== WSL =====
static WSL_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<(std::time::Instant, Vec<String>)>>> =
    std::sync::OnceLock::new();
#[cfg(target_os = "windows")]
static WSL_FETCH_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();

fn list_wsl_distros() -> Vec<String> {
    #[cfg(target_os = "windows")]
    {
        let cache_mutex = WSL_CACHE.get_or_init(|| std::sync::Mutex::new(None));
        if let Ok(cache) = cache_mutex.lock() {
            if let Some((at, ref list)) = *cache {
                if at.elapsed() < std::time::Duration::from_secs(60) {
                    return list.clone();
                }
            }
        }

        // Serialisasi cold-cache fetch agar panggilan konkuren tidak spawn wsl.exe ganda
        let fetch_mutex = WSL_FETCH_LOCK.get_or_init(|| std::sync::Mutex::new(()));
        let _fetch_guard = fetch_mutex.lock().ok();
        if let Ok(cache) = cache_mutex.lock() {
            if let Some((at, ref list)) = *cache {
                if at.elapsed() < std::time::Duration::from_secs(60) {
                    return list.clone();
                }
            }
        }

        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("wsl.exe");
        cmd.args(["-l", "-q"]);
        cmd.creation_flags(0x08000000);

        let result = if let Ok(output) = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(10)) {
            let bytes = output.stdout;
            // wsl.exe menulis UTF-16LE ke pipe; fallback ke UTF-8 bila tidak ada byte null.
            let text = if bytes.contains(&0) {
                let utf16: Vec<u16> = bytes
                    .chunks_exact(2)
                    .map(|c| u16::from_le_bytes([c[0], c[1]]))
                    .collect();
                String::from_utf16_lossy(&utf16)
            } else {
                String::from_utf8_lossy(&bytes).to_string()
            };

            text
                .lines()
                .map(|l| l.trim().trim_start_matches('\u{feff}').trim())
                .filter(|l| !l.is_empty() && *l != "Windows Subsystem for Linux")
                .map(|l| l.to_string())
                .collect()
        } else {
            Vec::new()
        };

        if let Ok(mut cache) = cache_mutex.lock() {
            *cache = Some((std::time::Instant::now(), result.clone()));
        }
        result
    }

    #[cfg(not(target_os = "windows"))]
    {
        Vec::new()
    }
}

#[tauri::command]
async fn get_wsl_distros() -> Result<Vec<ShellInfo>, String> {
    run_blocking(|| {
        Ok(list_wsl_distros()
            .into_iter()
            .map(|d| ShellInfo {
                name: format!("WSL: {}", d),
                path: format!("wsl.exe -d {}", d),
                icon: "linux".into(),
            })
            .collect())
    }).await
}

// ===== Task Runner =====
#[derive(serde::Serialize, Clone, Debug)]
struct TaskDefinition {
    label: String,
    command: String,
    source: String,
    is_watch: bool,
}

fn task_is_watch(label: &str) -> bool {
    let lower = label.to_lowercase();
    ["watch", "dev", "serve", "start", "tauri", "nodemon"].iter().any(|k| lower.contains(k))
}

#[tauri::command]
async fn discover_tasks(root_path: String) -> Result<Vec<TaskDefinition>, String> {
    run_blocking(move || {
        let root = Path::new(&root_path);
        if !root.exists() || !root.is_dir() {
            return Ok(Vec::new());
        }

        let mut tasks: Vec<TaskDefinition> = Vec::new();

        // package.json scripts
        let pkg_path = root.join("package.json");
        if let Ok(raw) = std::fs::read_to_string(&pkg_path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(scripts) = json.get("scripts").and_then(|s| s.as_object()) {
                    let pkg_name = json
                        .get("name")
                        .and_then(|n| n.as_str())
                        .unwrap_or("package");
                    for (name, _) in scripts {
                        tasks.push(TaskDefinition {
                            label: name.clone(),
                            command: format!("npm run {}", name),
                            source: pkg_name.to_string(),
                            is_watch: task_is_watch(name),
                        });
                    }
                }
            }
        }

        // Makefile targets (sebelum "." dan tanpa indentasi)
        let makefile = root.join("Makefile");
        let makefile_alt = root.join("makefile");
        let make_path = if makefile.exists() { Some(makefile) } else if makefile_alt.exists() { Some(makefile_alt) } else { None };
        if let Some(path) = make_path {
            if let Ok(content) = std::fs::read_to_string(&path) {
                for line in content.lines() {
                    if line.starts_with('\t') || line.starts_with(' ') || line.trim().is_empty() || line.trim_start().starts_with('#') {
                        continue;
                    }
                    if line.starts_with('.') {
                        continue;
                    }
                    if let Some(colon) = line.find(':') {
                        // Abaikan assignment variabel (mis. "VAR := val" atau "FOO = a:b")
                        let before_colon = &line[..colon];
                        if before_colon.contains('=') || before_colon.contains('$') {
                            continue;
                        }
                        if line[colon..].starts_with(":=") || line[colon..].starts_with("::=") {
                            continue;
                        }
                        let name = before_colon.trim();
                        if name.is_empty() || name.contains('%') || name.contains(char::is_whitespace) {
                            continue;
                        }
                        if name == "PHONY" || name == "DEFAULT" {
                            continue;
                        }
                        tasks.push(TaskDefinition {
                            label: name.to_string(),
                            command: format!("make {}", name),
                            source: "Makefile".into(),
                            is_watch: task_is_watch(name),
                        });
                    }
                }
            }
        }

        // justfile recipes
        let just_path = root.join("justfile");
        if just_path.exists() {
            if let Ok(content) = std::fs::read_to_string(&just_path) {
                for line in content.lines() {
                    if line.starts_with(' ') || line.starts_with('\t') || line.trim_start().starts_with('#') {
                        continue;
                    }
                    let trimmed = line.trim();
                    if let Some(colon) = trimmed.find(':') {
                        // Abaikan assignment variabel (":="), tetapi izinkan "=" di dalam parameter recipe (mis. build target="debug":)
                        if trimmed[colon..].starts_with(":=") {
                            continue;
                        }
                        let before_colon = trimmed[..colon].trim();
                        if before_colon.starts_with('[') || before_colon.is_empty() {
                            continue;
                        }
                        // Ambil nama recipe sebelum spasi pertama (memisahkan parameter recipe)
                        let name = before_colon.split_whitespace().next().unwrap_or("");
                        if name.is_empty()
                            || name.contains('=')
                            || matches!(name, "set" | "export" | "alias" | "import" | "mod")
                        {
                            continue;
                        }
                        // Pastikan bukan baris assignment yang kebetulan punya ":" di kanan
                        if let Some(eq_pos) = before_colon.find('=') {
                            if !before_colon[..eq_pos].contains(char::is_whitespace) {
                                continue;
                            }
                        }
                        tasks.push(TaskDefinition {
                            label: name.to_string(),
                            command: format!("just {}", name),
                            source: "justfile".into(),
                            is_watch: task_is_watch(name),
                        });
                    }
                }
            }
        }

        Ok(tasks)
    }).await
}

// ===== Utilitas Git =====
fn run_git_output(root: &Path, args: &[&str]) -> Result<String, String> {
    run_git_output_timeout(root, args, false, std::time::Duration::from_secs(30))
}

fn run_git_readonly_output(root: &Path, args: &[&str]) -> Result<String, String> {
    run_git_output_timeout(root, args, true, std::time::Duration::from_secs(20))
}

fn run_git_output_timeout(
    root: &Path,
    args: &[&str],
    readonly: bool,
    timeout: std::time::Duration,
) -> Result<String, String> {
    let mut cmd = if readonly {
        new_git_readonly_cmd(root)
    } else {
        new_git_cmd(root)
    };
    cmd.args(args);
    let output = run_cmd_with_timeout(&mut cmd, timeout)
        .map_err(|e| format!("Git error: {}", e))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if err.is_empty() {
            if out.is_empty() { format!("git {} gagal", args.join(" ")) } else { out }
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitAheadBehind {
    ahead: u32,
    behind: u32,
    upstream: String,
    has_upstream: bool,
}

#[tauri::command]
async fn git_fetch(repo_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        run_git_output_timeout(root, &["fetch", "--all", "--prune"], false, std::time::Duration::from_secs(60))
    }).await
}

#[tauri::command]
async fn git_ahead_behind(repo_path: String) -> Result<GitAheadBehind, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let upstream = run_git_readonly_output(root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
            .unwrap_or_default();

        if upstream.is_empty() {
            return Ok(GitAheadBehind { ahead: 0, behind: 0, upstream: String::new(), has_upstream: false });
        }

        let counts = run_git_readonly_output(root, &["rev-list", "--left-right", "--count", &format!("HEAD...{}", upstream)])
            .unwrap_or_default();
        let mut parts = counts.split_whitespace();
        let ahead = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
        let behind = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);

        Ok(GitAheadBehind { ahead, behind, upstream, has_upstream: true })
    }).await
}

#[derive(serde::Serialize, Clone, Debug)]
struct GitStashEntry {
    index: u32,
    selector: String,
    message: String,
    branch: String,
    date: String,
}

#[tauri::command]
async fn git_stash_list(repo_path: String) -> Result<Vec<GitStashEntry>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let raw = run_git_readonly_output(root, &["stash", "list", "--format=%gd%x1f%gs%x1f%cr"])?;
        if raw.is_empty() {
            return Ok(Vec::new());
        }

        Ok(raw
            .lines()
            .filter_map(|line| {
                let mut cols = line.split('\u{1f}');
                let selector = cols.next()?.trim().to_string();
                let message = cols.next().unwrap_or("").to_string();
                let date = cols.next().unwrap_or("").trim().to_string();
                let branch = message
                    .strip_prefix("On ")
                    .and_then(|rest| rest.split(':').next())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let index: u32 = selector.trim_start_matches("stash@{").trim_end_matches('}').parse().unwrap_or(0);
                Some(GitStashEntry { index, selector, message, branch, date })
            })
            .collect())
    }).await
}

#[tauri::command]
async fn git_stash_save(repo_path: String, message: Option<String>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        match message {
            Some(msg) if !msg.trim().is_empty() => run_git_output(root, &["stash", "push", "-m", msg.trim()]),
            _ => run_git_output(root, &["stash", "push"]),
        }
    }).await
}

#[tauri::command]
async fn git_stash_apply(repo_path: String, selector: String, pop: Option<bool>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let valid_sel = validate_git_ref(&selector)?;
        let args = if pop.unwrap_or(false) {
            vec!["stash", "pop", valid_sel.as_str()]
        } else {
            vec!["stash", "apply", valid_sel.as_str()]
        };
        run_git_output(root, &args)
    }).await
}

#[tauri::command]
async fn git_stash_drop(repo_path: String, selector: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let valid_sel = validate_git_ref(&selector)?;
        run_git_output(root, &["stash", "drop", valid_sel.as_str()])
    }).await
}

#[tauri::command]
async fn git_stash_show(repo_path: String, selector: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let valid_sel = validate_git_ref(&selector)?;
        let mut cmd = new_git_readonly_cmd(root);
        cmd.args(["-c", "core.quotepath=false", "stash", "show", "-p", valid_sel.as_str()]);
        let (output, stdout_truncated, aborted_early) = run_cmd_with_timeout_capped_abort(
            &mut cmd,
            std::time::Duration::from_secs(20),
            MAX_DIFF_BYTES.saturating_add(1),
            false,
        )
        .map_err(|e| format!("Git error: {}", e))?;
        if !aborted_early && !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() { "Gagal menampilkan stash".into() } else { err });
        }
        if is_binary_bytes(&output.stdout) {
            return Ok("[Binary stash diff omitted]".into());
        }
        let truncated = stdout_truncated || aborted_early || output.stdout.len() > MAX_DIFF_BYTES;
        let slice = if output.stdout.len() > MAX_DIFF_BYTES {
            &output.stdout[..MAX_DIFF_BYTES]
        } else {
            &output.stdout[..]
        };
        let mut text = String::from_utf8_lossy(slice).to_string();
        if truncated {
            text.push_str("\n\n... [Diff dipotong karena melebihi 2MB] ...");
        }
        Ok(text)
    }).await
}

#[tauri::command]
async fn git_amend(repo_path: String, message: Option<String>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        match message {
            Some(msg) if !msg.trim().is_empty() => run_git_output(root, &["commit", "--amend", "-m", msg.trim()]),
            _ => run_git_output(root, &["commit", "--amend", "--no-edit"]),
        }
    }).await
}

#[tauri::command]
async fn git_cherry_pick(repo_path: String, commit_hash: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let valid_hash = validate_git_ref(&commit_hash)?;
        run_git_output(root, &["cherry-pick", "--no-edit", valid_hash.as_str()])
    }).await
}

#[tauri::command]
async fn git_get_tags(repo_path: String) -> Result<Vec<String>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let raw = run_git_readonly_output(root, &["tag", "--sort=-creatordate"])?;
        Ok(raw.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
    }).await
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct GitWorktreeEntry {
    pub path: String,
    pub head: String,
    pub branch: String,
    pub is_main: bool,
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    pub is_prunable: bool,
}

#[tauri::command]
async fn git_worktree_list(repo_path: String) -> Result<Vec<GitWorktreeEntry>, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let raw = run_git_readonly_output(root, &["worktree", "list", "--porcelain"])?;
        let mut entries = Vec::new();
        let mut current_path = String::new();
        let mut current_head = String::new();
        let mut current_branch = String::new();
        let mut current_locked = false;
        let mut current_lock_reason = None;
        let mut current_prunable = false;

        for line in raw.lines() {
            let line = line.trim();
            if line.is_empty() {
                if !current_path.is_empty() {
                    entries.push(GitWorktreeEntry {
                        path: current_path.clone(),
                        head: current_head.clone(),
                        branch: current_branch.clone(),
                        is_main: entries.is_empty(),
                        is_locked: current_locked,
                        lock_reason: current_lock_reason.clone(),
                        is_prunable: current_prunable,
                    });
                    current_path.clear();
                    current_head.clear();
                    current_branch.clear();
                    current_locked = false;
                    current_lock_reason = None;
                    current_prunable = false;
                }
                continue;
            }

            if let Some(p) = line.strip_prefix("worktree ") {
                current_path = p.trim().to_string();
            } else if let Some(h) = line.strip_prefix("HEAD ") {
                current_head = h.trim().to_string();
            } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
                current_branch = b.trim().to_string();
            } else if let Some(b) = line.strip_prefix("branch ") {
                current_branch = b.trim().to_string();
            } else if line == "detached" {
                current_branch = "HEAD (detached)".to_string();
            } else if line.starts_with("locked") {
                current_locked = true;
                let reason = line.strip_prefix("locked").unwrap_or("").trim();
                if !reason.is_empty() {
                    current_lock_reason = Some(reason.to_string());
                }
            } else if line.starts_with("prunable") {
                current_prunable = true;
            }
        }

        if !current_path.is_empty() {
            entries.push(GitWorktreeEntry {
                path: current_path,
                head: current_head,
                branch: current_branch,
                is_main: entries.is_empty(),
                is_locked: current_locked,
                lock_reason: current_lock_reason,
                is_prunable: current_prunable,
            });
        }

        Ok(entries)
    }).await
}

#[tauri::command]
async fn git_worktree_add(
    repo_path: String,
    path: String,
    branch: String,
    new_branch: bool,
) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let target_path = path.trim();
        let target_branch = validate_git_ref(&branch)?;
        if target_path.is_empty() {
            return Err("Path folder worktree tidak boleh kosong".into());
        }
        if target_path.starts_with('-') {
            return Err("Path folder worktree tidak valid".into());
        }
        if new_branch {
            run_git_output(root, &["worktree", "add", "-b", target_branch.as_str(), "--", target_path])
        } else {
            run_git_output(root, &["worktree", "add", "--", target_path, target_branch.as_str()])
        }
    }).await
}

#[tauri::command]
async fn git_worktree_remove(repo_path: String, worktree_path: String, force: bool) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path repo tidak ditemukan".into());
        }
        let wp = worktree_path.trim();
        if wp.is_empty() || wp.starts_with('-') {
            return Err("Path worktree tidak valid".into());
        }
        if force {
            run_git_output(root, &["worktree", "remove", "--force", "--", wp])
        } else {
            run_git_output(root, &["worktree", "remove", "--", wp])
        }
    }).await
}

#[tauri::command]
async fn git_create_tag(repo_path: String, tag_name: String, message: Option<String>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let name = validate_git_ref(&tag_name)?;
        match message {
            Some(msg) if !msg.trim().is_empty() => run_git_output(root, &["tag", "-a", name.as_str(), "-m", msg.trim()]),
            _ => run_git_output(root, &["tag", name.as_str()]),
        }
    }).await
}

// ===== Utilitas GitHub CLI & Remote =====
fn run_gh_output(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("gh");
    cmd.args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))
        .map_err(|e| format!("GH CLI error: {}", e))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if err.is_empty() {
            if out.is_empty() { format!("gh {} gagal", args.join(" ")) } else { out }
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[tauri::command]
async fn git_get_remote_url(repo_path: String) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        if let Ok(url) = run_git_readonly_output(root, &["config", "--get", "remote.origin.url"]) {
            if !url.is_empty() {
                return Ok(url);
            }
        }
        if let Ok(url) = run_git_readonly_output(root, &["remote", "get-url", "origin"]) {
            if !url.is_empty() {
                return Ok(url);
            }
        }
        // Fallback ke remote pertama jika bukan bernama "origin"
        for remote in list_git_remotes(root) {
            if let Ok(url) = run_git_readonly_output(root, &["remote", "get-url", remote.as_str()]) {
                if !url.is_empty() {
                    return Ok(url);
                }
            }
        }
        Err("Remote git tidak ditemukan".into())
    }).await
}

#[tauri::command]
async fn gh_is_available() -> Result<bool, String> {
    run_blocking(|| {
        let mut cmd = std::process::Command::new("gh");
        cmd.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        Ok(run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(5))
            .map(|o| o.status.success())
            .unwrap_or(false))
    }).await
}

#[tauri::command]
async fn gh_run_list(repo_path: String, branch: Option<String>, limit: Option<usize>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let limit_str = limit.unwrap_or(20).to_string();
        let mut args = vec![
            "run", "list",
            "--json", "databaseId,name,headBranch,headSha,status,conclusion,event,createdAt,updatedAt,url,number,workflowName,displayTitle",
            "-L", &limit_str,
        ];
        let branch_str: String;
        if let Some(b) = &branch {
            if !b.trim().is_empty() {
                branch_str = validate_git_ref(b)?;
                args.push("-b");
                args.push(&branch_str);
            }
        }
        run_gh_output(root, &args)
    }).await
}

#[tauri::command]
async fn gh_run_view_jobs(repo_path: String, run_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = run_id.to_string();
        run_gh_output(root, &["run", "view", &id_str, "--json", "jobs"])
    }).await
}

#[tauri::command]
async fn gh_run_rerun(repo_path: String, run_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = run_id.to_string();
        run_gh_output(root, &["run", "rerun", &id_str])
    }).await
}

#[tauri::command]
async fn gh_run_cancel(repo_path: String, run_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = run_id.to_string();
        run_gh_output(root, &["run", "cancel", &id_str])
    }).await
}

#[tauri::command]
async fn gh_workflow_run(repo_path: String, workflow: String, branch: Option<String>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let wf = validate_git_ref(&workflow)?;
        let mut args = vec!["workflow", "run", wf.as_str()];
        let branch_str: String;
        if let Some(b) = &branch {
            if !b.trim().is_empty() {
                branch_str = validate_git_ref(b)?;
                args.push("--ref");
                args.push(&branch_str);
            }
        }
        run_gh_output(root, &args)
    }).await
}

// ===== Utilitas GitLab CLI =====
fn run_glab_output(root: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = std::process::Command::new("glab");
    cmd.args(args)
        .env("NO_PROMPT", "1")
        .env("GITLAB_NO_PROMPT", "1")
        .current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let output = run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(30))
        .map_err(|e| format!("GLab CLI error: {}", e))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let out = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Err(if err.is_empty() {
            if out.is_empty() { format!("glab {} gagal", args.join(" ")) } else { out }
        } else {
            err
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[tauri::command]
async fn glab_is_available() -> Result<bool, String> {
    run_blocking(|| {
        let mut cmd = std::process::Command::new("glab");
        cmd.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        Ok(run_cmd_with_timeout(&mut cmd, std::time::Duration::from_secs(5))
            .map(|o| o.status.success())
            .unwrap_or(false))
    }).await
}

#[tauri::command]
async fn glab_pipeline_list(repo_path: String, limit: Option<usize>) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let limit_str = limit.unwrap_or(20).to_string();
        run_glab_output(root, &["pipeline", "list", "--output", "json", "-p", "1", "-P", &limit_str])
    }).await
}

#[tauri::command]
async fn glab_pipeline_view(repo_path: String, pipeline_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = pipeline_id.to_string();
        run_glab_output(root, &["ci", "view", &id_str, "--output", "json"])
    }).await
}

#[tauri::command]
async fn glab_pipeline_retry(repo_path: String, pipeline_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = pipeline_id.to_string();
        run_glab_output(root, &["ci", "retry", &id_str])
    }).await
}

#[tauri::command]
async fn glab_pipeline_cancel(repo_path: String, pipeline_id: u64) -> Result<String, String> {
    run_blocking(move || {
        let root = Path::new(&repo_path);
        if !root.exists() {
            return Err("Path tidak ditemukan".into());
        }
        let id_str = pipeline_id.to_string();
        run_glab_output(root, &["ci", "cancel", &id_str])
    }).await
}

#[tauri::command]
async fn git_get_credential_token(host: String) -> Result<String, String> {
    run_blocking(move || {
        let clean_host = host.trim();
        if clean_host.is_empty()
            || clean_host.starts_with('-')
            || clean_host.chars().any(|c| c.is_control() || c.is_whitespace() || c == '/' || c == '\\')
        {
            return Err("Host credential tidak valid".into());
        }

        let mut cmd = new_git_cmd(Path::new("."));
        cmd.args(["credential", "fill"]);
        let input = format!("protocol=https\nhost={}\n\n", clean_host);

        let output = run_cmd_with_timeout_stdin(
            &mut cmd,
            input.as_bytes(),
            std::time::Duration::from_secs(10),
        )?;
        if !output.status.success() {
            return Err("Gagal mengambil credential dari git".into());
        }

        let text = String::from_utf8_lossy(&output.stdout);
        for line in text.lines() {
            if let Some(token) = line.strip_prefix("password=") {
                let trimmed = token.trim();
                if !trimmed.is_empty() {
                    return Ok(trimmed.to_string());
                }
            }
        }
        Err("Password tidak ditemukan di credential helper".into())
    }).await
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    run_blocking(move || {
        let trimmed = url.trim();
        if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
            return Err("URL tidak valid".into());
        }
        let lower = trimmed.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
            return Err("Skema URL tidak didukung".into());
        }
        #[cfg(target_os = "windows")]
        {
            shell_execute_open(trimmed)?;
            Ok(())
        }
        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .arg(trimmed)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            std::process::Command::new("xdg-open")
                .arg(trimmed)
                .spawn()
                .map_err(|e| e.to_string())?;
            Ok(())
        }
    }).await
}

#[tauri::command]
async fn copy_to_clipboard(text: String) -> Result<(), String> {
    run_blocking(move || {
        #[cfg(target_os = "windows")]
        {
            clipboard_win::set_clipboard_string(&text).map_err(|e| e.to_string())
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
            clipboard.set_text(text).map_err(|e| e.to_string())
        }
    }).await
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenTarget {
    pub path: String,
    pub is_dir: bool,
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerIntegrationStatus {
    pub supported: bool,
    pub files_enabled: bool,
    pub folders_enabled: bool,
}

struct PendingStartupPaths {
    paths: Mutex<Vec<OpenTarget>>,
    frontend_ready: AtomicBool,
}

fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(stripped) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{}", stripped)
    } else if let Some(stripped) = path.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        path.to_string()
    }
}

fn extract_candidate_paths(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut after_double_dash = false;
    for raw in args.iter().skip(1) {
        let trimmed = raw.trim().trim_matches('"').trim();
        if trimmed.is_empty() {
            continue;
        }
        if !after_double_dash {
            if trimmed == "--" {
                after_double_dash = true;
                continue;
            }
            if trimmed.starts_with('-') {
                continue;
            }
        }
        out.push(trimmed.to_string());
    }
    out
}

fn resolve_open_targets(args: &[String], base_dir: Option<&str>) -> Vec<OpenTarget> {
    let candidates = extract_candidate_paths(args);
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut targets = Vec::new();

    for cand in candidates {
        let raw_path = std::path::PathBuf::from(&cand);
        let full_path = if raw_path.is_absolute() {
            raw_path
        } else if let Some(base) = base_dir.filter(|b| !b.is_empty()) {
            Path::new(base).join(&raw_path)
        } else {
            match std::env::current_dir() {
                Ok(cwd) => cwd.join(&raw_path),
                Err(_) => raw_path,
            }
        };

        let meta = match std::fs::metadata(&full_path) {
            Ok(m) => m,
            Err(_) => continue,
        };

        let resolved = std::fs::canonicalize(&full_path).unwrap_or(full_path);
        let cleaned = strip_windows_verbatim_prefix(&resolved.to_string_lossy());
        let dedup_key = if cfg!(windows) {
            cleaned.replace('\\', "/").to_lowercase()
        } else {
            cleaned.clone()
        };

        if seen.insert(dedup_key) {
            targets.push(OpenTarget {
                path: cleaned,
                is_dir: meta.is_dir(),
            });
        }
    }

    targets
}

#[tauri::command]
async fn consume_startup_paths(state: State<'_, PendingStartupPaths>) -> Result<Vec<OpenTarget>, String> {
    let mut guard = state.paths.lock().map_err(|_| "Lock error".to_string())?;
    state.frontend_ready.store(true, Ordering::SeqCst);
    Ok(std::mem::take(&mut *guard))
}

#[cfg(windows)]
mod win_explorer_registry {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegOpenKeyExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};

    const FILE_KEY: &str = r"Software\Classes\*\shell\MyTermin";
    const APP_KEY: &str = r"Software\Classes\Applications\mytermin.exe";
    const DIR_KEY: &str = r"Software\Classes\Directory\shell\MyTermin";
    const DIR_BG_KEY: &str = r"Software\Classes\Directory\Background\shell\MyTermin";

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    fn key_exists(subkey: &str) -> bool {
        let wide = to_wide(subkey);
        let mut hkey = HKEY::default();
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(wide.as_ptr()), 0, KEY_READ, &mut hkey) == ERROR_SUCCESS {
                let _ = RegCloseKey(hkey);
                true
            } else {
                false
            }
        }
    }

    fn set_sz_value(subkey: &str, name: Option<&str>, value: &str) -> Result<(), String> {
        let key_wide = to_wide(subkey);
        let mut hkey = HKEY::default();
        let status = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key_wide.as_ptr()),
                0,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                None,
                &mut hkey,
                None,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("Gagal membuat registry key {}: {:?}", subkey, status));
        }

        let val_wide = to_wide(value);
        let byte_slice: &[u8] = unsafe {
            std::slice::from_raw_parts(val_wide.as_ptr() as *const u8, val_wide.len() * 2)
        };
        let name_wide = name.map(to_wide);
        let name_ptr = match &name_wide {
            Some(w) => PCWSTR(w.as_ptr()),
            None => PCWSTR::null(),
        };
        let write_status = unsafe { RegSetValueExW(hkey, name_ptr, 0, REG_SZ, Some(byte_slice)) };
        unsafe {
            let _ = RegCloseKey(hkey);
        }
        if write_status != ERROR_SUCCESS {
            return Err(format!("Gagal menulis registry value {}: {:?}", subkey, write_status));
        }
        Ok(())
    }

    fn delete_tree(subkey: &str) -> Result<(), String> {
        if !key_exists(subkey) {
            return Ok(());
        }
        let wide = to_wide(subkey);
        let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(wide.as_ptr())) };
        if status != ERROR_SUCCESS {
            return Err(format!("Gagal menghapus registry key {}: {:?}", subkey, status));
        }
        Ok(())
    }

    fn current_exe_str() -> Result<String, String> {
        let exe = std::env::current_exe().map_err(|e| format!("Gagal mendeteksi path exe: {}", e))?;
        Ok(super::strip_windows_verbatim_prefix(&exe.to_string_lossy()))
    }

    fn notify_shell() {
        unsafe {
            SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None);
        }
    }

    pub fn get_status() -> super::ExplorerIntegrationStatus {
        super::ExplorerIntegrationStatus {
            supported: true,
            files_enabled: key_exists(FILE_KEY),
            folders_enabled: key_exists(DIR_KEY) && key_exists(DIR_BG_KEY),
        }
    }

    pub fn set_files(enabled: bool) -> Result<bool, String> {
        if enabled {
            let exe = current_exe_str()?;
            let icon = format!("\"{}\",0", exe);
            let cmd = format!("\"{}\" \"%1\"", exe);
            set_sz_value(FILE_KEY, None, "Open with MyTermin")?;
            set_sz_value(FILE_KEY, Some("Icon"), &icon)?;
            set_sz_value(&format!(r"{}\command", FILE_KEY), None, &cmd)?;

            // Daftarkan juga ke HKCU Applications agar muncul rapi di menu "Open with" tanpa reinstall
            set_sz_value(APP_KEY, Some("FriendlyAppName"), "MyTermin")?;
            set_sz_value(&format!(r"{}\DefaultIcon", APP_KEY), None, &icon)?;
            set_sz_value(&format!(r"{}\shell\open\command", APP_KEY), None, &cmd)?;
        } else {
            delete_tree(FILE_KEY)?;
            delete_tree(APP_KEY)?;
        }
        notify_shell();
        Ok(enabled)
    }

    pub fn set_folders(enabled: bool) -> Result<bool, String> {
        if enabled {
            let exe = current_exe_str()?;
            let icon = format!("\"{}\",0", exe);
            let cmd_dir = format!("\"{}\" \"%1\"", exe);
            let cmd_bg = format!("\"{}\" \"%V\"", exe);

            set_sz_value(DIR_KEY, None, "Open Folder in MyTermin")?;
            set_sz_value(DIR_KEY, Some("Icon"), &icon)?;
            set_sz_value(&format!(r"{}\command", DIR_KEY), None, &cmd_dir)?;

            set_sz_value(DIR_BG_KEY, None, "Open Folder in MyTermin")?;
            set_sz_value(DIR_BG_KEY, Some("Icon"), &icon)?;
            set_sz_value(&format!(r"{}\command", DIR_BG_KEY), None, &cmd_bg)?;
        } else {
            delete_tree(DIR_KEY)?;
            delete_tree(DIR_BG_KEY)?;
        }
        notify_shell();
        Ok(enabled)
    }
}

#[tauri::command]
async fn get_explorer_integration_status() -> Result<ExplorerIntegrationStatus, String> {
    run_blocking(|| {
        #[cfg(windows)]
        {
            Ok(win_explorer_registry::get_status())
        }
        #[cfg(not(windows))]
        {
            Ok(ExplorerIntegrationStatus {
                supported: false,
                files_enabled: false,
                folders_enabled: false,
            })
        }
    }).await
}

#[tauri::command]
async fn set_explorer_file_context_menu(enabled: bool) -> Result<bool, String> {
    run_blocking(move || {
        #[cfg(windows)]
        {
            win_explorer_registry::set_files(enabled)
        }
        #[cfg(not(windows))]
        {
            let _ = enabled;
            Err("Integrasi Windows Explorer hanya tersedia di Windows".into())
        }
    }).await
}

#[tauri::command]
async fn set_explorer_folder_context_menu(enabled: bool) -> Result<bool, String> {
    run_blocking(move || {
        #[cfg(windows)]
        {
            win_explorer_registry::set_folders(enabled)
        }
        #[cfg(not(windows))]
        {
            let _ = enabled;
            Err("Integrasi Windows Explorer hanya tersedia di Windows".into())
        }
    }).await
}

#[tauri::command]
fn is_blank_startup() -> bool {
    std::env::args().any(|arg| arg == "--blank")
}

#[tauri::command]
async fn open_new_window(blank: Option<bool>) -> Result<(), String> {
    run_blocking(move || {
        let current_exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut cmd = std::process::Command::new(current_exe);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000 | 0x00000200); // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        }
        if blank.unwrap_or(false) {
            cmd.arg("--blank");
        } else {
            cmd.arg("--new-window");
        }
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }).await
}

#[tauri::command]
fn window_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_start_dragging(window: tauri::Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: tauri::Window) -> Result<(), String> {
    if window.is_maximized().unwrap_or(false) {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        window.maximize().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn window_close(state: State<'_, PtyManager>, window: tauri::Window) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        manager.kill_all();
        Ok(())
    }).await?;
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
async fn window_destroy(state: State<'_, PtyManager>, window: tauri::Window) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        manager.kill_all();
        Ok(())
    }).await?;
    window.destroy().map_err(|e| e.to_string())
}

#[cfg(windows)]
fn setup_taskbar_jumplist() {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, GUID, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::Common::{IObjectArray, IObjectCollection};
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
    use windows::Win32::UI::Shell::{
        DestinationList, EnumerableObjectCollection, ICustomDestinationList,
        IShellLinkW, SetCurrentProcessExplicitAppUserModelID, ShellLink,
    };

    // Set AppUserModelID di main thread sebelum window dibuat
    unsafe {
        let app_id: Vec<u16> = OsStr::new("com.mytermin.workspace")
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR(app_id.as_ptr()));
    }

    // COM JumpList dipindah ke background thread agar tidak memblokir startup window
    std::thread::spawn(|| {
        unsafe {
            let com_hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);

            let custom_list: ICustomDestinationList = match CoCreateInstance(&DestinationList, None, CLSCTX_INPROC_SERVER) {
                Ok(cl) => cl,
                Err(_) => {
                    if com_hr.is_ok() { CoUninitialize(); }
                    return;
                }
            };

            let mut max_slots: u32 = 0;
            let _removed: windows::core::Result<IObjectArray> = custom_list.BeginList(&mut max_slots);

            let exe_path = match std::env::current_exe() {
                Ok(p) => p,
                Err(_) => {
                    if com_hr.is_ok() { CoUninitialize(); }
                    return;
                }
            };
            let exe_str: Vec<u16> = exe_path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();

            if let Ok(link_blank) = CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER) {
                let _ = link_blank.SetPath(PCWSTR(exe_str.as_ptr()));
                let args_blank: Vec<u16> = OsStr::new("--blank").encode_wide().chain(std::iter::once(0)).collect();
                let _ = link_blank.SetArguments(PCWSTR(args_blank.as_ptr()));
                let desc_blank: Vec<u16> = OsStr::new("Buka instance baru dengan workspace kosong").encode_wide().chain(std::iter::once(0)).collect();
                let _ = link_blank.SetDescription(PCWSTR(desc_blank.as_ptr()));

                if let Ok(prop_store) = link_blank.cast::<IPropertyStore>() {
                    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;
                    let key = PROPERTYKEY {
                        fmtid: GUID::from_u128(0xF29F85E0_4FF9_1068_AB91_08002B27B3D9),
                        pid: 2,
                    };
                    let title_wide: Vec<u16> = OsStr::new("New Blank Window").encode_wide().chain(std::iter::once(0)).collect();
                    if let Ok(pv) = windows::Win32::System::Com::StructuredStorage::InitPropVariantFromStringVector(
                        Some(&[PCWSTR(title_wide.as_ptr())]),
                    ) {
                        let _ = prop_store.SetValue(&key, &pv);
                        let _ = prop_store.Commit();
                    }
                }

                if let Ok(task_collection) = CoCreateInstance::<_, IObjectCollection>(&EnumerableObjectCollection, None, CLSCTX_INPROC_SERVER) {
                    let _ = task_collection.AddObject(&link_blank);
                    if let Ok(obj_array) = task_collection.cast::<IObjectArray>() {
                        let _ = custom_list.AddUserTasks(&obj_array);
                    }
                }
            }

            let _ = custom_list.CommitList();
            if com_hr.is_ok() {
                CoUninitialize();
            }
        }
    });
}

fn main() {
    #[cfg(windows)]
    setup_taskbar_jumplist();

    let raw_args: Vec<String> = std::env::args().collect();
    let skip_single_instance = raw_args.iter().skip(1).any(|a| a == "--blank" || a == "--new-window");
    let initial_targets = resolve_open_targets(&raw_args, None);

    let mut builder = tauri::Builder::default();
    if !skip_single_instance {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let targets = resolve_open_targets(&args, Some(cwd.as_str()));
            if !targets.is_empty() {
                let queued = if let Some(pending) = app.try_state::<PendingStartupPaths>() {
                    if let Ok(mut guard) = pending.paths.lock() {
                        if pending.frontend_ready.load(Ordering::SeqCst) {
                            false
                        } else {
                            for t in &targets {
                                let dup = guard.iter().any(|existing| {
                                    if cfg!(windows) {
                                        existing.path.eq_ignore_ascii_case(&t.path)
                                    } else {
                                        existing.path == t.path
                                    }
                                });
                                if !dup {
                                    guard.push(t.clone());
                                }
                            }
                            true
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !queued {
                    let _ = app.emit("mytermin-open-paths", targets);
                }
            }
        }));
    }

    builder
        .setup(|app| {
            let show_i = MenuItem::with_id(app, "show", "Buka MyTermin", true, None::<&str>)?;
            let hide_i = MenuItem::with_id(app, "hide", "Sembunyikan ke Tray", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Keluar", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &hide_i, &quit_i])?;

            if let Some(icon) = app.default_window_icon() {
                let _ = TrayIconBuilder::new()
                    .icon(icon.clone())
                    .tooltip("MyTermin - Workspace")
                    .menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.show();
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                        "hide" => {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.hide();
                            }
                        }
                        "quit" => {
                            if let Some(pty) = app.try_state::<PtyManager>() {
                                pty.kill_all_detached();
                            }
                            app.exit(0);
                        }
                        _ => {}
                    })
                    .on_tray_icon_event(|tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            let app = tray.app_handle();
                            if let Some(window) = app.get_webview_window("main") {
                                if let Ok(is_visible) = window.is_visible() {
                                    if is_visible {
                                        let _ = window.hide();
                                    } else {
                                        let _ = window.show();
                                        let _ = window.unminimize();
                                        let _ = window.set_focus();
                                    }
                                }
                            }
                        }
                    })
                    .build(app);
            }
            Ok(())
        })
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(PendingStartupPaths {
            paths: Mutex::new(initial_targets),
            frontend_ready: AtomicBool::new(false),
        })
        .manage(PtyManager::new())
        .invoke_handler(tauri::generate_handler![
            create_pty,
            write_pty,
            resize_pty,
            kill_pty,
            kill_all_ptys,
            get_all_pty_stats,
            get_pty_cwd,
            set_pty_cwd,
            get_available_shells,
            get_wsl_distros,
            discover_tasks,
            open_url,
            save_temp_file_raw,
            paste_from_clipboard,
            get_clipboard_files,
            copy_to_clipboard,
            pick_folder,
            read_directory,
            read_file_content,
            save_file_content,
            create_file,
            create_dir,
            rename_path,
            copy_path,
            path_exists,
            resolve_import_path,
            delete_path,
            list_all_files,
            get_git_status,
            get_git_status_overview,
            get_git_branch,
            git_get_file_head,
            git_get_file_index,
            git_stage_content,
            git_stage,
            git_unstage,
            git_stage_all,
            git_stage_many,
            git_unstage_many,
            git_discard_many,
            git_unstage_all,
            git_discard,
            git_push,
            git_pull,
            git_get_branches,
            git_switch_branch,
            git_create_branch,
            git_get_log,
            git_get_graph,
            git_get_commit_detail,
            git_checkout_commit,
            git_revert_commit,
            git_reset_to_commit,
            git_get_commit_file_diff,
            git_compare_branches,
            git_get_file_at_ref,
            git_get_file_at_ref_checked,
            git_merge_branch,
            git_fetch,
            git_ahead_behind,
            git_stash_list,
            git_stash_save,
            git_stash_apply,
            git_stash_drop,
            git_stash_show,
            git_amend,
            git_cherry_pick,
            git_get_tags,
            git_create_tag,
            git_get_remote_url,
            gh_is_available,
            gh_run_list,
            gh_run_view_jobs,
            gh_run_rerun,
            gh_run_cancel,
            gh_workflow_run,
            glab_is_available,
            glab_pipeline_list,
            glab_pipeline_view,
            glab_pipeline_retry,
            glab_pipeline_cancel,
            git_get_credential_token,
            git_worktree_list,
            git_worktree_add,
            git_worktree_remove,
            get_listening_ports,
            kill_process_by_pid,
            git_commit,
            git_blame_line,
            search_in_files,
            cancel_search,
            replace_in_files,
            reveal_in_explorer,
            open_path_default,
            consume_startup_paths,
            get_explorer_integration_status,
            set_explorer_file_context_menu,
            set_explorer_folder_context_menu,
            is_blank_startup,
            open_new_window,
            window_minimize,
            window_start_dragging,
            window_toggle_maximize,
            window_close,
            window_destroy
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(pty) = app_handle.try_state::<PtyManager>() {
                    pty.kill_all_detached();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        apply_preserve_case_rust, compile_glob_regex, compile_search_regex,
        find_case_insensitive_char_range, is_same_or_subpath, is_windows_abs_path,
        parse_porcelain_entry, parse_status_branch_header, percent_decode_header,
        replace_case_insensitive_safe,
        sanitize_bracketed_paste, sanitize_temp_filename, truncate_line_centered,
    };
    use std::path::Path;

    #[test]
    fn test_is_same_or_subpath() {
        assert!(is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("D:\\MYP\\App")));
        assert!(is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("D:\\MYP\\App\\sub")));
        assert!(!is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("D:\\MYP\\App2\\sub")));
        assert!(!is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("D:\\MYP\\App\\..\\Other\\file.rs")));
        assert!(is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("D:\\MYP\\App\\.\\sub\\..\\ok.rs")));
        #[cfg(windows)]
        assert!(is_same_or_subpath(Path::new("D:\\MYP\\App"), Path::new("d:/myp/app/sub")));
    }

    #[test]
    fn test_replace_case_insensitive_ascii_and_unicode() {
        let (out, count) = replace_case_insensitive_safe("Hello WORLD world", "world", "Rust");
        assert_eq!(out, "Hello Rust Rust");
        assert_eq!(count, 2);

        let (u_out, u_count) = replace_case_insensitive_safe("İstanbul FOO foo", "foo", "bar");
        assert_eq!(u_out, "İstanbul bar bar");
        assert_eq!(u_count, 2);

        let (u2_out, u2_count) = replace_case_insensitive_safe("Straße STRASSE", "strasse", "weg");
        assert_eq!(u2_out, "Straße weg");
        assert_eq!(u2_count, 1);
    }

    #[test]
    fn test_porcelain_and_helpers() {
        assert_eq!(
            parse_porcelain_entry("R  old name.txt -> new name.txt"),
            Some(('R', ' ', "new name.txt".to_string()))
        );
        assert_eq!(
            parse_porcelain_entry(" M  leading space.txt"),
            Some((' ', 'M', " leading space.txt".to_string()))
        );
        assert_eq!(parse_status_branch_header("## main...origin/main [ahead 2]"), "main");
        assert_eq!(parse_status_branch_header("## No commits yet on feature/x"), "feature/x");
        assert_eq!(parse_status_branch_header("## HEAD (no branch)"), "");

        assert!(is_windows_abs_path("F:\\My Folder\\file.txt"));
        assert!(is_windows_abs_path("z:/projects/demo"));
        assert!(is_windows_abs_path("\\\\server\\share\\file.txt"));
        assert!(!is_windows_abs_path("relative/path.txt"));

        assert_eq!(sanitize_bracketed_paste("hi\x1b[201~evil\x1b[200~ok"), "hievilok");
        assert_eq!(sanitize_temp_filename("..\\bad:name?.png"), "bad_name_.png");
        assert_eq!(percent_decode_header("caf%C3%A9.pdf"), "café.pdf");
        assert_eq!(percent_decode_header("%E6%97%A5%E6%9C%AC%E8%AA%9E.png"), "日本語.png");
        assert_eq!(percent_decode_header("bad%ZZname.txt"), "bad%ZZname.txt");

        assert_eq!(find_case_insensitive_char_range("İstanbul FOO", "foo", false), Some((9, 12)));
        let long_line = format!("{}TARGET{}", "a".repeat(250), "b".repeat(250));
        let trunc = truncate_line_centered(&long_line, 250, 256, 100);
        assert!(trunc.contains("TARGET"));
        assert!(trunc.chars().count() <= 102);
    }

    #[test]
    fn test_glob_and_search_regex_helpers() {
        let g_dir = compile_glob_regex("./app").unwrap();
        assert!(g_dir.is_match("app/main.ts"));
        assert!(g_dir.is_match("src/app/index.vue"));
        assert!(!g_dir.is_match("wrapper/index.ts"));
        assert!(!g_dir.is_match("my-app-config/foo.ts"));

        let g_ext = compile_glob_regex("*.ts").unwrap();
        assert!(g_ext.is_match("foo.ts"));
        assert!(g_ext.is_match("src/foo.ts"));

        let g_root_ext = compile_glob_regex("src/*.ts").unwrap();
        assert!(g_root_ext.is_match("src/foo.ts"));
        assert!(!g_root_ext.is_match("src/nested/foo.ts"));

        let g_deep = compile_glob_regex("**/*.ts").unwrap();
        assert!(g_deep.is_match("foo.ts"));
        assert!(g_deep.is_match("src/nested/foo.ts"));

        let re_word = compile_search_regex("foo", false, false, true).unwrap();
        assert!(re_word.is_match("const foo = 1"));
        assert!(!re_word.is_match("const foobar = 1"));

        let re_empty = compile_search_regex("a*", false, true, false).unwrap();
        assert!(re_empty.find("").is_some());

        assert_eq!(apply_preserve_case_rust("HELLO", "world"), "WORLD");
        assert_eq!(apply_preserve_case_rust("Hello", "world"), "World");
        assert_eq!(apply_preserve_case_rust("hello", "WORLD"), "world");
    }

    #[test]
    fn test_extract_candidate_paths_and_verbatim() {
        let args = vec![
            "mytermin.exe".to_string(),
            "--blank".to_string(),
            "\"C:\\proj\\index.ts\"".to_string(),
            "--new-window".to_string(),
            "--".to_string(),
            "-weird.php".to_string(),
        ];
        assert_eq!(
            super::extract_candidate_paths(&args),
            vec!["C:\\proj\\index.ts".to_string(), "-weird.php".to_string()]
        );
        assert_eq!(
            super::strip_windows_verbatim_prefix(r"\\?\D:\MYP\MyTermin\app.vue"),
            r"D:\MYP\MyTermin\app.vue"
        );
        assert_eq!(
            super::strip_windows_verbatim_prefix(r"\\?\UNC\server\share\file.php"),
            r"\\server\share\file.php"
        );
    }
}
