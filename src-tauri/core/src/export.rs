// Text renderings of a scan: the COMPLETE export of a folder (every file and
// folder, nothing grouped away) and the bounded outline the MCP server hands
// to agents.
//
// This module only FORMATS. It writes to whatever `io::Write` it is given and
// never opens a file itself — choosing a destination, and the single audited
// file write in the app, live in the Tauri crate (see the SECURITY INVARIANT
// in src-tauri/src/lib.rs). It contains no commands: nothing produced here is
// meant to be executed.

use crate::platform;
use crate::platform::SkipReason;
use crate::reclaim;
use crate::scanner::{ScanShared, ViewNode};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// What a full export contains.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExportFormat {
    /// Indented Markdown outline of every folder AND file.
    Outline,
    /// The same outline with folders only; each folder's own files are
    /// summed into one line, so the sizes still add up.
    FoldersOutline,
    /// One CSV row per folder and file.
    Csv,
}

impl ExportFormat {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "outline" => Some(Self::Outline),
            "folders" => Some(Self::FoldersOutline),
            "csv" => Some(Self::Csv),
            _ => None,
        }
    }
    pub fn extension(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            _ => "md",
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ExportStats {
    /// Files and folders written (one line or row each).
    pub entries: u64,
}

// ----- Formatting helpers --------------------------------------------------

/// Byte sizes in the host file manager's convention (see src/format.ts —
/// the two must agree): 1024-based on Windows, decimal elsewhere.
pub fn format_bytes(bytes: u64) -> String {
    let base: f64 = if platform::info().os == "windows" {
        1024.0
    } else {
        1000.0
    };
    let b = bytes as f64;
    if b < base {
        return format!("{bytes} B");
    }
    let units = ["KB", "MB", "GB", "TB", "PB"];
    let mut v = b / base;
    let mut i = 0;
    while v >= base && i < units.len() - 1 {
        v /= base;
        i += 1;
    }
    let mut decimals = if v >= 100.0 {
        0
    } else if v >= 10.0 {
        1
    } else {
        2
    };
    // Rounding can carry up to the next unit ("1000 KB" → "1.00 MB").
    let rounded: f64 = format!("{v:.decimals$}").parse().unwrap_or(v);
    if rounded >= base && i < units.len() - 1 {
        v /= base;
        i += 1;
        decimals = 2;
    }
    format!("{v:.decimals$} {}", units[i])
}

pub fn format_count(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, ch) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn percent(part: u64, whole: u64) -> String {
    if whole == 0 {
        return String::new();
    }
    let p = part as f64 / whole as f64 * 100.0;
    if p >= 99.95 {
        "100%".to_string()
    } else if p > 0.0 && p < 0.1 {
        "<0.1%".to_string()
    } else {
        format!("{p:.1}%")
    }
}

/// File names are arbitrary. Keep each on one line so a name can never break
/// the structure of an outline.
pub fn one_line(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_control() || c == '\u{2028}' || c == '\u{2029}' {
                '?'
            } else {
                c
            }
        })
        .collect()
}

/// Unix seconds → `YYYY-MM-DDTHH:MM:SSZ` (proleptic Gregorian, UTC).
pub fn iso_utc(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil-from-days (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

fn now_iso() -> String {
    iso_utc(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
    )
}

pub fn skip_note(r: SkipReason) -> &'static str {
    match r {
        SkipReason::CloudStorage => "not scanned: cloud storage",
        SkipReason::OtherVolume => "not scanned: separate volume",
        SkipReason::FirmlinkAlias => "not scanned: counted at its usual location",
    }
}

fn units_note() -> &'static str {
    if platform::info().os == "windows" {
        "1 GB = 1024 MB"
    } else {
        "1 GB = 1000 MB"
    }
}

fn os_name() -> &'static str {
    match platform::info().os {
        "macos" => "macOS",
        "windows" => "Windows",
        _ => "Linux",
    }
}

// ----- Store access --------------------------------------------------------

struct DirInfo {
    size: u64,
    files: u64,
    dirs: u64,
    errors: u64,
    skip: Option<SkipReason>,
}

fn dir_info(shared: &ScanShared, path: &Path) -> Option<DirInfo> {
    let acc = shared.dirs.get(path)?;
    let g = acc.lock();
    Some(DirInfo {
        size: g.total_size,
        files: g.rec_files,
        dirs: g.rec_dirs,
        errors: g.rec_errors,
        skip: g.skip,
    })
}

enum Kind {
    Dir {
        path: PathBuf,
        files: u64,
        dirs: u64,
        errors: u64,
        skip: Option<SkipReason>,
    },
    File {
        symlink: bool,
        mtime: i64,
    },
}

