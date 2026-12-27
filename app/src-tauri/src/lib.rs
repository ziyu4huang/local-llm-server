//! Local LLM Server — macOS app shell around the llama-srvd daemon.
//!
//! The webview never talks to the network itself (strict CSP): every status poll and every control
//! goes through a Rust command here, and every *privileged* step (installing/unloading launchd
//! agents, writing under ~/.local/opt, ~/.config, ~/Library/LaunchAgents) additionally requires an
//! explicit `authorize: true` that the UI can only produce from its confirmation dialog.

use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use serde::Serialize;
use tauri::{AppHandle, Manager};

const DAEMON_LABEL: &str = "local.llama-srvd";
const CANARY_LABEL: &str = "local.llama-canary";
const GUI_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

type R<T> = Result<T, String>;
fn err(e: impl std::fmt::Display) -> String { e.to_string() }

// ---------- tiny HTTP/1.1 client for the daemon's loopback control port ----------

fn http_json(port: u16, method: &str, path: &str, body: Option<&serde_json::Value>) -> R<serde_json::Value> {
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("daemon not reachable on 127.0.0.1:{port}: {e}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(900))).map_err(err)?; // reload awaits model restarts
    stream.set_write_timeout(Some(Duration::from_secs(10))).map_err(err)?;
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n{}Content-Length: {}\r\n\r\n{}",
        if body.is_some() { "Content-Type: application/json\r\n" } else { "" },
        payload.len(),
        payload
    );
    stream.write_all(req.as_bytes()).map_err(err)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(err)?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("malformed HTTP response")?;
    let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let value = if body.trim().is_empty() { serde_json::Value::Null } else { serde_json::from_str(body).map_err(|e| format!("non-JSON body ({status}): {e}"))? };
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}: {}", value.as_object().and_then(|o| o.get("error")).map(|e| e.to_string()).unwrap_or_else(|| body.chars().take(200).collect())));
    }
    Ok(value)
}

fn home() -> R<PathBuf> { dirs::home_dir().ok_or_else(|| "cannot resolve the home directory".to_string()) }
fn control_port(fallback: Option<u16>) -> u16 {
    if let Some(p) = fallback { return p; }
    let conf = home().map(|h| h.join(".config/llama-srvd/server.conf")).ok();
    conf.and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| t.lines().find(|l| l.starts_with("CONTROL_PORT=")).map(|l| l[13..].trim().to_string()))
        .and_then(|v| v.split('#').next().unwrap_or("").trim().parse().ok())
        .unwrap_or(1237)
}
/// Where the app copies the server files; `LLS_SERVER_DIR` overrides it (tests, dry runs).
fn server_dir() -> R<PathBuf> { Ok(std::env::var_os("LLS_SERVER_DIR").map(PathBuf::from).unwrap_or_else(|| home().map(|h| h.join(".local/opt/local-llm-server")).unwrap_or_default())) }
fn log_dir() -> R<PathBuf> { Ok(home()?.join("Library/Logs/llama-srvd")) }
fn launch_agents() -> R<PathBuf> { Ok(home()?.join("Library/LaunchAgents")) }
fn uid() -> String { Command::new("/usr/bin/id").arg("-u").output().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_else(|_| "501".into()) }
fn gui_env(cmd: &mut Command) {
    let mut path = format!("{GUI_PATH}");
    if let Ok(h) = home() { path = format!("{}/.local/bin:{}", h.display(), path); }
    cmd.env("PATH", path);
}
fn find_bin(names: &[&str]) -> Option<String> {
    for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
        for n in names { let p = Path::new(dir).join(n); if p.exists() { return Some(p.to_string_lossy().to_string()); } }
    }
    None
}
fn exec(cmd: &mut Command, cwd: Option<&Path>) -> R<String> {
    gui_env(cmd);
    if let Some(c) = cwd { cmd.current_dir(c); }
    let out = cmd.output().map_err(|e| format!("{}: {e}", cmd.get_program().to_string_lossy()))?;
    let mut s = String::new();
    s.push_str(&String::from_utf8_lossy(&out.stdout));
    let e = String::from_utf8_lossy(&out.stderr);
    if !e.trim().is_empty() { s.push_str(&e); }
    if !out.status.success() { return Err(format!("exit {}: {}", out.status, s.trim_end())); }
    Ok(s.trim_end().to_string())
}
fn require(authorize: bool, what: &str) -> R<()> { if authorize { Ok(()) } else { Err(format!("{what}: explicit authorization required (authorize=true)")) } }
fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?; let ty = entry.file_type()?; let to = dst.join(entry.file_name());
        if ty.is_dir() { copy_tree(&entry.path(), &to)?; } else { fs::copy(entry.path(), &to)?; }
    }
    Ok(())
}
fn resource_dir(app: &AppHandle) -> R<PathBuf> { app.path().resource_dir().map_err(err) }
fn tail(path: &Path, lines: usize) -> R<String> {
    let text = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let v: Vec<&str> = text.lines().collect();
    Ok(v[v.len().saturating_sub(lines)..].join("\n"))
}
fn loaded(label: &str) -> bool { Command::new("launchctl").args(["print", &format!("gui/{}/{}", uid(), label)]).output().map(|o| o.status.success()).unwrap_or(false) }

