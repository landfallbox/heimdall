use crate::atomic_fs::write_json_pretty_atomic;
use crate::config::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const INBOX_FILE_NAME: &str = "inbox-sessions.json";
pub const MAX_INBOX_ITEMS: usize = 100;
const MAX_TRANSCRIPT_TAIL_BYTES: u64 = 24 * 1024;
const MAX_SUMMARY_CHARS: usize = 90;
const DEFAULT_SUMMARY: &str = "会话已完成，点击查看";
const DEFAULT_PROJECT: &str = "未知项目";

/// A single AI agent session completion entry waiting to be opened.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionItem {
    pub id: String,
    /// One of: "copilot", "antigravity", "codex", or custom lowercase tag.
    pub source: String,
    pub session_id: String,
    pub cwd: String,
    pub project: String,
    pub branch: Option<String>,
    pub summary: String,
    pub transcript_path: Option<String>,
    pub turn_count: u32,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Incoming normalized event payload from local Hook HTTP server or test trigger.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct IncomingEvent {
    #[serde(default)]
    pub source: String,
    #[serde(default, alias = "sessionId")]
    pub session_id: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, alias = "transcriptPath")]
    pub transcript_path: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedInbox {
    #[serde(default)]
    items: Vec<SessionItem>,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Normalize source string to lowercase known tag.
pub fn normalize_source(raw: &str) -> String {
    let s = raw.trim().to_lowercase();
    if s.contains("copilot") || s.contains("vscode") {
        "copilot".to_owned()
    } else if s.contains("antigravity") || s == "agy" || s.contains("gemini") {
        "antigravity".to_owned()
    } else if s.contains("codex") {
        "codex".to_owned()
    } else if s.is_empty() {
        "custom".to_owned()
    } else {
        s
    }
}

/// Derive a short display project name from a working directory path.
pub fn project_name_from_cwd(cwd: &str) -> String {
    let trimmed = cwd.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return DEFAULT_PROJECT.to_owned();
    }
    // Split on both Windows and POSIX separators so cross-platform paths work uniformly.
    trimmed
        .rsplit(['/', '\\'])
        .find(|part| !part.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| trimmed.to_owned())
}

