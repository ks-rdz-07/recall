#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Recall Desktop: tray app that discovers Claude Code sessions and drives the Recall CLI.
mod core;
mod store;

use core::{default_recall_path, parse_head, project_name, projects_dir, Persist};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{image::Image, AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_notification::NotificationExt;

const IDLE_MS: i64 = 120_000;
const POLL: Duration = Duration::from_secs(3);

struct Entry {
    mtime: i64,
    /// (sessionId, project); None until the first lines carry both.
    meta: Option<(String, String)>,
    /// Appeared after startup and still needs a decision.
    fresh: bool,
}

#[derive(Clone, Serialize)]
struct Popup {
    path: String,
    project: String,
}

#[derive(Default)]
struct Core {
    persist: Persist,
    files: HashMap<PathBuf, Entry>,
    started: i64,
    first_scan: bool,
    paused: bool,
    /// Transcript paths waiting for the idle window.
    queued: HashSet<String>,
    running: HashSet<String>,
    popups: VecDeque<Popup>,
    current: Option<Popup>,
    popup_seq: u32,
    menu_sig: String,
}

type Shared = Arc<Mutex<Core>>;

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn mtime_ms(p: &Path) -> Option<i64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    Some(m.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

/// Transcripts live at projects/<folder>/<session>.jsonl (shortcut: deeper subagent files are ignored).
fn scan() -> Vec<(PathBuf, i64)> {
    let mut out = vec![];
    let Ok(dirs) = std::fs::read_dir(projects_dir()) else { return out };
    for d in dirs.flatten() {
        if d.file_name().to_string_lossy().contains("observer-sessions") || !d.path().is_dir() {
            continue;
        }
        let Ok(files) = std::fs::read_dir(d.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().is_some_and(|e| e == "jsonl") {
                if let Some(m) = mtime_ms(&p) {
                    out.push((p, m));
                }
            }
        }
    }
    out
}

fn read_meta(p: &Path) -> Option<(String, String)> {
    let f = std::fs::File::open(p).ok()?;
    let (id, cwd) = parse_head(std::io::BufReader::new(f))?;
    Some((id, project_name(&cwd)))
}

// ---------- CLI ----------

fn recall_path(c: &Core) -> Option<PathBuf> {
    c.persist.recall_path.clone().filter(|s| !s.trim().is_empty()).map(PathBuf::from).or_else(default_recall_path)
}

/// Runs `node recall.mjs <args>`; returns (ok, last output line).
fn run_cli(script: Option<PathBuf>, args: &[&str]) -> (bool, String) {
    let Some(script) = script.filter(|p| p.is_file()) else {
        return (false, "recall.mjs not found; set its path in Settings".into());
    };
    let mut cmd = Command::new("node");
    cmd.arg(&script).args(args);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000); // CREATE_NO_WINDOW
    match cmd.output() {
        Err(e) => (false, format!("could not start node: {e}")),
        Ok(o) => {
            let last = |b: &[u8]| String::from_utf8_lossy(b).lines().rev().map(str::trim).find(|l| !l.is_empty()).map(String::from);
            let (out, err) = (last(&o.stdout), last(&o.stderr));
            let ok = o.status.success();
            let line = if ok { out.or(err) } else { err.or(out) };
            (ok, line.unwrap_or_else(|| if ok { "done".into() } else { format!("exit {}", o.status) }))
        }
    }
}

fn log(msg: &str) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(core::recall_home().join("desktop.log")) {
        let _ = writeln!(f, "{} {msg}", now_ms());
    }
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

fn changed(app: &AppHandle) {
    let _ = tauri::Emitter::emit(app, "recall-changed", ());
}

/// Runs a CLI call off-thread and notifies the result.
fn cli_async(app: &AppHandle, shared: &Shared, title: String, args: Vec<String>, on_ok: impl FnOnce(&mut Core) + Send + 'static) {
    let (app, shared) = (app.clone(), shared.clone());
    std::thread::spawn(move || {
        let script = recall_path(&shared.lock().unwrap());
        let a: Vec<&str> = args.iter().map(String::as_str).collect();
        let (ok, line) = run_cli(script, &a);
        log(&format!("{title}: ok={ok} {line}"));
        if ok {
            on_ok(&mut shared.lock().unwrap());
        }
        notify(&app, &if ok { title } else { format!("{title} failed") }, &line);
        changed(&app);
    });
}

fn record_now(app: &AppHandle, shared: &Shared, path: &str) {
    {
        let mut c = shared.lock().unwrap();
        c.queued.remove(path);
        if !c.running.insert(path.to_string()) {
            return;
        }
    }
    let (app, shared, path) = (app.clone(), shared.clone(), path.to_string());
    std::thread::spawn(move || {
        let (script, project) = {
            let c = shared.lock().unwrap();
            (recall_path(&c), c.files.get(Path::new(&path)).and_then(|e| e.meta.as_ref()).map_or("session".into(), |m| m.1.clone()))
        };
        let (ok, line) = run_cli(script, &["record", &path]);
        log(&format!("record {path}: ok={ok} {line}"));
        {
            let mut c = shared.lock().unwrap();
            c.running.remove(&path);
            if ok {
                c.persist.recorded.push(path);
                c.persist.save();
            }
        }
        notify(&app, &if ok { format!("Recorded {project}") } else { format!("Recording {project} failed") }, &line);
        changed(&app);
    });
}

// ---------- discovery ----------

fn tick(app: &AppHandle, shared: &Shared) {
    let mut to_record = vec![];
    {
        let mut guard = shared.lock().unwrap();
        let c = &mut *guard;
        if !c.paused {
            for (p, m) in scan() {
                let first = c.first_scan;
                let started = c.started;
                let e = c.files.entry(p.clone()).or_insert(Entry { mtime: m, meta: None, fresh: !first && m >= started });
                e.mtime = m;
                if e.meta.is_none() {
                    e.meta = read_meta(&p);
                }
                if let (true, Some((_, project))) = (e.fresh, e.meta.clone()) {
                    e.fresh = false;
                    let path = p.to_string_lossy().to_string();
                    if c.persist.recorded.contains(&path) || c.persist.dismissed.contains(&path) {
                        continue;
                    }
                    log(&format!("new session {path} project={project}"));
                    match c.persist.projects.get(&project).map(String::as_str) {
                        Some("always") => {
                            c.queued.insert(path);
                        }
                        Some("never") => {}
                        _ => c.popups.push_back(Popup { path, project }),
                    }
                }
            }
            c.first_scan = true;
        }
        let now = now_ms();
        for p in &c.queued {
            if c.files.get(Path::new(p)).is_none_or(|e| now - e.mtime >= IDLE_MS) {
                to_record.push(p.clone());
            }
        }
    }
    for p in to_record {
        record_now(app, shared, &p);
    }
    show_next_popup(app, shared);
    refresh_tray(app, shared);
}

fn show_next_popup(app: &AppHandle, shared: &Shared) {
    let (popup, label) = {
        let mut c = shared.lock().unwrap();
        if c.current.is_some() {
            return;
        }
        let Some(p) = c.popups.pop_front() else { return };
        c.current = Some(p.clone());
        c.popup_seq += 1;
        (p, format!("popup-{}", c.popup_seq))
    };
    let _ = popup;
    let (w, h) = (400.0, 200.0);
    let mut b = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("popup.html".into()))
        .title("Recall")
        .inner_size(w, h)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false);
    if let Ok(Some(m)) = app.primary_monitor() {
        let s = m.scale_factor();
        let wa = m.work_area();
        let x = f64::from(wa.position.x) / s + f64::from(wa.size.width) / s - w - 8.0;
        let y = f64::from(wa.position.y) / s + f64::from(wa.size.height) / s - h - 8.0;
        b = b.position(x, y);
    }
    if let Err(e) = b.build() {
        log(&format!("popup failed: {e}"));
        shared.lock().unwrap().current = None;
    }
}

