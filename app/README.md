# Local LLM Server — macOS app

A small Tauri v2 app (modelled on `jmcomic-downloader`) that wraps the llama-srvd daemon: live status
and per-model control, the canary signal, and a **Setup** panel whose privileged steps each need your
explicit authorization in a confirmation dialog.

## Install (from a DMG release)

1. Download `Local LLM Server_<version>_aarch64.dmg` from the repo's Releases, open it, drag
   **Local LLM Server.app** to `/Applications`.
2. The app is **ad-hoc signed, not notarized**. macOS keeps the download's quarantine attribute and
   refuses to open it until you authorize it explicitly — either
   **right-click the app → Open → Open** (once), or in a terminal:

   ```bash
   xattr -dr com.apple.quarantine "/Applications/Local LLM Server.app"
   ```

   The app's Setup panel shows a banner when it still carries the quarantine flag, with this command
   filled in.
3. Prerequisites (the app checks and lists them): **Node.js ≥ 22** (`brew install node`) and
   **llama.cpp** (`brew install llama.cpp`) on `/opt/homebrew/bin` or `/usr/local/bin`. Model weights
   live outside the app in `~/Models/local-llm-server/` (see the main README).
4. In **Setup**, click **Install / upgrade server** and confirm. That copies the bundled server files
   (`srvd/`, `bin/`, `bench/`, `config/`, `runtime/`) to `~/.local/opt/local-llm-server/`, installs
   the launchd agent `local.llama-srvd` (starts now), installs `~/.config/llama-srvd/{server.conf,
   registry.toml}` if absent, and links `~/.local/bin/llama-srvd`. Edit `registry.toml` to point at
   your weights, then **Reload**.
5. Optional: **Schedule daily canary** installs `local.llama-canary` (04:30; ~2 min; skips itself while
   the daemon is busy; a regression shows as a red banner in the app and ⚠️ in the menu bar app).

Every privileged button shows the exact command first and runs nothing until you choose
**Authorize and run**. Without that, the Rust commands return `explicit authorization required`.
Removing the server (`Remove server`) unloads the agent and deletes its plist; config and weights stay.

> If you develop on the repo itself, keep the launchd agent pointed at your checkout (`bin/install.sh`
> from the repo). Installing from the app re-points the agent at the frozen copy under `~/.local/opt`.

## What it does not do

- No direct network access from the webview (strict CSP): every poll/control goes through Rust
  commands to `127.0.0.1:<CONTROL_PORT>`.
- No model downloads, no benchmarking UI (use the CLI / MCP server for the tuning loop).

## Development

```bash
cd app && pnpm install
pnpm tauri dev          # app with hot reload (needs the daemon on 1237)
pnpm tauri build        # app + dmg under app/src-tauri/target/release/bundle/
```

The binary also has a CLI mode for scripting and tests — same command functions, no window:

```bash
"…/Local LLM Server.app/Contents/MacOS/local-llm-server-app" --cli status|prereqs|doctor|tail-log
"…/local-llm-server-app" --cli install --dry-run --authorize   # copies the server files only
LLS_SERVER_DIR=/tmp/x … --cli install --dry-run --authorize     # into another directory
```

Toolchain notes: `app/src-tauri/rust-toolchain.toml` pins rustc 1.100 (the latest Tauri crates need
≥ 1.97); the JS plugin packages must match the Rust crates' major.minor (`pnpm tauri build` checks);
resource paths in `tauri.conf.json` are relative to `app/src-tauri/`, `frontendDist` too.
