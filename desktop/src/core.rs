//! Pure helpers: transcript parsing, project naming, persisted app state.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::BufRead;
use std::path::PathBuf;

/// `~/.recall` (or `RECALL_HOME`).
pub fn recall_home() -> PathBuf {
    if let Some(h) = std::env::var_os("RECALL_HOME").filter(|v| !v.is_empty()) {
        return h.into();
    }
    home_dir().join(".recall")
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects`.
pub fn projects_dir() -> PathBuf {
    let base = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|v| !v.is_empty())
        .map_or_else(|| home_dir().join(".claude"), PathBuf::from);
    base.join("projects")
}

/// Folder name of a working directory; handles both `\` and `/` separators.
pub fn project_name(cwd: &str) -> String {
    cwd.rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .unwrap_or("unknown")
        .to_string()
}

/// `(sessionId, cwd)` from the first line carrying both. Looks at the first 200 lines only.
pub fn parse_head(r: impl BufRead) -> Option<(String, String)> {
    for line in r.lines().take(200) {
        let Ok(line) = line else { return None };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let get = |k: &str| v.get(k).and_then(|x| x.as_str()).filter(|s| !s.is_empty());
        if let (Some(id), Some(cwd)) = (get("sessionId"), get("cwd")) {
            return Some((id.to_string(), cwd.to_string()));
        }
    }
    None
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct Persist {
    pub recall_path: Option<String>,
    /// project -> "always" | "never"
    pub projects: HashMap<String, String>,
    pub recorded: Vec<String>,
    pub dismissed: Vec<String>,
}

impl Persist {
    fn file() -> PathBuf {
        recall_home().join("desktop.json")
    }
    pub fn load() -> Self {
        std::fs::read_to_string(Self::file())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }
    pub fn save(&self) {
        let _ = std::fs::create_dir_all(recall_home());
        if let Ok(s) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(Self::file(), s);
        }
    }
}

/// Viewer address from `viewerPort` in the CLI's `settings.json` (default 7777).
pub fn viewer_url() -> String {
    viewer_url_from(&std::fs::read_to_string(recall_home().join("settings.json")).unwrap_or_default())
}

pub fn viewer_url_from(settings: &str) -> String {
    let port = serde_json::from_str::<serde_json::Value>(settings)
        .ok()
        .and_then(|v| match &v["viewerPort"] {
            serde_json::Value::Number(n) => n.as_u64(),
            serde_json::Value::String(s) => s.trim().parse().ok(),
            _ => None,
        })
        .filter(|p| (1..=65535).contains(p))
        .unwrap_or(7777);
    format!("http://localhost:{port}")
}

/// Default recall.mjs: `$CLAUDE_PLUGIN_ROOT`, else `plugin/scripts/recall.mjs` in an ancestor of the executable.
pub fn default_recall_path() -> Option<PathBuf> {
    let rel = ["plugin", "scripts", "recall.mjs"];
    let mut cands = vec![];
    if let Some(r) = std::env::var_os("CLAUDE_PLUGIN_ROOT") {
        cands.push(PathBuf::from(r).join("scripts").join("recall.mjs"));
    }
    if let Ok(exe) = std::env::current_exe() {
        cands.extend(exe.ancestors().skip(1).map(|a| rel.iter().fold(a.to_path_buf(), |p, s| p.join(s))));
    }
    cands.into_iter().find(|p| p.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn first_line_with_both_fields() {
        let t = "not json\n{\"type\":\"summary\"}\n{\"sessionId\":\"s1\"}\n{\"sessionId\":\"abc-1\",\"cwd\":\"C:\\\\Users\\\\dev\\\\shop-api\",\"x\":1}\n{\"sessionId\":\"zzz\",\"cwd\":\"/other\"}\n";
        assert_eq!(
            parse_head(Cursor::new(t)),
            Some(("abc-1".into(), "C:\\Users\\dev\\shop-api".into()))
        );
        assert_eq!(parse_head(Cursor::new("{\"cwd\":\"/a\"}\n")), None);
    }

    #[test]
    fn project_names() {
        assert_eq!(project_name("C:\\Users\\dev\\shop-api"), "shop-api");
        assert_eq!(project_name("C:\\Users\\dev\\shop-api\\"), "shop-api");
        assert_eq!(project_name("/home/dev/mobile-app/"), "mobile-app");
        assert_eq!(project_name("/"), "unknown");
        assert_eq!(project_name(""), "unknown");
    }

    #[test]
    fn viewer_port_from_settings() {
        assert_eq!(viewer_url_from(r#"{"viewerPort":8080}"#), "http://localhost:8080");
        assert_eq!(viewer_url_from(r#"{"viewerPort":"9000"}"#), "http://localhost:9000");
        assert_eq!(viewer_url_from(r#"{"viewerPort":0}"#), "http://localhost:7777");
        assert_eq!(viewer_url_from(r#"{"viewerPort":70000}"#), "http://localhost:7777");
        assert_eq!(viewer_url_from(r#"{"other":1}"#), "http://localhost:7777");
        assert_eq!(viewer_url_from("not json"), "http://localhost:7777");
        assert_eq!(viewer_url_from(""), "http://localhost:7777");
    }
}
