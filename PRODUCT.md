# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developer teams and open-source users on Windows who want a lightweight alternative to running VS Code alongside Windows Terminal. They work across multiple projects simultaneously and juggle parallel terminals, quick code edits, Git operations, and AI CLI tools in one place.

## Product Purpose

MyTermin unifies a multi-terminal workspace, Monaco code editor, Git source control, project search, task runner, and AI CLI runner into a single fast desktop workspace for Windows. Success means developers can switch projects, run parallel shells, inspect and edit code, and handle Git workflows quickly without lag, freezes, or heavy resource overhead.

## Positioning

Combines a multi-terminal grid (Single, 2-Split Horizontal/Vertical, 4-Grid with sliding viewport), an integrated Monaco code editor, full Git workflow (stage/commit/branch/stash/tag/graph/actions), and an AI CLI Runner (OpenCode, Claude Code, Codex, custom) inside one lightweight, responsive Windows desktop app—without the bloat of a full IDE suite.

## Operating Context

- Desktop Windows 10/11 (64-bit) development environment via Tauri v2 (Rust `portable-pty` + WebView2) and Nuxt 4.
- Shells supported: PowerShell 5.1/7, Git Bash, and installed WSL distros (with automatic `/mnt/<drive>` drag-and-drop path conversion).
- Multi-workstation workflow with isolated folder contexts, persisted sessions, window state restoration, and per-project config (`.mytermin/project.json`).
- Daily developer tools: Git/GitHub/GitLab, Prettier, `package.json`/`Makefile`/`justfile` tasks, local dev servers and ports, and AI coding CLIs.

## Capabilities and Constraints

- **Confirmed capabilities**: Multi-workstation tabs, dynamic terminal grid layouts, WebGL-backed xterm.js terminals with ligatures fallback, Monaco editor with Prettier formatting and side-by-side Git diff, project file explorer with live Git status, Quick File Picker (`Ctrl+P`), Global Search & Replace (`Ctrl+Shift+F`), Unified Search (`Ctrl+Shift+U`), Task Runner, Shell Integration badges, Notification Rules, AI CLI Runner (`Ctrl+Shift+I`), Port Manager with process-tree kill, Theme Editor, Diagnostics/Logs, custom keybinding recorder, and auto-updater via GitHub Releases.
- **Technical constraints (binding)**:
  - Windows-first desktop app; must stay simple, fast to open, and anti-freeze ("Not Responding" prevention) on low-spec hardware.
  - New features must not add startup or memory bloat (no blocking main-thread I/O, bounded PTY backpressure, WebGL contexts limited to active tabs, singleton timers/watchers).
  - Non-interactive subprocesses (`CREATE_NO_WINDOW`, `GIT_TERMINAL_PROMPT=0`), symlink-safe traversal, and case-insensitive Windows path matching.
- **Open/undecided facts**: None currently blocking; platform packaging outside Windows (macOS/Linux) is not established.

## Brand Commitments

- Name: **MyTermin**
- Repository & release channel: `https://github.com/harian12/MyTermin`
- UI language currently uses a mix of concise Indonesian and standard English developer terms.

## Evidence on Hand

- Working v0.2.31 codebase in `app/` (Nuxt 4/Vue 3) and `src-tauri/` (Rust/Tauri v2).
- Feature documentation in `README.md` and release/engineering rules in `AGENTS.md`.
- No public testimonials, pricing, or marketing benchmarks are stored in the repository (do not fabricate).

## Product Principles

1. **Simple and fast to open**: Startup must stay lightweight; avoid heavy initialization or unnecessary background work before the workspace is usable.
2. **Low overhead, zero freeze**: Every new feature must justify its memory, CPU, and GPU cost so the app remains responsive on low-spec Windows machines.
3. **One cohesive workspace**: Keep terminals, quick code editing, Git, search, tasks, and AI CLIs together with fast keyboard navigation instead of forcing constant app-switching.
4. **Preserve developer flow**: Keep sessions, open files, and per-project context isolated per workstation and safely restored across restarts.

## Accessibility & Inclusion

- Keyboard-first workflows with a customizable shortcut recorder, conflict detection, and a built-in cheatsheet (`F1` / `Ctrl+/`).
- No formal compliance standard (e.g., WCAG certification) is currently mandated in the repository.