// ---------- commands ----------

#[tauri::command]
fn popup_info(shared: State<Shared>) -> Option<Popup> {
    shared.lock().unwrap().current.clone()
}

#[tauri::command]
fn popup_action(app: AppHandle, shared: State<Shared>, action: String) {
    let shared: Shared = shared.inner().clone();
    let Some(p) = shared.lock().unwrap().current.take() else { return };
    for (l, w) in app.webview_windows() {
        if l.starts_with("popup-") {
            let _ = w.destroy();
        }
    }
    {
        let mut c = shared.lock().unwrap();
        let mark = |c: &mut Core, v: Option<&str>| {
            if let Some(v) = v {
                c.persist.projects.insert(p.project.clone(), v.into());
            }
            c.persist.save();
        };
        match action.as_str() {
            "record" => {
                c.queued.insert(p.path.clone());
            }
            "always" => {
                mark(&mut c, Some("always"));
                c.queued.insert(p.path.clone());
            }
            "never" => mark(&mut c, Some("never")),
            _ => {
                c.persist.dismissed.push(p.path.clone());
                mark(&mut c, None);
            }
        }
    }
    let cli = match action.as_str() {
        "always" => Some(("on", "Recording on")),
        "never" => Some(("off", "Recording off")),
        _ => None,
    };
    if let Some((verb, title)) = cli {
        cli_async(&app, &shared, format!("{title} for {}", p.project), vec![verb.into(), "--project".into(), p.project.clone()], |_| {});
    }
    changed(&app);
    show_next_popup(&app, &shared);
}