/// Read current git branch name from `.git/HEAD` without spawning a git subprocess.
/// Supports both regular repositories and git worktrees (`.git` file with `gitdir:`).
pub fn detect_git_branch(cwd: &str) -> Option<String> {
    if cwd.trim().is_empty() {
        return None;
    }
    let mut cur = PathBuf::from(cwd.trim());
    for _ in 0..8 {
        let dot_git = cur.join(".git");
        if dot_git.is_dir() {
            return parse_head_file(&dot_git.join("HEAD"));
        } else if dot_git.is_file() {
            let content = fs::read_to_string(&dot_git).ok()?;
            let gitdir = content.lines().find_map(|l| l.strip_prefix("gitdir:"))?;
            let gitdir_trimmed = gitdir.trim();
            let head_path = if Path::new(gitdir_trimmed).is_absolute() {
                PathBuf::from(gitdir_trimmed).join("HEAD")
            } else {
                cur.join(gitdir_trimmed).join("HEAD")
            };
            return parse_head_file(&head_path);
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn parse_head_file(head_path: &Path) -> Option<String> {
    let head = fs::read_to_string(head_path).ok()?;
    let trimmed = head.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        let branch = branch.trim();
        if branch.is_empty() {
            None
        } else {
            Some(branch.to_owned())
        }
    } else if trimmed.len() >= 7 {
        Some(trimmed[..7].to_owned())
    } else {
        None
    }
}

/// Compute a stable cross-language deduplication ID using SHA-256.
pub fn session_key(source: &str, session_id: &str, cwd: &str, fallback_ts: u64) -> String {
    let trimmed_sid = session_id.trim();
    let trimmed_cwd = cwd.trim().to_lowercase();
    let raw = if !trimmed_sid.is_empty() {
        format!("{source}|sid:{trimmed_sid}")
    } else if !trimmed_cwd.is_empty() {
        format!("{source}|cwd:{trimmed_cwd}")
    } else {
        format!("{source}|ts:{fallback_ts}")
    };
    let digest = sha256_hex(raw.as_bytes());
    format!("{source}-{}", &digest[..12])
}

/// Truncate text cleanly on UTF-8 char boundaries for single-line preview.
pub fn clean_summary(raw: &str) -> String {
    let single = raw
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !line.starts_with("```"))
        .unwrap_or("");
    let cleaned = single
        .trim_start_matches(['#', '-', '*', '>', '`', ' '])
        .trim();
    if cleaned.chars().count() > MAX_SUMMARY_CHARS {
        let mut s: String = cleaned.chars().take(MAX_SUMMARY_CHARS).collect();
        s.push('…');
        s
    } else {
        cleaned.to_owned()
    }
}

/// Flexibly parse normalized events AND raw Stop/notify payloads from:
/// - VS Code / GitHub Copilot Agent (`sessionId`, `cwd`, `transcript_path`)
/// - Antigravity (`conversationId`, `workspacePaths`/`cwd`, `transcriptPath`)
/// - OpenAI Codex CLI (`thread-id`, `cwd`, `last-assistant-message`)
pub fn parse_hook_payload(raw_json: &str, source_hint: &str) -> IncomingEvent {
    let val: Value = match serde_json::from_str(raw_json) {
        Ok(v) => v,
        Err(_) => {
            return IncomingEvent {
                source: source_hint.to_owned(),
                ..Default::default()
            };
        }
    };

    let str_field = |keys: &[&str]| -> String {
        for key in keys {
            if let Some(s) = val.get(*key).and_then(Value::as_str) {
                let t = s.trim();
                if !t.is_empty() {
                    return t.to_owned();
                }
            }
        }
        String::new()
    };

    let source = {
        let s = str_field(&["source"]);
        if !s.is_empty() {
            s
        } else if !source_hint.trim().is_empty() {
            source_hint.trim().to_owned()
        } else if val.get("conversationId").is_some() || val.get("transcriptPath").is_some() {
            "antigravity".to_owned()
        } else if val.get("thread-id").is_some() || val.get("last-assistant-message").is_some() {
            "codex".to_owned()
        } else {
            "copilot".to_owned()
        }
    };

    let session_id = str_field(&["session_id", "sessionId", "conversationId", "thread-id"]);

    let cwd = {
        let direct = str_field(&["cwd", "workspace", "workspacePath"]);
        if !direct.is_empty() {
            direct
        } else if let Some(first) = val
            .get("workspacePaths")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(Value::as_str)
        {
            first.trim().to_owned()
        } else {
            String::new()
        }
    };

    let transcript_path = {
        let p = str_field(&["transcript_path", "transcriptPath"]);
        if p.is_empty() { None } else { Some(p) }
    };

    let summary = {
        let direct = str_field(&["summary", "last-assistant-message", "message", "title"]);
        if !direct.is_empty() {
            direct
        } else if let Some(tp) = transcript_path.as_deref() {
            extract_summary_from_transcript(tp).unwrap_or_default()
        } else {
            String::new()
        }
    };

    IncomingEvent {
        source,
        session_id,
        cwd,
        summary,
        transcript_path,
    }
}

/// Best-effort extraction of the last assistant text from the tail of a JSON/JSONL transcript.
pub fn extract_summary_from_transcript(path: &str) -> Option<String> {
    let p = Path::new(path);
    if !p.is_file() {
        return None;
    }
    let mut file = File::open(p).ok()?;
    let len = file.metadata().ok()?.len();
    if len > MAX_TRANSCRIPT_TAIL_BYTES {
        file.seek(SeekFrom::Start(len - MAX_TRANSCRIPT_TAIL_BYTES))
            .ok()?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);

    for line in text.lines().rev() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            let role = v
                .get("role")
                .or_else(|| v.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            // Antigravity transcript.jsonl records assistant turns as type="PLANNER_RESPONSE" (source="MODEL")
            // without a "role" field, while tool output rows use type="GENERIC" (also source="MODEL").
            let is_assistant_reply = role.contains("assistant")
                || role.contains("model")
                || role == "planner_response";
            if is_assistant_reply {
                for key in ["content", "text", "message"] {
                    if let Some(s) = v.get(key).and_then(Value::as_str) {
                        let t = s.trim();
                        if !t.is_empty() {
                            return Some(t.to_owned());
                        }
                    }
                }
            }
        }
    }
    None
}

