# AGENTS.md - Developer & AI Instructions for MyTermin

Petunjuk dan aturan operasional wajib bagi AI Agent (termasuk OpenCode) dan developer saat memodifikasi kode, mempersiapkan rilis, memperbarui versi, serta membuat tag Git pada repositori MyTermin.

---

## 🚨 ATURAN WAJIB SEBELUM MEMBUAT TAG / RILIS UPDATE

Setiap kali ada instruksi untuk **bump version**, **membuat release**, **membuat Git tag**, atau **trigger updater sistem**, AI/Developer **WAJIB** mengeksekusi langkah-langkah berikut secara berurutan dan tidak boleh melewatkan satupun.

---

## 📋 SOP ALUR RILIS & UPDATE SISTEM (STEP-BY-STEP)

### Langkah 1: Sinkronisasi Versi (SemVer) di 3 Berkas Wajib
Pastikan nomor versi (misal `0.2.6`) sama persis di ketiga file berikut:
1. `package.json`
   ```json
   "version": "0.2.6"
   ```
2. `src-tauri/tauri.conf.json`
   ```json
   "version": "0.2.6"
   ```
3. `src-tauri/Cargo.toml`
   ```toml
   [package]
   name = "mytermin"
   version = "0.2.6"
   ```

---

### Langkah 2: Build Aplikasi & Bundle Installer
Jalankan perintah build frontend dan Tauri installer:
```powershell
npm.cmd run generate
npx.cmd @tauri-apps/cli build
```

Hasil build berada di:
- Installer: `src-tauri/target/release/bundle/nsis/MyTermin_<VERSION>_x64-setup.exe`
- Signature: `src-tauri/target/release/bundle/nsis/MyTermin_<VERSION>_x64-setup.exe.sig`

---

### Langkah 3: Update Manifest Auto-Updater (`latest.json`)
Perbarui file `latest.json` di root proyek dengan data rilis terbaru:
1. **`version`**: Versi baru (contoh `"0.2.6"`).
2. **`notes`**: Catatan rilis ringkas.
3. **`pub_date`**: Timestamp ISO 8601 UTC saat ini (contoh `"2026-09-25T10:00:00.000Z"`).
4. **`signature`**: Isi string signature dari file `.sig` yang digenerate oleh Tauri.
5. **`url`**: URL download asset GitHub Release:
   `https://github.com/harian12/MyTermin/releases/download/v<VERSION>/MyTermin_<VERSION>_x64-setup.exe`

Contoh format `latest.json`:
```json
{
  "version": "0.2.6",
  "notes": "Release v0.2.6 - Deskripsi update dan perbaikan.",
  "pub_date": "2026-09-25T10:00:00.000Z",
  "platforms": {
    "windows-x86_64": {
      "signature": "<ISI_SIGNATURE_DARI_FILE_SIG>",
      "url": "https://github.com/harian12/MyTermin/releases/download/v0.2.6/MyTermin_0.2.6_x64-setup.exe"
    },
    "windows-x86_64-nsis": {
      "signature": "<ISI_SIGNATURE_DARI_FILE_SIG>",
      "url": "https://github.com/harian12/MyTermin/releases/download/v0.2.6/MyTermin_0.2.6_x64-setup.exe"
    }
  }
}
```

---

### Langkah 4: Git Commit & Push Code Changes
Commit perubahan versi dan manifest updater ke Git:
```powershell
git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock latest.json
git commit -m "chore(release): bump version to v<VERSION>"
git push origin main
```

---

### Langkah 5: Pembuatan & Push Git Tag
Buat Git Tag berformat `v<VERSION>` (menggunakan awalan huruf `v`):
```powershell
git tag -a v<VERSION> -m "Release v<VERSION>"
git push origin v<VERSION>
```

---

### Langkah 6: Upload Release Asset ke GitHub Releases
Buat GitHub Release pada tag `v<VERSION>` dan upload berkas berikut:
1. `MyTermin_<VERSION>_x64-setup.exe`
2. `MyTermin_<VERSION>_x64-setup.exe.sig`
3. `MyTermin_<VERSION>_x64_en-US.msi` (opsional)
4. `latest.json`

