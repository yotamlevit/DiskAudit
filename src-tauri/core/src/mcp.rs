// Model Context Protocol server: lets a local AI agent (Claude Code, Codex,
// Cursor, …) scan a folder and ask questions about the result.
//
// Transport is stdio: one JSON-RPC 2.0 message per line on stdin, one per
// line on stdout. The app binary runs this instead of the window when it is
// started with `--mcp` (see src-tauri/src/main.rs), so there is nothing extra
// to install.
//
// The server is as read-only as the app. Every tool only reads the scan
// store (or, for `find_duplicates`, file contents — read-only). There is NO
// tool that deletes, moves, writes or runs anything, and none may be added:
// an agent that decides to delete something does it with its own tools, under
// its own permission prompts.

use crate::export::{self, format_bytes, format_count, one_line};
use crate::platform::{self, ScanPolicy};
use crate::reclaim;
use crate::scanner::{self, ScanShared, SearchQuery};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

/// Protocol revisions this server can speak, newest first.
const PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "DiskAudit answers \"where did the disk space go?\". \
Call `scan` on a folder first, then explore with `folder`, `list_folder`, `search`, \
`file_types` and `cleanup_candidates`. Sizes are space actually used on disk. \
Every tool is read-only: DiskAudit never deletes, moves or changes anything. \
A scan can only count what it is allowed to read: when `scan` reports unreadable \
locations, say so, do not guess what is in them, and pass on its instructions for \
granting access — the user has to do that, you cannot. \
`cleanup_candidates` are rule-based hints, not verdicts — before deleting anything \
with your own tools, tell the user exactly what and why, and get their agreement.";

pub struct Server {
    scan: Option<Arc<ScanShared>>,
    next_scan_id: u64,
}

impl Default for Server {
    fn default() -> Self {
        Self::new()
    }
}

/// Serve until stdin closes.
pub fn serve<R: BufRead, W: Write>(input: R, mut output: W) -> std::io::Result<()> {
    let mut server = Server::new();
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(reply) = server.handle_line(&line) {
            writeln!(output, "{reply}")?;
            output.flush()?;
        }
    }
    Ok(())
}

fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn tool_def(
    name: &str,
    title: &str,
    description: &str,
    properties: Value,
    required: &[&str],
) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false
        },
        "annotations": { "readOnlyHint": true, "destructiveHint": false, "openWorldHint": false }
    })
}

fn tools() -> Value {
    json!([
        tool_def(
            "scan",
            "Scan a folder",
            "Scan a folder and everything inside it, replacing any earlier scan. Returns totals and the \
             largest items. Read-only. Large folders take a while (roughly a minute per million files); \
             scan the most specific folder that answers the question.",
            json!({ "path": { "type": "string", "description": "Folder to scan. Absolute, or starting with ~ for the home folder." } }),
            &["path"],
        ),
        tool_def(
            "folder",
            "Show what takes the space in a folder",
            "Outline of a folder from the current scan: its largest contents as an indented tree with sizes \
             and shares. Small items are grouped into counted lines; call again on a subfolder to go deeper.",
            json!({
                "path": { "type": "string", "description": "Folder inside the scan. Defaults to the scanned folder." },
                "depth": { "type": "integer", "minimum": 1, "maximum": 8, "description": "Levels to show (default 3)." },
                "max_entries": { "type": "integer", "minimum": 10, "maximum": 2000, "description": "Approximate number of lines (default 150)." }
            }),
            &[],
        ),
        tool_def(
            "list_folder",
            "List everything directly inside a folder",
            "Complete listing of one folder's direct children, largest first, in pages. Use it when `folder` \
             grouped items you need to see individually.",
            json!({
                "path": { "type": "string", "description": "Folder inside the scan." },
                "offset": { "type": "integer", "minimum": 0, "description": "Items to skip (default 0)." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Items to return (default 100)." }
            }),
            &["path"],
        ),
        tool_def(
            "search",
            "Find files and folders by name, type or size",
            "Search the current scan by name fragment, file extension, category and/or minimum size. \
             Results are the largest matches first.",
            json!({
                "text": { "type": "string", "description": "Case-insensitive fragment of the name." },
                "extension": { "type": "string", "description": "File extension without the dot, e.g. mp4." },
                "category": { "type": "string", "enum": ["image", "video", "code", "archive", "audio", "document", "data", "binary", "other", "noext"] },
                "min_size_mb": { "type": "number", "minimum": 0, "description": "Only items at least this large, in megabytes." },
                "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Results to return (default 50)." }
            }),
            &[],
        ),
        tool_def(
            "file_types",
            "Break the scan down by file type",
            "Totals per category and per file extension for the whole scan, plus the largest individual files.",
            json!({}),
            &[],
        ),
        tool_def(
            "unreadable_locations",
            "Show what the scan could not read, and how to fix it",
            "Every location the current scan was not allowed to read, why (privacy protection the user \
             can lift, or files owned by the system or another account), and the exact steps for the \
             user to grant access. Also reconciles the scan's total with how full the disk really is.",
            json!({}),
            &[],
        ),
        tool_def(
            "cleanup_candidates",
            "List what could plausibly be freed, and why",
            "Rule-based findings in the current scan: caches, build output, trash, old installers, stale \
             large files, and duplicates if `find_duplicates` has run. Each says whether it regenerates \
             or is gone for good. These are hints to check with the user, not instructions to delete.",
            json!({ "path": { "type": "string", "description": "Only findings inside this folder (default: the whole scan)." } }),
            &[],
        ),
        tool_def(
            "find_duplicates",
            "Find identical files",
            "Look for byte-identical files in the current scan by hashing candidates (same size first, \
             then content). Reads file contents, read-only, and can take minutes on large scans. \
             Results then appear in `cleanup_candidates`.",
            json!({}),
            &[],
        )
    ])
}