/// Apply an event to a FIFO queue in place and return the upserted item.
pub fn upsert_session_item(
    items: &mut Vec<SessionItem>,
    event: IncomingEvent,
    ts: u64,
) -> SessionItem {
    let source = normalize_source(&event.source);
    let session_id = event.session_id.trim().to_owned();
    let cwd = event.cwd.trim().to_owned();
    let id = session_key(&source, &session_id, &cwd, ts);
    let summary = clean_summary(&event.summary);
    let branch = detect_git_branch(&cwd);
    let project = project_name_from_cwd(&cwd);

    let item = if let Some(existing) = items.iter_mut().find(|i| i.id == id) {
        existing.updated_at = ts;
        existing.turn_count = existing.turn_count.saturating_add(1);
        if !cwd.is_empty() {
            existing.cwd = cwd;
            existing.project = project;
        }
        if branch.is_some() {
            existing.branch = branch;
        }
        if !summary.is_empty() {
            existing.summary = summary;
        }
        if event.transcript_path.is_some() {
            existing.transcript_path = event.transcript_path;
        }
        existing.clone()
    } else {
        let new_item = SessionItem {
            id,
            source,
            session_id,
            cwd,
            project,
            branch,
            summary: if summary.is_empty() {
                DEFAULT_SUMMARY.to_owned()
            } else {
                summary
            },
            transcript_path: event.transcript_path,
            turn_count: 1,
            created_at: ts,
            updated_at: ts,
        };
        items.push(new_item.clone());
        new_item
    };

    // Keep FIFO order bounded so disk/UI never bloat.
    if items.len() > MAX_INBOX_ITEMS {
        let drain = items.len() - MAX_INBOX_ITEMS;
        items.drain(0..drain);
    }
    item
}

/// Thread-safe, atomic JSON-file backed FIFO queue of pending AI session completions.
pub struct SessionStore {
    path: PathBuf,
    items: Mutex<Vec<SessionItem>>,
}

impl SessionStore {
    pub fn new(data_dir: &Path) -> Self {
        Self::at_path(data_dir.join(INBOX_FILE_NAME))
    }