---

### Langkah 7: Pembersihan Folder Build Output (`src-tauri/target`)
Setelah semua aset rilis sukses terunggah ke GitHub Releases, folder build `target` wajib dihapus untuk menghemat ruang penyimpanan (menghemat beberapa GB):
```powershell
Remove-Item -Recurse -Force src-tauri/target
```
*Atau gunakan:*
```powershell
cargo clean --manifest-path src-tauri/Cargo.toml
```

---

## ⚠️ CHECKLIST SEBELUM & SESUDAH MERILIS
- [ ] Versi di `package.json`, `src-tauri/tauri.conf.json`, dan `src-tauri/Cargo.toml` sudah identik.
- [ ] Build sukses tanpa error kompilasi.
- [ ] Signature installer sudah diekstrak ke `latest.json`.
- [ ] URL download di `latest.json` mengarah tepat ke tag rilis `v<VERSION>`.
- [ ] Commit dan tag Git sudah di-push ke remote repository.
- [ ] Release dan aset terunggah di GitHub Releases.
- [ ] Folder `src-tauri/target` sudah dihapus/dibersihkan.

---

## 🛡️ ATURAN WAJIB ANTI-FREEZE, SPEK RENDAH, & INTEGRITAS KODE

Setiap perubahan kode pada backend Rust (`src-tauri/`) maupun frontend Nuxt/Vue (`app/`) **WAJIB** mematuhi aturan berikut agar aplikasi tidak mengalami freeze / **Not Responding** di Windows maupun kehabisan memori/GPU di komputer berspesifikasi rendah:

### A. Backend Rust (`src-tauri/`)
1. **Dilarang Menjalankan I/O, Clipboard, atau Subproses Secara Sinkron di `#[tauri::command]`**:
   - Semua command yang melakukan eksekusi subproses (`git`, `gh`, `glab`, `wsl.exe`, `netstat`, `taskkill`, `explorer`, `cmd`), akses filesystem (`std::fs::*`, `Path::exists()`, `read_dir`), pembacaan/penulisan clipboard (`arboard`, `clipboard_win`), atau refresh `sysinfo` **WAJIB** menggunakan `async fn` dengan `run_blocking(...)` (`tokio::task::spawn_blocking`).
   - Command sinkron hanya diizinkan untuk operasi memori/channel mikro berurutan ketat yang tidak memblokir (mis. `write_pty`, `resize_pty`, `set_pty_cwd`, `is_blank_startup`, `window_*`).
2. **Dilarang Menahan Mutex Saat Operasi Lambat**:
   - Jangan pernah memanggil `Command::output()`, `taskkill`, network call, atau sleep saat masih memegang lock `sessions.lock()` atau `sys.lock()`. Keluarkan data dari `Mutex`, `drop` guard-nya terlebih dahulu, baru jalankan proses kill/I/O.
3. **Subproses Non-Interaktif & Tanpa Kedipan Console di Windows**:
   - Semua subproses di Windows **WAJIB** memakai `.creation_flags(0x08000000)` (`CREATE_NO_WINDOW`), termasuk `cmd /C start`.
   - Semua perintah `git` **WAJIB** dibuat lewat `new_git_cmd()` agar otomatis membawa `GIT_TERMINAL_PROMPT=0` dan `GCM_INTERACTIVE=never`, serta flag `--no-edit` pada `pull`/`merge`/`revert`/`cherry-pick`/`commit --amend`.
   - Perintah `git status` harus menyertakan `-c core.quotepath=false` agar file non-ASCII tidak ter-escape oktal.
4. **Startup Ringan & Backpressure PTY**:
   - `PtyManager::new()` dilarang melakukan `System::new_all()` + `refresh_all()` di main thread; gunakan `System::new()`.
   - Tugas Windows Shell COM (seperti JumpList `ICustomDestinationList`) harus berjalan di background thread dengan `CoUninitialize()`, bukan memblokir `main()` sebelum window tampil.
   - Stream output PTY ke frontend wajib memakai bounded channel (`crossbeam_channel::bounded`) dengan coalescing/batching agar burst output cepat tidak membanjiri IPC WebView2.