/// The app that started this server, as far as the environment says. On
/// macOS that is the app whose privacy permissions apply to the scan.
fn launcher_hint() -> Option<String> {
    let term = std::env::var("TERM_PROGRAM").ok().filter(|s| !s.is_empty());
    let name = match term.as_deref() {
        Some("Apple_Terminal") => Some("Terminal".to_string()),
        Some("iTerm.app") => Some("iTerm".to_string()),
        Some("vscode") => {
            Some("Visual Studio Code (or the editor built on it that you are using)".to_string())
        }
        Some("WarpTerminal") => Some("Warp".to_string()),
        Some("ghostty") => Some("Ghostty".to_string()),
        Some(other) => Some(other.trim_end_matches(".app").to_string()),
        None => None,
    };
    name.or_else(|| {
        std::env::var("__CFBundleIdentifier")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|id| format!("the app with the identifier {id}"))
    })
}

/// What the scan could not read, why, what the user can do about it, and how
/// the scan's total compares with the disk. Empty when there is nothing to
/// say. This exists so an agent reports facts instead of guessing at a gap.
fn access_report(shared: &ScanShared, cap: usize) -> String {
    use platform::Denied;
    let (places, total_errors) = scanner::collect_unreadable(shared, cap);
    let scanned = scanner::root_totals(shared).size;
    let disk = platform::disk_usage(&shared.root);
    let mut out = String::new();

    if let Some(d) = disk {
        out.push_str(&format!(
            "DISK: {} total, {} free.",
            format_bytes(d.total),
            format_bytes(d.free)
        ));
        if let Some(used) = d.used {
            let gap = used.saturating_sub(scanned);
            out.push_str(&format!(
                " {} is in use on this disk; the scan could count {}.",
                format_bytes(used),
                format_bytes(scanned)
            ));
            // Small differences are normal (file-system bookkeeping).
            if gap > used / 50 {
                out.push_str(&format!(
                    " The other {} is not in the scan. It is made up of: the unreadable locations \
                     below, any locations listed above as not scanned (other volumes on the same \
                     disk, such as swap), and space only the system can see (snapshots, \
                     system-managed and purgeable storage). DiskAudit cannot tell how it divides \
                     between them, so do not present a guess about it as fact.",
                    format_bytes(gap)
                ));
            }
        }
        out.push('\n');
    }
    if total_errors == 0 {
        // Nothing unreadable: the disk line alone is only worth showing
        // when the scan covers a whole volume.
        return if disk.is_some_and(|d| d.used.is_some()) {
            out
        } else {
            String::new()
        };
    }

    let mut privacy: Vec<String> = Vec::new();
    let mut owner: Vec<String> = Vec::new();
    let mut other: Vec<String> = Vec::new();
    for u in &places {
        let mut line = format!(
            "  - {} ({})",
            one_line(&u.path.to_string_lossy()),
            format_count(u.count)
        );
        if !u.names.is_empty() {
            let names: Vec<String> = u.names.iter().map(|n| one_line(n)).collect();
            line.push_str(&format!(
                ": {}{}",
                names.join(", "),
                if (u.names.len() as u64) < u.count {
                    ", …"
                } else {
                    ""
                }
            ));
        }
        match platform::why_unreadable(&u.sample) {
            Denied::Privacy => privacy.push(line),
            Denied::Owner => owner.push(line),
            Denied::Inside | Denied::Other => other.push(line),
        }
    }
    out.push_str(&format!(
        "\nUNREADABLE: {} items could not be read and are NOT in any total. Their sizes are unknown.\n",
        format_count(total_errors)
    ));
    if !privacy.is_empty() {
        out.push_str("\nBlocked by macOS privacy protection (the user can allow these):\n");
        out.push_str(&privacy.join("\n"));
        out.push_str(&format!(
            "\n\nACTION FOR THE USER — ask them to do this, then scan again:\n\
             1. Open System Settings > Privacy & Security > Full Disk Access.\n\
             2. Turn it on for {}. That is the app that started this scan, and macOS applies ITS \
             permissions; turning it on for DiskAudit does not help here.\n\
             3. Quit and reopen that app.\n",
            launcher_hint().unwrap_or_else(|| {
                "the app you are running this agent in (your terminal or editor)".to_string()
            })
        ));
    }
    if !owner.is_empty() {
        out.push_str(
            "\nReadable only by the system or another account (Full Disk Access does not change this; \
             DiskAudit never asks for administrator rights):\n",
        );
        out.push_str(&owner.join("\n"));
        out.push('\n');
    }
    if !other.is_empty() {
        out.push_str("\nFolders with individual items that could not be read:\n");
        out.push_str(&other.join("\n"));
        out.push('\n');
    }
    if places.len() >= cap {
        out.push_str("\nThe list is cut short; call `unreadable_locations` for all of it.\n");
    }
    out
}