    pub fn at_path(path: PathBuf) -> Self {
        let mut items: Vec<SessionItem> = fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<PersistedInbox>(&text).ok())
            .map(|persisted| persisted.items)
            .unwrap_or_default();
        items.sort_by_key(|i| i.created_at);
        if items.len() > MAX_INBOX_ITEMS {
            let drain = items.len() - MAX_INBOX_ITEMS;
            items.drain(0..drain);
        }
        Self {
            path,
            items: Mutex::new(items),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn list(&self) -> Vec<SessionItem> {
        self.items
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    pub fn upsert(&self, event: IncomingEvent) -> Result<SessionItem, String> {
        self.upsert_at(event, now_secs())
    }

    pub fn upsert_at(&self, event: IncomingEvent, ts: u64) -> Result<SessionItem, String> {
        let mut guard = self
            .items
            .lock()
            .map_err(|_| "Inbox store lock poisoned.".to_owned())?;
        let item = upsert_session_item(&mut guard, event, ts);
        self.persist_locked(&guard)?;
        Ok(item)
    }

    pub fn remove(&self, id: &str) -> Result<Option<SessionItem>, String> {
        let mut guard = self
            .items
            .lock()
            .map_err(|_| "Inbox store lock poisoned.".to_owned())?;
        let Some(pos) = guard.iter().position(|item| item.id == id) else {
            return Ok(None);
        };
        let removed = guard.remove(pos);
        self.persist_locked(&guard)?;
        Ok(Some(removed))
    }

    pub fn clear(&self) -> Result<(), String> {
        let mut guard = self
            .items
            .lock()
            .map_err(|_| "Inbox store lock poisoned.".to_owned())?;
        guard.clear();
        self.persist_locked(&guard)
    }

    fn persist_locked(&self, items: &[SessionItem]) -> Result<(), String> {
        let payload = json!({ "items": items });
        write_json_pretty_atomic(&self.path, &payload, false).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "heimdall-inbox-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn fifo_keeps_oldest_first_and_updates_in_place() {
        let mut items = Vec::new();
        let a = upsert_session_item(
            &mut items,
            IncomingEvent {
                source: "copilot".into(),
                session_id: "s1".into(),
                cwd: r"C:\repo\alpha".into(),
                summary: "first turn".into(),
                transcript_path: None,
            },
            10,
        );
        let b = upsert_session_item(
            &mut items,
            IncomingEvent {
                source: "antigravity".into(),
                session_id: "s2".into(),
                cwd: r"C:\repo\beta".into(),
                summary: "other".into(),
                transcript_path: None,
            },
            20,
        );
        let a2 = upsert_session_item(
            &mut items,
            IncomingEvent {
                source: "VS Code Copilot".into(),
                session_id: "s1".into(),
                cwd: r"C:\repo\alpha".into(),
                summary: "second turn".into(),
                transcript_path: None,
            },
            30,
        );
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, a.id);
        assert_eq!(items[1].id, b.id);
        assert_eq!(a2.turn_count, 2);
        assert_eq!(a2.summary, "second turn");
        assert_eq!(a2.created_at, 10);
        assert_eq!(a2.updated_at, 30);
    }

    #[test]
    fn deduplicates_by_lowercase_cwd_when_session_id_missing() {
        let mut items = Vec::new();
        upsert_session_item(
            &mut items,
            IncomingEvent {
                source: "codex".into(),
                session_id: "".into(),
                cwd: r"D:\Work\App".into(),
                summary: "one".into(),
                transcript_path: None,
            },
            10,
        );
        let second = upsert_session_item(
            &mut items,
            IncomingEvent {
                source: "codex".into(),
                session_id: "   ".into(),
                cwd: r"d:\work\app".into(),
                summary: "two".into(),
                transcript_path: None,
            },
            20,
        );
        assert_eq!(items.len(), 1);
        assert_eq!(second.turn_count, 2);
        assert_eq!(second.summary, "two");
    }

    #[test]
    fn enforces_max_100_fifo_cap() {
        let mut items = Vec::new();
        for i in 0..105u64 {
            upsert_session_item(
                &mut items,
                IncomingEvent {
                    source: "codex".into(),
                    session_id: format!("s-{i}"),
                    cwd: "/repo/demo".into(),
                    summary: format!("msg {i}"),
                    transcript_path: None,
                },
                i,
            );
        }
        assert_eq!(items.len(), MAX_INBOX_ITEMS);
        assert_eq!(items[0].session_id, "s-5");
        assert_eq!(items[99].session_id, "s-104");
    }

    #[test]
    fn project_name_handles_windows_and_posix_paths() {
        assert_eq!(project_name_from_cwd(r"C:\work\heimdall\"), "heimdall");
        assert_eq!(project_name_from_cwd("/home/u/proj/"), "proj");
        assert_eq!(project_name_from_cwd(""), "未知项目");
    }

    #[test]
    fn clean_summary_skips_code_fence_and_truncates() {
        assert_eq!(clean_summary("```js\nhello\n```"), "hello");
        assert_eq!(clean_summary("  \n## 完成重构"), "完成重构");
        let long = "字".repeat(120);
        let cleaned = clean_summary(&long);
        assert!(cleaned.ends_with('…'));
        assert_eq!(cleaned.chars().count(), MAX_SUMMARY_CHARS + 1);
    }

    #[test]
    fn detects_git_branch_for_repo_and_worktree() {
        let dir = temp_dir("git-branch");
        let repo = dir.join("repo");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::write(
            repo.join(".git").join("HEAD"),
            "ref: refs/heads/feat/inbox\n",
        )
        .unwrap();
        assert_eq!(
            detect_git_branch(repo.to_str().unwrap()).as_deref(),
            Some("feat/inbox")
        );

        let wt = dir.join("wt");
        let wt_gitdir = dir.join("wt-git");
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&wt_gitdir).unwrap();
        fs::write(wt_gitdir.join("HEAD"), "1234567890abcdef\n").unwrap();
        fs::write(
            wt.join(".git"),
            format!("gitdir: {}\n", wt_gitdir.display()),
        )
        .unwrap();
        assert_eq!(
            detect_git_branch(wt.to_str().unwrap()).as_deref(),
            Some("1234567")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_all_three_agent_payloads_and_transcript_tail() {
        let dir = temp_dir("payloads");
        let transcript = dir.join("t.jsonl");
        let mut content = "x".repeat(30_000);
        content.push('\n');
        content.push_str(r#"{"role":"user","content":"hi"}"#);
        content.push('\n');
        content.push_str(r#"{"role":"assistant","content":"Done fixing tests"}"#);
        fs::write(&transcript, content).unwrap();

        let codex = parse_hook_payload(
            r#"{"type":"agent-turn-complete","thread-id":"t-123","cwd":"C:\\repo\\demo","last-assistant-message":"Refactored parser"}"#,
            "",
        );
        assert_eq!(codex.source, "codex");
        assert_eq!(codex.session_id, "t-123");
        assert_eq!(codex.summary, "Refactored parser");

        let agy_raw = format!(
            r#"{{"conversationId":"c-9","workspacePaths":["D:\\work\\app"],"transcriptPath":"{}"}}"#,
            transcript.to_string_lossy().replace('\\', "\\\\")
        );
        let agy = parse_hook_payload(&agy_raw, "");
        assert_eq!(agy.source, "antigravity");
        assert_eq!(agy.session_id, "c-9");
        assert_eq!(agy.cwd, r"D:\work\app");
        assert_eq!(agy.summary, "Done fixing tests");

        let copilot = parse_hook_payload(
            r#"{"sessionId":"vs-1","cwd":"C:\\work\\heimdall","hookEventName":"Stop"}"#,
            "copilot",
        );
        assert_eq!(copilot.source, "copilot");
        assert_eq!(copilot.session_id, "vs-1");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_antigravity_planner_response_and_skips_generic_tool_output() {
        let dir = temp_dir("agy-transcript");
        let transcript = dir.join("transcript.jsonl");
        let content = [
            r#"{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"fix bug"}"#,
            r#"{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Fixed the Antigravity hook path","thinking":"..."}"#,
            r#"{"step_index":3,"source":"MODEL","type":"GENERIC","content":"command exited with code 0"}"#,
            r#"{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","tool_calls":[{"name":"run_command"}]}"#,
        ]
        .join("\n");
        fs::write(&transcript, content).unwrap();

        assert_eq!(
            extract_summary_from_transcript(transcript.to_str().unwrap()).as_deref(),
            Some("Fixed the Antigravity hook path")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_persists_atomically_and_reloads() {
        let dir = temp_dir("store");
        let store = SessionStore::new(&dir);
        let item = store
            .upsert_at(
                IncomingEvent {
                    source: "copilot".into(),
                    session_id: "abc".into(),
                    cwd: r"D:\work\demo".into(),
                    summary: "Ready".into(),
                    transcript_path: None,
                },
                100,
            )
            .unwrap();
        assert_eq!(store.list().len(), 1);

        let reloaded = SessionStore::new(&dir);
        assert_eq!(reloaded.list(), vec![item.clone()]);
        assert_eq!(reloaded.remove(&item.id).unwrap(), Some(item));
        assert!(reloaded.list().is_empty());

        reloaded
            .upsert_at(
                IncomingEvent {
                    source: "codex".into(),
                    session_id: "x".into(),
                    cwd: "/tmp/x".into(),
                    summary: "hi".into(),
                    transcript_path: None,
                },
                200,
            )
            .unwrap();
        reloaded.clear().unwrap();
        assert!(reloaded.list().is_empty());

        let _ = fs::remove_dir_all(&dir);
    }
}