5. **Keamanan Path, Symlink, & UTF-8 String Slicing**:
   - Penjelajahan direktori rekursif (`list_all_files`, `search_in_files`, `replace_in_files`, `copy_dir_all`) wajib melewati `ft.is_symlink()` untuk mencegah infinite loop junction/symlink Windows.
   - Operasi tulis/hapus dari path relatif (`git_discard`, temp file) wajib menolak komponen `ParentDir` (`..`) dan mencabut atribut `readonly` sebelum menghapus.
   - Guard subfolder di Windows (`rename_path`, `copy_path`) **DILARANG** memakai `Path::starts_with` langsung karena bersifat case-sensitive pada nama folder Windows; wajib gunakan `is_same_or_subpath()` (normalisasi slash + case-insensitive + boundary `/`).
   - Pencarian/penggantian teks case-insensitive di Rust **DILARANG** mengiris `&content[..]` memakai byte offset dari `content.to_lowercase()`. Gunakan ASCII fast-path atau pemetaan indeks `char_indices()`.

### B. Frontend Nuxt / Vue / Monaco / xterm (`app/`)
1. **Batasi Konteks WebGL & GPU di Spek Rendah**:
   - `WebglAddon` pada `TerminalPane.vue` **HANYA** boleh dimuat ketika tab sedang tampil di layar (`isTabActive === true`). Ketika tab disembunyikan/dipindah ke background, `webglAddon.dispose()` wajib dijalankan agar tidak melampaui batas ~8–16 konteks WebGL WebView2.
2. **State, Timer, & Watcher Singleton di Composable (`use*.ts`)**:
   - Timer (`debounce`, `throttle`, `lastReloadTime`), cache, dan `watch(...)` global di dalam composable `use*` **WAJIB** dideklarasikan di **module-level** atau di-guard agar tidak diduplikasi N kali oleh setiap komponen yang memanggil composable tersebut.
   - State lintas komponen (seperti `editorCursorPos`) wajib memakai `useState(...)`, bukan `ref(...)` lokal di dalam fungsi composable.
3. **Hindari Event Storm & Kebocoran Listener/Resource**:
   - Listener global `window.addEventListener('focus', ...)` hanya boleh didaftarkan satu kali di `app.vue` — dilarang mendaftarkan ulang `refreshGitStatus()` atau `reloadOpenFilesFromDisk()` di komponen anak pada event `focus`.
   - Setiap `window.addEventListener` wajib memakai referensi fungsi bernama dan dicabut di `onBeforeUnmount` (dilarang inline arrow function).
   - Semua `setTimeout` / `setInterval` / `requestAnimationFrame` di komponen wajib dibersihkan di `onBeforeUnmount`.
   - `ResizeObserver` untuk Monaco Editor/DiffEditor wajib di-throttle dengan `requestAnimationFrame`.
   - `AudioContext` wajib memakai singleton `getSharedAudioContext()` (dilarang `new AudioContext()` per bunyi).
4. **Perbandingan Path Windows Case-Insensitive & Performa Editor**:
   - Semua pencocokan prefix path root Windows (`startsWith`) wajib menormalisasi slash (`/`), menghapus trailing slash, menggunakan `.toLowerCase()`, dan mengecek boundary segmen (`path === root || path.startsWith(root + '/')`) agar `D:\app` tidak cocok dengan `D:\app2` dan perbedaan huruf kapital drive (`C:\` vs `c:\`) tidak memutus Git badge, breadcrumb, filter history, maupun update tab saat rename.
   - Jangan menjalankan `computeLineDiff` sinkron di computed properti saat mengetik jika hunks dari `MonacoDiffEditor` sudah tersedia.
   - Filter/skip parsing berat (`trackOutput` ANSI regex, `registerLinkProvider` pada baris >2000 karakter, `resolveFileImports` pada aset non-TS) bila tidak diperlukan.