struct Entry {
    name: String,
    size: u64,
    kind: Kind,
}

/// Direct children of one directory, largest first (name breaks ties so the
/// output is deterministic).
fn children(shared: &ScanShared, path: &Path) -> Vec<Entry> {
    let (files, subdirs) = match shared.dirs.get(path) {
        Some(acc) => {
            let g = acc.lock();
            (g.files.clone(), g.children.clone())
        }
        None => return Vec::new(),
    };
    let mut out: Vec<Entry> = Vec::with_capacity(files.len() + subdirs.len());
    for f in files {
        out.push(Entry {
            name: f.name,
            size: f.size,
            kind: Kind::File {
                symlink: f.is_symlink,
                mtime: f.mtime,
            },
        });
    }
    for p in subdirs {
        if let Some(info) = dir_info(shared, &p) {
            out.push(Entry {
                name: p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| p.to_string_lossy().to_string()),
                size: info.size,
                kind: Kind::Dir {
                    path: p,
                    files: info.files,
                    dirs: info.dirs,
                    errors: info.errors,
                    skip: info.skip,
                },
            });
        }
    }
    out.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
    out
}

fn lookup<'a>(shared: &ScanShared, path: &'a Path) -> Result<&'a Path, String> {
    if !shared.is_complete() {
        return Err("the scan is still running; export when it has finished".to_string());
    }
    if !shared.dirs.contains_key(path) {
        return Err(format!(
            "path is not part of this scan: {}",
            path.to_string_lossy()
        ));
    }
    Ok(path)
}

// ----- Full export ---------------------------------------------------------

/// Write the complete contents of the folder at `path` in `format`. Every
/// file and folder under it appears (or, for `FoldersOutline`, is summed into
/// its folder's line) — nothing is truncated, so the output can be large.
pub fn write_export<W: Write>(
    shared: &ScanShared,
    path: &Path,
    format: ExportFormat,
    w: &mut W,
) -> Result<ExportStats, String> {
    let path = lookup(shared, path)?;
    let mut stats = ExportStats::default();
    let io = |e: io::Error| format!("could not write the export: {e}");
    match format {
        ExportFormat::Csv => write_csv(shared, path, w, &mut stats).map_err(io)?,
        _ => write_outline(shared, path, format, w, &mut stats).map_err(io)?,
    }
    w.flush().map_err(io)?;
    Ok(stats)
}

fn dir_label(name: &str, files: u64, errors: u64, skip: Option<SkipReason>) -> String {
    let sep = std::path::MAIN_SEPARATOR;
    let mut s = format!("{}{sep}", one_line(name));
    let mut notes: Vec<String> = Vec::new();
    if files > 0 {
        notes.push(format!(
            "{} {}",
            format_count(files),
            if files == 1 { "file" } else { "files" }
        ));
    }
    if let Some(r) = skip {
        notes.push(skip_note(r).to_string());
    }
    if errors > 0 {
        notes.push(format!("{} unreadable", format_count(errors)));
    }
    if !notes.is_empty() {
        s.push_str(&format!("  [{}]", notes.join(", ")));
    }
    s
}

fn line<W: Write>(w: &mut W, size: u64, root: u64, depth: usize, text: &str) -> io::Result<()> {
    writeln!(
        w,
        "{:>9}  {:>5}  {}{}",
        format_bytes(size),
        percent(size, root),
        "  ".repeat(depth),
        text
    )
}

fn write_outline<W: Write>(
    shared: &ScanShared,
    path: &Path,
    format: ExportFormat,
    w: &mut W,
    stats: &mut ExportStats,
) -> io::Result<()> {
    let info = dir_info(shared, path).unwrap_or(DirInfo {
        size: 0,
        files: 0,
        dirs: 0,
        errors: 0,
        skip: None,
    });
    let folders_only = format == ExportFormat::FoldersOutline;

    writeln!(
        w,
        "# Disk usage export: {}",
        one_line(&path.to_string_lossy())
    )?;
    writeln!(w)?;
    writeln!(
        w,
        "- Total: {} in {} files and {} folders",
        format_bytes(info.size),
        format_count(info.files),
        format_count(info.dirs)
    )?;
    if path != shared.root {
        writeln!(
            w,
            "- Part of a scan of: {}",
            one_line(&shared.root.to_string_lossy())
        )?;
    }
    writeln!(
        w,
        "- Sizes are space actually used on disk ({}); percentages are of this folder's total",
        units_note()
    )?;
    writeln!(
        w,
        "- Complete: {}",
        if folders_only {
            "every folder is listed; the files directly inside each folder are summed into one line"
        } else {
            "every folder and file is listed"
        }
    )?;
    writeln!(
        w,
        "- Generated by DiskAudit {} on {}, {}",
        env!("CARGO_PKG_VERSION"),
        os_name(),
        now_iso()
    )?;
    if shared.cancelled.load(std::sync::atomic::Ordering::SeqCst) {
        writeln!(
            w,
            "- NOTE: the scan was stopped early; numbers are incomplete"
        )?;
    }
    if info.errors > 0 {
        writeln!(
            w,
            "- {} items could not be read (no permission) and are not counted",
            format_count(info.errors)
        )?;
    }
    writeln!(w)?;
    writeln!(w, "## Contents")?;
    writeln!(w)?;
    writeln!(w, "Largest first. Indentation shows nesting.")?;
    writeln!(w)?;
    writeln!(w, "````text")?;
    line(
        w,
        info.size,
        info.size,
        0,
        &one_line(&path.to_string_lossy()),
    )?;
    stats.entries += 1;
    outline_dir(shared, path, 1, info.size, folders_only, w, stats)?;
    writeln!(w, "````")?;

    write_findings(shared, path, w)
}