/// `~` and `~/x` → the home folder.
fn expand(path: &str) -> PathBuf {
    if path == "~" {
        if let Some(h) = platform::home_dir() {
            return h;
        }
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(h) = platform::home_dir() {
            return h.join(rest);
        }
    }
    PathBuf::from(path)
}

impl Server {
    pub fn new() -> Self {
        Self {
            scan: None,
            next_scan_id: 0,
        }
    }

    /// Handle one incoming line. `None` for notifications (no reply).
    pub fn handle_line(&mut self, line: &str) -> Option<String> {
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return Some(rpc_error(Value::Null, -32700, "Parse error").to_string()),
        };
        let id = msg.get("id").cloned();
        let method = match msg.get("method").and_then(Value::as_str) {
            Some(m) => m,
            // A response to something we never asked, or garbage with an id.
            None => {
                return id
                    .filter(|_| msg.get("result").is_none() && msg.get("error").is_none())
                    .map(|id| rpc_error(id, -32600, "Invalid Request").to_string())
            }
        };
        // No id → notification: never answered.
        let id = id?;
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let result = match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str);
                let version = asked
                    .filter(|v| PROTOCOL_VERSIONS.contains(v))
                    .unwrap_or(PROTOCOL_VERSIONS[0]);
                Ok(json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": {} },
                    "serverInfo": {
                        "name": "diskaudit",
                        "title": "DiskAudit",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": INSTRUCTIONS
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({ "tools": tools() })),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                if !tools()
                    .as_array()
                    .is_some_and(|t| t.iter().any(|d| d["name"] == name))
                {
                    Err((-32602, format!("Unknown tool: {name}")))
                } else {
                    // A panic inside a tool must not take the server down.
                    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        self.call(name, &args)
                    }))
                    .unwrap_or_else(|_| Err("internal error while running the tool".to_string()));
                    let (text, is_error) = match outcome {
                        Ok(t) => (t, false),
                        Err(e) => (e, true),
                    };
                    Ok(
                        json!({ "content": [{ "type": "text", "text": text }], "isError": is_error }),
                    )
                }
            }
            _ => Err((-32601, format!("Method not found: {method}"))),
        };
        Some(
            match result {
                Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
                Err((code, message)) => rpc_error(id, code, &message),
            }
            .to_string(),
        )
    }

    fn current(&self) -> Result<&Arc<ScanShared>, String> {
        self.scan.as_ref().ok_or_else(|| {
            "Nothing has been scanned yet. Call `scan` with a folder first.".to_string()
        })
    }

    /// Resolve a tool's `path` argument to a folder of the current scan.
    fn in_scan(&self, arg: Option<&str>) -> Result<PathBuf, String> {
        let shared = self.current()?;
        let Some(raw) = arg.filter(|s| !s.is_empty()) else {
            return Ok(shared.root.clone());
        };
        let given = expand(raw);
        for candidate in [given.clone(), platform::resolve_root(&given)] {
            if shared.dirs.contains_key(&candidate) {
                return Ok(candidate);
            }
        }
        Err(format!(
            "{} is not a folder inside the current scan of {}. Use a folder under it, or `scan` that folder.",
            given.to_string_lossy(),
            shared.root.to_string_lossy()
        ))
    }

    fn call(&mut self, name: &str, args: &Value) -> Result<String, String> {
        let str_arg = |k: &str| args.get(k).and_then(Value::as_str);
        let int_arg = |k: &str| args.get(k).and_then(Value::as_u64).map(|n| n as usize);
        match name {
            "scan" => {
                let raw = str_arg("path").ok_or("`path` is required")?;
                self.scan(&expand(raw))
            }
            "folder" => {
                let path = self.in_scan(str_arg("path"))?;
                let shared = self.current()?;
                let depth = int_arg("depth").unwrap_or(3).clamp(1, 8);
                let budget = int_arg("max_entries").unwrap_or(150).clamp(10, 2000);
                let view = scanner::build_view(shared, &path, depth, budget)?;
                Ok(format!(
                    "{} in {} files and {} folders.\n\n{}",
                    format_bytes(view.size),
                    format_count(view.file_count),
                    format_count(view.dir_count),
                    export::render_view(&view)
                ))
            }
            "list_folder" => {
                let path = self.in_scan(str_arg("path"))?;
                let shared = self.current()?;
                let offset = int_arg("offset").unwrap_or(0);
                let limit = int_arg("limit").unwrap_or(100).clamp(1, 1000);
                let l = scanner::list_dir(shared, &path, offset, limit)?;
                let mut out = format!(
                    "{}: {} items, {} in total. Showing {}–{}.\n\n",
                    one_line(&l.path),
                    format_count(l.total as u64),
                    format_bytes(l.dir_size),
                    if l.entries.is_empty() { 0 } else { offset + 1 },
                    offset + l.entries.len()
                );
                for e in &l.entries {
                    let mut name = one_line(&e.name);
                    if e.is_dir {
                        name.push(std::path::MAIN_SEPARATOR);
                    }
                    let mut notes = Vec::new();
                    if e.is_dir && e.file_count > 0 {
                        notes.push(format!("{} files", format_count(e.file_count)));
                    }
                    if e.is_symlink {
                        notes.push("link".to_string());
                    }
                    if let Some(r) = e.skip_reason {
                        notes.push(export::skip_note(r).to_string());
                    }
                    let notes = if notes.is_empty() {
                        String::new()
                    } else {
                        format!("  [{}]", notes.join(", "))
                    };
                    out.push_str(&format!("{:>9}  {name}{notes}\n", format_bytes(e.size)));
                }
                if offset + l.entries.len() < l.total {
                    out.push_str(&format!(
                        "\nMore items: call again with offset {}.\n",
                        offset + l.entries.len()
                    ));
                }
                Ok(out)
            }
            "search" => {
                let shared = self.current()?;
                let min_mb = args
                    .get("min_size_mb")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.0);
                let q = SearchQuery {
                    text: str_arg("text").unwrap_or("").to_string(),
                    min_size: (min_mb.max(0.0) * 1_000_000.0) as u64,
                    category: str_arg("category").map(str::to_string),
                    ext: str_arg("extension").map(|e| e.trim_start_matches('.').to_lowercase()),
                    limit: int_arg("limit").unwrap_or(50).clamp(1, 500),
                };
                if q.text.is_empty() && q.category.is_none() && q.ext.is_none() && q.min_size == 0 {
                    return Err(
                        "Give at least one of text, extension, category or min_size_mb."
                            .to_string(),
                    );
                }
                let hits = scanner::search(shared, &q);
                if hits.is_empty() {
                    return Ok("No matches.".to_string());
                }
                let mut out = format!("{} matches, largest first:\n\n", hits.len());
                for h in &hits {
                    out.push_str(&format!(
                        "{:>9}  {}{}\n",
                        format_bytes(h.size),
                        one_line(&h.path),
                        if h.is_dir {
                            std::path::MAIN_SEPARATOR.to_string()
                        } else {
                            String::new()
                        }
                    ));
                }
                Ok(out)
            }
            "file_types" => {
                let shared = self.current()?;
                let stats = scanner::compute_stats(shared);
                let mut out = String::from("By category:\n\n");
                for c in &stats.by_category {
                    out.push_str(&format!(
                        "{:>9}  {}  ({} files)\n",
                        format_bytes(c.size),
                        c.category,
                        format_count(c.count)
                    ));
                }
                out.push_str("\nBy extension (largest):\n\n");
                for e in stats.by_extension.iter().take(40) {
                    out.push_str(&format!(
                        "{:>9}  .{}  ({} files)\n",
                        format_bytes(e.size),
                        if e.ext.is_empty() { "(none)" } else { &e.ext },
                        format_count(e.count)
                    ));
                }
                out.push_str("\nLargest files:\n\n");
                for f in stats.top_files.iter().take(40) {
                    out.push_str(&format!(
                        "{:>9}  {}\n",
                        format_bytes(f.size),
                        one_line(&f.path)
                    ));
                }
                Ok(out)
            }
            "unreadable_locations" => {
                let shared = self.current()?;
                let text = access_report(shared, 200);
                Ok(if text.is_empty() {
                    "Everything in the scanned folder could be read.".to_string()
                } else {
                    text
                })
            }
            "cleanup_candidates" => {
                let within = match str_arg("path").filter(|s| !s.is_empty()) {
                    Some(p) => Some(self.in_scan(Some(p))?),
                    None => None,
                };
                let shared = self.current()?;
                let text = export::findings_text(shared, within.as_deref());
                let dup_state = shared.dup.lock().status;
                let dup_note = match dup_state {
                    reclaim::DupStatus::Done => "",
                    _ => "\nDuplicate files have not been checked; call `find_duplicates` to include them.\n",
                };
                if text.is_empty() {
                    Ok(format!(
                        "Nothing matched DiskAudit's rules here. That does not mean nothing can be freed — \
                         look at the largest folders with `folder`.\n{dup_note}"
                    ))
                } else {
                    Ok(format!(
                        "Total that the rules flagged in the whole scan: {}.\n\n{text}{dup_note}",
                        format_bytes(reclaim::build_report(shared).total)
                    ))
                }
            }
            "find_duplicates" => {
                let shared = self.current()?;
                if !reclaim::try_begin_dup_scan(shared) {
                    return Err("Duplicate detection is already running.".to_string());
                }
                reclaim::run_dup_scan(shared, Arc::new(|_, _, _, _| {}));
                let r = reclaim::build_report(shared);
                Ok(format!(
                    "{} groups of identical files; {} would be freed by keeping one copy of each \
                     ({} read to verify). Call `cleanup_candidates` for the list.",
                    format_count(r.dup.group_count),
                    format_bytes(r.dup.reclaimable),
                    format_bytes(r.dup.bytes_read)
                ))
            }
            _ => Err(format!("Unknown tool: {name}")),
        }
    }

    fn scan(&mut self, requested: &Path) -> Result<String, String> {
        let root = platform::resolve_root(requested);
        let md = std::fs::metadata(&root)
            .map_err(|e| format!("Cannot access {}: {e}", root.to_string_lossy()))?;
        if !md.is_dir() {
            return Err(format!("Not a folder: {}", root.to_string_lossy()));
        }
        self.next_scan_id += 1;
        let shared = Arc::new(ScanShared::new(self.next_scan_id, root.clone()));
        let policy = Arc::new(ScanPolicy::for_root(&root));
        let started = Instant::now();
        scanner::walk(&shared, policy, Arc::new(|_, _, _, _, _| {}));
        scanner::finalize(&shared);
        let elapsed = started.elapsed();
        let t = scanner::root_totals(&shared);
        let (skipped, skipped_total) = scanner::collect_skipped(&shared);

        let mut out = format!(
            "Scanned {} in {:.1}s: {} used on disk, {} files, {} folders.\n",
            one_line(&root.to_string_lossy()),
            elapsed.as_secs_f64(),
            format_bytes(t.size),
            format_count(t.files),
            format_count(t.dirs)
        );
        if skipped_total > 0 {
            out.push_str(&format!(
                "{} locations were deliberately not scanned:\n",
                format_count(skipped_total)
            ));
            for s in skipped.iter().take(20) {
                out.push_str(&format!(
                    "  - {} ({})\n",
                    one_line(&s.path),
                    export::skip_note(s.reason)
                ));
            }
        }
        if let Some(note) = platform::root_note(&root) {
            out.push_str(&format!("{note}\n"));
        }
        let view = scanner::build_view(&shared, &root, 2, 60)?;
        out.push_str(&format!("\n{}", export::render_view(&view)));
        let access = access_report(&shared, 25);
        if !access.is_empty() {
            out.push_str(&format!("\n{access}"));
        }
        out.push_str(
            "\nNext: `folder` to look inside a subfolder, `cleanup_candidates` for what could be freed, \
             `search` to find specific files.\n",
        );
        self.scan = Some(shared);
        Ok(out)
    }
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