#[tauri::command]
fn list_projects() -> Vec<store::ProjectRow> {
    store::projects()
}

#[tauri::command]
fn timeline(project: Option<String>, since: Option<i64>, limit: Option<usize>, query: Option<String>) -> Result<Vec<store::SessionRow>, String> {
    store::timeline(project, since, limit, query)
}

#[derive(Serialize)]
struct Discovered {
    path: String,
    id: String,
    project: String,
    mtime: i64,
    status: &'static str,
}

#[tauri::command]
fn list_discovered(shared: State<Shared>, all: bool) -> Vec<Discovered> {
    let known = store::known_sessions();
    let c = shared.lock().unwrap();
    let mut v: Vec<Discovered> = c
        .files
        .iter()
        .filter_map(|(p, e)| {
            let (id, project) = e.meta.clone()?;
            let path = p.to_string_lossy().to_string();
            let done = c.persist.recorded.contains(&path) || known.contains(&id);
            let status = if c.running.contains(&path) {
                "recording"
            } else if c.queued.contains(&path) {
                "queued"
            } else if done {
                "recorded"
            } else {
                "new"
            };
            (all || !done).then_some(Discovered { path, id, project, mtime: e.mtime, status })
        })
        .collect();
    v.sort_by_key(|d| std::cmp::Reverse(d.mtime));
    v.truncate(50);
    v
}

#[tauri::command]
fn record_session(app: AppHandle, shared: State<Shared>, path: String) {
    record_now(&app, shared.inner(), &path);
    changed(&app);
}

#[derive(Serialize)]
struct Settings {
    path: String,
    default: String,
    exists: bool,
    home: String,
}

#[tauri::command]
fn get_settings(shared: State<Shared>) -> Settings {
    let c = shared.lock().unwrap();
    let eff = recall_path(&c);
    Settings {
        path: c.persist.recall_path.clone().unwrap_or_default(),
        default: default_recall_path().map(|p| p.display().to_string()).unwrap_or_default(),
        exists: eff.as_ref().is_some_and(|p| p.is_file()),
        home: core::recall_home().display().to_string(),
    }
}

#[tauri::command]
fn set_recall_path(shared: State<Shared>, path: String) {
    let mut c = shared.lock().unwrap();
    let t = path.trim().trim_matches('"');
    c.persist.recall_path = (!t.is_empty()).then(|| t.to_string());
    c.persist.save();
}

// ---------- windows and tray ----------

fn open_window(app: &AppHandle, label: &str, page: &str, title: &str, w: f64, h: f64) {
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title(title)
        .inner_size(w, h)
        .min_inner_size(640.0, 420.0)
        .build();
}

fn open_main(app: &AppHandle) {
    open_window(app, "main", "index.html", "Recall", 1180.0, 760.0);
}

fn open_url(url: &str) {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", "start", "", url]);
        std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = Command::new("xdg-open");
    #[cfg(not(windows))]
    cmd.arg(url);
    let _ = cmd.spawn();
}