fn outline_dir<W: Write>(
    shared: &ScanShared,
    path: &Path,
    depth: usize,
    root: u64,
    folders_only: bool,
    w: &mut W,
    stats: &mut ExportStats,
) -> io::Result<()> {
    let kids = children(shared, path);
    if folders_only {
        let (mut n, mut bytes) = (0u64, 0u64);
        for k in &kids {
            if matches!(k.kind, Kind::File { .. }) {
                n += 1;
                bytes += k.size;
            }
        }
        if n > 0 {
            let text = format!(
                "({} {} directly in this folder)",
                format_count(n),
                if n == 1 { "file" } else { "files" }
            );
            line(w, bytes, root, depth, &text)?;
        }
    }
    for k in kids {
        match k.kind {
            Kind::File { symlink, .. } => {
                if folders_only {
                    continue;
                }
                let mut text = one_line(&k.name);
                if symlink {
                    text.push_str("  [link]");
                }
                line(w, k.size, root, depth, &text)?;
                stats.entries += 1;
            }
            Kind::Dir {
                path: child,
                files,
                errors,
                skip,
                ..
            } => {
                line(
                    w,
                    k.size,
                    root,
                    depth,
                    &dir_label(&k.name, files, errors, skip),
                )?;
                stats.entries += 1;
                if skip.is_none() {
                    outline_dir(shared, &child, depth + 1, root, folders_only, w, stats)?;
                }
            }
        }
    }
    Ok(())
}

pub fn confidence_note(c: reclaim::Confidence) -> &'static str {
    match c {
        reclaim::Confidence::Safe => "regenerates if deleted",
        reclaim::Confidence::Careful => "gone for good if deleted",
        reclaim::Confidence::Hint => "only a hint",
    }
}

/// Findings of the reclaim rules that sit inside `path`.
fn write_findings<W: Write>(shared: &ScanShared, path: &Path, w: &mut W) -> io::Result<()> {
    let text = findings_text(shared, Some(path));
    if !text.is_empty() {
        writeln!(w)?;
        w.write_all(text.as_bytes())?;
    }
    Ok(())
}

/// Markdown section listing the rule-based findings (optionally only those
/// inside `within`). Empty when there are none.
pub fn findings_text(shared: &ScanShared, within: Option<&Path>) -> String {
    let report = reclaim::build_report(shared);
    let inside = |p: &str| match within {
        Some(w) => Path::new(p).starts_with(w),
        None => true,
    };
    let rel = |p: &str| -> String {
        let shown = within
            .and_then(|w| Path::new(p).strip_prefix(w).ok())
            .filter(|r| !r.as_os_str().is_empty())
            .map(|r| r.to_string_lossy().to_string())
            .unwrap_or_else(|| p.to_string());
        one_line(&shown)
    };

    let mut rows: Vec<(u64, String)> = Vec::new();
    let mut hidden = 0u64;
    for g in &report.groups {
        for it in &g.items {
            if inside(&it.path) {
                rows.push((
                    it.size,
                    format!(
                        "- {}  {}  ({}; {}) {}",
                        format_bytes(it.size),
                        rel(&it.path),
                        g.label,
                        confidence_note(g.confidence),
                        one_line(&it.reason)
                    ),
                ));
            }
        }
        hidden += g.more_count;
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let dups: Vec<&reclaim::DupGroupPayload> = report
        .dup
        .groups
        .iter()
        .filter(|g| g.copies.iter().any(|c| inside(&c.path)))
        .collect();

    if rows.is_empty() && dups.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    out.push_str("## What DiskAudit flagged here\n\n");
    out.push_str(
        "Detected by fixed rules (known cache, build and trash locations). \
         A hint to check, not a verdict; nothing has been deleted.\n",
    );
    if !rows.is_empty() {
        out.push('\n');
        for (_, l) in &rows {
            out.push_str(l);
            out.push('\n');
        }
    }
    if !dups.is_empty() {
        out.push_str("\nIdentical files (verified by content):\n\n");
        for g in dups {
            out.push_str(&format!(
                "- {}: {} copies, {} each, {} freed by keeping one\n",
                one_line(&g.name),
                g.copies.len(),
                format_bytes(g.logical),
                format_bytes(g.reclaimable)
            ));
            for c in &g.copies {
                out.push_str(&format!("  - {}\n", rel(&c.path)));
            }
        }
    }
    if hidden > 0 {
        out.push_str("\nSome smaller findings in this scan are not listed.\n");
    }
    out
}

// ----- CSV -----------------------------------------------------------------

fn csv_field(s: &str) -> String {
    // A leading = + - @ would be run as a formula by a spreadsheet.
    let guarded = match s.chars().next() {
        Some('=' | '+' | '-' | '@' | '\t' | '\r') => format!("'{s}"),
        _ => s.to_string(),
    };
    if guarded.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", guarded.replace('"', "\"\""))
    } else {
        guarded
    }
}