// ---------- commands (read-only) ----------

#[tauri::command]
fn status(port: Option<u16>) -> R<serde_json::Value> { http_json(control_port(port), "GET", "/status", None) }

#[derive(Serialize)]
struct Prereqs { node: Option<String>, llama_server: Option<String>, daemon_installed: bool, daemon_loaded: bool, canary_installed: bool, quarantine: bool, server_dir: bool, server_dir_path: String, app_path: String, log_dir: String, server_dir_src: String }

fn app_bundle() -> Option<PathBuf> {
    let mut p = std::env::current_exe().ok()?;
    while let Some(parent) = p.parent() { if p.extension().map(|e| e == "app").unwrap_or(false) { return Some(p); } p = parent.to_path_buf(); }
    None
}

#[tauri::command]
fn prereqs(app: AppHandle) -> R<Prereqs> {
    prereqs_inner(&resource_dir(&app)?)
}

fn prereqs_inner(src: &Path) -> R<Prereqs> {
    let node = find_bin(&["node"]).and_then(|p| Command::new(&p).arg("--version").output().ok().map(|o| format!("{} ({p})", String::from_utf8_lossy(&o.stdout).trim())));
    let llama_server = find_bin(&["llama-server"]);
    let sd = server_dir()?;
    let agents = launch_agents()?;
    let quarantined = app_bundle().map(|b| Command::new("/usr/bin/xattr").arg("-p").arg("com.apple.quarantine").arg(&b).output().map(|o| o.status.success()).unwrap_or(false)).unwrap_or(false);
    Ok(Prereqs {
        node, llama_server,
        daemon_installed: agents.join(format!("{DAEMON_LABEL}.plist")).exists(), daemon_loaded: loaded(DAEMON_LABEL),
        canary_installed: agents.join(format!("{CANARY_LABEL}.plist")).exists(),
        quarantine: quarantined, server_dir: sd.join("srvd/srvd.mjs").exists(), server_dir_path: sd.to_string_lossy().to_string(),
        app_path: app_bundle().map(|b| b.to_string_lossy().to_string()).unwrap_or_default(), log_dir: log_dir()?.to_string_lossy().to_string(),
        server_dir_src: src.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn tail_log(name: String, lines: Option<usize>) -> R<String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-') { return Err("bad log name".into()); }
    tail(&log_dir()?.join(name), lines.unwrap_or(60))
}

// ---------- commands: control (the daemon's own API; nothing privileged) ----------

#[tauri::command]
fn control(port: Option<u16>, action: String, model: Option<String>, pinned: Option<bool>) -> R<serde_json::Value> {
    let (path, body) = match action.as_str() {
        "start" => ("/start", model.map(|m| serde_json::json!({ "model": m }))),
        "stop" => ("/stop", None),
        "wake" => ("/wake", model.map(|m| serde_json::json!({ "model": m }))),
        "load" => ("/load", Some(serde_json::json!({ "model": model.ok_or("load needs a model")? }))),
        "unload" => ("/unload", Some(serde_json::json!({ "model": model.ok_or("unload needs a model")? }))),
        "pin" => ("/pin", Some(serde_json::json!({ "pinned": pinned.unwrap_or(true) }))),
        "reload" => ("/reload", None),
        other => return Err(format!("unknown action {other}")),
    };
    http_json(control_port(port), "POST", path, body.as_ref())
}

// ---------- commands: privileged (explicit authorization) ----------

#[tauri::command]
fn install_server(app: AppHandle, authorize: bool) -> R<String> {
    require(authorize, "install_server")?;
    install_server_inner(&resource_dir(&app)?)
}

fn install_server_inner(src: &Path) -> R<String> {
    let dst = server_dir()?;
    find_bin(&["node"]).ok_or("node not found: install it first (brew install node)")?;
    for part in ["srvd", "bin", "bench", "config", "runtime"] { copy_tree(&src.join(part), &dst.join(part)).map_err(|e| format!("copy {part}: {e}"))?; }
    if !dst.join("ledger/baseline").exists() { let _ = copy_tree(&src.join("ledger/baseline"), &dst.join("ledger/baseline")); }
    let node = find_bin(&["node"]).unwrap();
    let mut out = format!("server files -> {}\n", dst.display());
    out.push_str(&exec(Command::new("/bin/bash").arg("bin/install.sh").env("NODE_BIN", node), Some(&dst))?);
    Ok(out)
}

/// Copy the bundled server files only (what `install_server` does before `bin/install.sh`); for `--dry-run`.
fn stage_server(src: &Path) -> R<String> {
    let dst = server_dir()?;
    for part in ["srvd", "bin", "bench", "config", "runtime"] { copy_tree(&src.join(part), &dst.join(part)).map_err(|e| format!("copy {part}: {e}"))?; }
    if !dst.join("ledger/baseline").exists() { let _ = copy_tree(&src.join("ledger/baseline"), &dst.join("ledger/baseline")); }
    Ok(format!("server files -> {} (dry run: bin/install.sh NOT run; the launchd agent is unchanged)", dst.display()))
}

#[tauri::command]
fn remove_server(authorize: bool) -> R<String> {
    require(authorize, "remove_server")?;
    let mut cmd = Command::new("launchctl"); gui_env(&mut cmd);
    let _ = cmd.args(["bootout", &format!("gui/{}/{}", uid(), DAEMON_LABEL)]).output();
    let plist = launch_agents()?.join(format!("{DAEMON_LABEL}.plist"));
    let existed = plist.exists(); if existed { fs::remove_file(&plist).map_err(err)?; }
    Ok(format!("{DAEMON_LABEL}: {} (config and weights left in place)", if existed { "unloaded and removed" } else { "was not installed" }))
}

#[tauri::command]
fn install_canary(authorize: bool, hour: Option<u8>, minute: Option<u8>) -> R<String> {
    require(authorize, "install_canary")?;
    let sd = server_dir()?; let node = find_bin(&["node"]).ok_or("node not found")?;
    exec(Command::new(node).arg(sd.join("bench/bench.mjs")).arg("canary").arg("--schedule").arg("--hour").arg(hour.unwrap_or(4).to_string()).arg("--minute").arg(minute.unwrap_or(30).to_string()).env("LLAMA_LEDGER_DIR", sd.join("ledger")), Some(&sd))
}

#[tauri::command]
fn remove_canary(authorize: bool) -> R<String> {
    require(authorize, "remove_canary")?;
    let sd = server_dir()?; let node = find_bin(&["node"]).ok_or("node not found")?;
    exec(Command::new(node).arg(sd.join("bench/bench.mjs")).arg("canary").arg("--unschedule"), Some(&sd))
}

#[tauri::command]
fn run_doctor(authorize: bool) -> R<String> {
    require(authorize, "run_doctor")?;
    let sd = server_dir()?;
    if !sd.join("bin/llama-srvd").exists() { return Err(format!("server files are not installed yet ({} has no bin/llama-srvd) — use 'Install / upgrade server' first", sd.display())); }
    exec(Command::new(sd.join("bin/llama-srvd")).arg("doctor"), Some(&sd))
}

// ---------- entry ----------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // `--cli <cmd> [--authorize]`: the same command functions without a window, for scripting and tests.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|a| a == "--cli").unwrap_or(false) {
        let authorize = args.iter().any(|a| a == "--authorize");
        let dry = args.iter().any(|a| a == "--dry-run");
        let src = app_bundle().map(|b| b.join("Contents/Resources")).unwrap_or_else(|| PathBuf::from("."));
        let out: R<String> = match args.get(1).map(String::as_str) {
            Some("status") => http_json(control_port(None), "GET", "/status", None).map(|v| serde_json::to_string_pretty(&v).unwrap_or_default()),
            Some("prereqs") => prereqs_inner(&src).map(|p| serde_json::to_string_pretty(&p).unwrap_or_default()),
            Some("doctor") => run_doctor(authorize),
            Some("install") if dry => require(authorize, "install (dry run)").and_then(|_| stage_server(&src)),
            Some("install") => install_server_inner(&src),
            Some("remove") => remove_server(authorize),
            Some("tail-log") => tail_log("daemon.log".into(), Some(60)),
            other => Err(format!("usage: --cli status|prereqs|doctor|install [--dry-run]|remove|tail-log [--authorize] (got {other:?})")),
        };
        match out { Ok(s) => { println!("{s}"); } Err(e) => { eprintln!("{e}"); std::process::exit(1); } }
        return;
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![status, prereqs, tail_log, control, install_server, remove_server, install_canary, remove_canary, run_doctor])
        .run(tauri::generate_context!())
        .expect("error while running the Local LLM Server app");
}