fn build_menu(app: &AppHandle, shared: &Shared) -> tauri::Result<Menu<tauri::Wry>> {
    let c = shared.lock().unwrap();
    let mut recent: Vec<(&PathBuf, &Entry)> = c.files.iter().filter(|(_, e)| e.meta.is_some()).collect();
    recent.sort_by_key(|(_, e)| std::cmp::Reverse(e.mtime));
    let mut sub = SubmenuBuilder::new(app, "Recent sessions");
    if recent.is_empty() {
        sub = sub.item(&MenuItemBuilder::with_id("none", "No sessions found").enabled(false).build(app)?);
    }
    for (p, e) in recent.into_iter().take(10) {
        let (id, project) = e.meta.clone().unwrap_or_default();
        let ps = p.to_string_lossy().to_string();
        let mark = if c.persist.recorded.contains(&ps) { "recorded" } else { "Record now" };
        let label = format!("{project} ({}) - {mark}", id.chars().take(8).collect::<String>());
        sub = sub.item(&MenuItemBuilder::with_id(format!("rec:{ps}"), label).build(app)?);
    }
    MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id("open", "Open Recall").build(app)?)
        .item(&sub.build()?)
        .item(&MenuItemBuilder::with_id("viewer", "Open viewer").build(app)?)
        .separator()
        .item(&CheckMenuItemBuilder::with_id("pause", "Pause discovery").checked(c.paused).build(app)?)
        .item(&MenuItemBuilder::with_id("settings", "Settings").build(app)?)
        .separator()
        .item(&MenuItemBuilder::with_id("quit", "Quit").build(app)?)
        .build()
}

/// Rebuilds the tray menu only when what it shows has changed.
fn refresh_tray(app: &AppHandle, shared: &Shared) {
    let sig = {
        let c = shared.lock().unwrap();
        let mut s: Vec<String> = c.files.iter().filter(|(_, e)| e.meta.is_some()).map(|(p, e)| format!("{}{}", p.display(), e.mtime)).collect();
        s.sort();
        format!("{}|{}|{}", c.paused, c.persist.recorded.len(), s.join(","))
    };
    {
        let mut c = shared.lock().unwrap();
        if c.menu_sig == sig {
            return;
        }
        c.menu_sig = sig;
    }
    // Menus must be built on the main thread.
    let (a, sh) = (app.clone(), shared.clone());
    let _ = app.run_on_main_thread(move || {
        if let (Some(t), Ok(m)) = (a.tray_by_id("main"), build_menu(&a, &sh)) {
            let _ = t.set_menu(Some(m));
        }
    });
}

fn on_menu(app: &AppHandle, shared: &Shared, id: &str) {
    match id {
        "open" => open_main(app),
        "viewer" => open_url(&core::viewer_url()),
        "settings" => open_window(app, "settings", "settings.html", "Recall settings", 560.0, 380.0),
        "pause" => {
            let mut c = shared.lock().unwrap();
            c.paused = !c.paused;
            c.menu_sig.clear();
        }
        "quit" => app.exit(0),
        _ => {
            if let Some(p) = id.strip_prefix("rec:") {
                record_now(app, shared, p);
            }
        }
    }
    if matches!(id, "pause") {
        refresh_tray(app, shared);
    }
}

fn main() {
    let shared: Shared = Arc::new(Mutex::new(Core {
        persist: Persist::load(),
        started: now_ms(),
        ..Core::default()
    }));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(shared.clone())
        .invoke_handler(tauri::generate_handler![
            popup_info, popup_action, list_projects, timeline, list_discovered, record_session, get_settings, set_recall_path
        ])
        .setup({
            let shared = shared.clone();
            move |app| {
                let handle = app.handle().clone();
                tick(&handle, &shared); // baseline scan so existing files never trigger a popup
                let menu = build_menu(&handle, &shared)?;
                let s2 = shared.clone();
                TrayIconBuilder::with_id("main")
                    .icon(Image::from_bytes(include_bytes!("../icons/32x32.png"))?)
                    .tooltip("Recall")
                    .menu(&menu)
                    .on_menu_event(move |app, ev| on_menu(app, &s2, ev.id.as_ref()))
                    .build(app)?;
                open_main(&handle);
                std::thread::spawn(move || loop {
                    std::thread::sleep(POLL);
                    tick(&handle, &shared);
                });
                Ok(())
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Recall Desktop");
    app.run(|_, ev| {
        // Closing every window keeps the tray app alive.
        if let RunEvent::ExitRequested { api, code: None, .. } = ev {
            api.prevent_exit();
        }
    });
}