fn write_csv<W: Write>(
    shared: &ScanShared,
    path: &Path,
    w: &mut W,
    stats: &mut ExportStats,
) -> io::Result<()> {
    writeln!(w, "path,kind,size_bytes,files,folders,modified_utc")?;
    if let Some(info) = dir_info(shared, path) {
        writeln!(
            w,
            "{},folder,{},{},{},",
            csv_field(&path.to_string_lossy()),
            info.size,
            info.files,
            info.dirs
        )?;
        stats.entries += 1;
    }
    csv_dir(shared, path, w, stats)
}

fn csv_dir<W: Write>(
    shared: &ScanShared,
    path: &Path,
    w: &mut W,
    stats: &mut ExportStats,
) -> io::Result<()> {
    for k in children(shared, path) {
        match k.kind {
            Kind::File { symlink, mtime } => {
                writeln!(
                    w,
                    "{},{},{},,,{}",
                    csv_field(&path.join(&k.name).to_string_lossy()),
                    if symlink { "link" } else { "file" },
                    k.size,
                    if mtime > 0 {
                        iso_utc(mtime)
                    } else {
                        String::new()
                    }
                )?;
                stats.entries += 1;
            }
            Kind::Dir {
                path: child,
                files,
                dirs,
                skip,
                ..
            } => {
                writeln!(
                    w,
                    "{},{},{},{},{},",
                    csv_field(&child.to_string_lossy()),
                    if skip.is_some() {
                        "folder (not scanned)"
                    } else {
                        "folder"
                    },
                    k.size,
                    files,
                    dirs
                )?;
                stats.entries += 1;
                if skip.is_none() {
                    csv_dir(shared, &child, w, stats)?;
                }
            }
        }
    }
    Ok(())
}

// ----- Bounded outline (MCP) -----------------------------------------------

/// Render a bounded view (scanner::build_view) as an indented outline.
/// Aggregate nodes and unexpanded folders are stated, never dropped.
pub fn render_view(root: &ViewNode) -> String {
    let mut out = String::new();
    let mut push = |size: Option<u64>, depth: usize, text: &str| {
        let (s, p) = match size {
            Some(b) => (format_bytes(b), percent(b, root.size)),
            None => (String::new(), String::new()),
        };
        out.push_str(&format!("{s:>9}  {p:>5}  {}{text}\n", "  ".repeat(depth)));
    };
    fn walk(n: &ViewNode, depth: usize, push: &mut dyn FnMut(Option<u64>, usize, &str)) {
        for k in &n.children {
            if k.aggregated {
                push(
                    Some(k.size),
                    depth,
                    &format!("({} smaller items)", format_count(k.aggregated_count)),
                );
                continue;
            }
            if k.is_dir {
                push(
                    Some(k.size),
                    depth,
                    &dir_label(&k.name, k.file_count, k.error_count, k.skip_reason),
                );
                if !k.children.is_empty() {
                    walk(k, depth + 1, push);
                } else if k.has_hidden_children {
                    push(
                        None,
                        depth + 1,
                        "(contents not expanded — ask for this folder)",
                    );
                }
            } else {
                let mut text = one_line(&k.name);
                if k.is_symlink {
                    text.push_str("  [link]");
                }
                push(Some(k.size), depth, &text);
            }
        }
    }
    push(Some(root.size), 0, &one_line(&root.path));
    walk(root, 1, &mut push);
    out
}
