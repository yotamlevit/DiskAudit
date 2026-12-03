// MCP server and export tests against a REAL fixture tree (the test-only
// filesystem-write carve-out, see ../../src/lib.rs). These run on every OS.

use super::*;
use crate::export::{write_export, ExportFormat};
use serde_json::{json, Value};
use std::fs;

fn tmp_root(name: &str) -> PathBuf {
    // Next to the test binary, not in the OS temp dir (a reclaim site on
    // Windows — see reclaim_tests.rs).
    let base = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(std::env::temp_dir);
    let d = base.join(format!("diskaudit-mcp-{}-{}", std::process::id(), name));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    platform::resolve_root(&d)
}

/// big/  a.bin (300 KB)  b.bin (200 KB)  sub/ c.txt (50 KB)
/// small/ 30 one-KB files
/// evil name with a newline
fn fixture(name: &str) -> PathBuf {
    let root = tmp_root(name);
    fs::create_dir_all(root.join("big").join("sub")).unwrap();
    fs::create_dir_all(root.join("small")).unwrap();
    fs::write(root.join("big").join("a.bin"), vec![1u8; 300_000]).unwrap();
    fs::write(root.join("big").join("b.bin"), vec![2u8; 200_000]).unwrap();
    fs::write(
        root.join("big").join("sub").join("c.txt"),
        vec![3u8; 50_000],
    )
    .unwrap();
    for i in 0..30 {
        fs::write(
            root.join("small").join(format!("f{i:02}.dat")),
            vec![4u8; 1000],
        )
        .unwrap();
    }
    root
}

fn call(server: &mut Server, id: u64, name: &str, args: Value) -> (String, bool) {
    let req = json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call",
                      "params": { "name": name, "arguments": args } });
    let reply: Value =
        serde_json::from_str(&server.handle_line(&req.to_string()).unwrap()).unwrap();
    assert_eq!(reply["id"], id);
    let r = &reply["result"];
    (
        r["content"][0]["text"].as_str().unwrap().to_string(),
        r["isError"].as_bool().unwrap(),
    )
}

#[test]
fn handshake_lists_only_read_only_tools() {
    let mut s = Server::new();
    let init: Value = serde_json::from_str(
        &s.handle_line(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}"#,
        )
        .unwrap(),
    )
    .unwrap();
    // The client's revision is echoed when we speak it.
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(init["result"]["serverInfo"]["name"], "diskaudit");
    assert!(init["result"]["capabilities"]["tools"].is_object());

    // An unknown revision gets our newest, not an error.
    let other: Value = serde_json::from_str(
        &s.handle_line(r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"1999-01-01"}}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(other["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);

    // Notifications are never answered.
    assert!(s
        .handle_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#)
        .is_none());

    let list: Value = serde_json::from_str(
        &s.handle_line(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#)
            .unwrap(),
    )
    .unwrap();
    let tools = list["result"]["tools"].as_array().unwrap();
    assert!(tools.len() >= 6);
    for t in tools {
        let name = t["name"].as_str().unwrap();
        assert_eq!(t["annotations"]["readOnlyHint"], true, "{name}");
        assert_eq!(t["inputSchema"]["type"], "object", "{name}");
        // The server must never grow a tool that changes anything.
        for verb in ["delete", "remove", "move", "write", "run", "exec", "trash"] {
            assert!(!name.contains(verb), "tool `{name}` looks like it mutates");
        }
    }
}

#[test]
fn protocol_errors_are_json_rpc_errors() {
    let mut s = Server::new();
    let bad: Value = serde_json::from_str(&s.handle_line("{not json").unwrap()).unwrap();
    assert_eq!(bad["error"]["code"], -32700);
    assert!(bad["id"].is_null());
    let unknown: Value = serde_json::from_str(
        &s.handle_line(r#"{"jsonrpc":"2.0","id":"x","method":"resources/list"}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(unknown["error"]["code"], -32601);
    assert_eq!(unknown["id"], "x");
    let tool: Value = serde_json::from_str(
        &s.handle_line(r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"delete_everything"}}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(tool["error"]["code"], -32602);
}

#[test]
fn tools_need_a_scan_then_answer_from_it() {
    let root = fixture("tools");
    let root_s = root.to_string_lossy().to_string();
    let mut s = Server::new();

    let (text, err) = call(&mut s, 1, "folder", json!({}));
    assert!(err && text.contains("scan"), "{text}");

    let (text, err) = call(&mut s, 2, "scan", json!({ "path": root_s }));
    assert!(!err, "{text}");
    assert!(text.contains("33 files"), "{text}");
    assert!(text.contains("big"), "{text}");

    let (text, err) = call(&mut s, 3, "folder", json!({ "depth": 3 }));
    assert!(!err, "{text}");
    let at = |needle: &str| {
        text.find(needle)
            .unwrap_or_else(|| panic!("{needle} in {text}"))
    };
    assert!(at("big") < at("a.bin") && at("a.bin") < at("b.bin") && at("b.bin") < at("small"));
    assert!(text.contains("c.txt"));

    let (text, err) = call(
        &mut s,
        4,
        "list_folder",
        json!({ "path": root.join("small").to_string_lossy(), "limit": 10 }),
    );
    assert!(!err, "{text}");
    assert!(
        text.contains("30 items") && text.contains("offset 10"),
        "{text}"
    );

    let (text, err) = call(&mut s, 5, "search", json!({ "extension": ".BIN" }));
    assert!(!err, "{text}");
    assert!(
        text.contains("2 matches") && text.contains("a.bin") && !text.contains("c.txt"),
        "{text}"
    );
    let (text, err) = call(&mut s, 6, "search", json!({}));
    assert!(err, "{text}");

    let (text, err) = call(&mut s, 7, "file_types", json!({}));
    assert!(
        !err && text.contains(".bin") && text.contains("a.bin"),
        "{text}"
    );

    let (text, err) = call(&mut s, 8, "cleanup_candidates", json!({}));
    assert!(!err && text.contains("find_duplicates"), "{text}");

    // A path outside the scan is an error the agent can act on, not a crash.
    let (text, err) = call(
        &mut s,
        9,
        "folder",
        json!({ "path": root.join("nope").to_string_lossy() }),
    );
    assert!(err && text.contains("not a folder inside"), "{text}");
    let (text, err) = call(
        &mut s,
        10,
        "scan",
        json!({ "path": root.join("nope").to_string_lossy() }),
    );
    assert!(err && text.contains("Cannot access"), "{text}");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn find_duplicates_feeds_cleanup_candidates() {
    let root = tmp_root("dups");
    let data: Vec<u8> = (0..1_500_000u32).map(|i| (i % 251) as u8).collect();
    fs::create_dir_all(root.join("a")).unwrap();
    fs::create_dir_all(root.join("b")).unwrap();
    fs::write(root.join("a").join("one.dat"), &data).unwrap();
    fs::write(root.join("b").join("two.dat"), &data).unwrap();

    let mut s = Server::new();
    let (text, err) = call(&mut s, 1, "scan", json!({ "path": root.to_string_lossy() }));
    assert!(!err, "{text}");
    let (text, err) = call(&mut s, 2, "find_duplicates", json!({}));
    assert!(!err && text.starts_with("1 groups"), "{text}");
    let (text, err) = call(&mut s, 3, "cleanup_candidates", json!({}));
    assert!(!err, "{text}");
    assert!(
        text.contains("2 copies") && text.contains("one.dat") && text.contains("two.dat"),
        "{text}"
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn serve_speaks_line_delimited_json() {
    let input = concat!(
        r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#,
        "\n\n",
        r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
        "\n"
    );
    let mut out = Vec::new();
    serve(input.as_bytes(), &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    // Two requests → exactly two replies, one per line, nothing else.
    assert_eq!(lines.len(), 2);
    for l in lines {
        let v: Value = serde_json::from_str(l).unwrap();
        assert_eq!(v["jsonrpc"], "2.0");
    }
}

fn scanned(root: &Path) -> Arc<ScanShared> {
    let shared = Arc::new(ScanShared::new(1, root.to_path_buf()));
    scanner::walk(
        &shared,
        Arc::new(ScanPolicy::for_root(root)),
        Arc::new(|_, _, _, _, _| {}),
    );
    scanner::finalize(&shared);
    shared
}

#[test]
fn full_export_lists_every_file_and_adds_up() {
    let root = fixture("export");
    let shared = scanned(&root);
    let total = scanner::root_totals(&shared).size;

    // Outline: every one of the 33 files and 3 folders, plus the root.
    let mut out = Vec::new();
    let stats = write_export(&shared, &root, ExportFormat::Outline, &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    assert_eq!(stats.entries, 33 + 3 + 1);
    for i in 0..30 {
        assert!(
            text.contains(&format!("f{i:02}.dat")),
            "f{i:02}.dat missing"
        );
    }
    assert!(text.contains("every folder and file is listed"));
    assert!(text.contains("33 files and 3 folders"));
    assert!(
        !text.contains("smaller items"),
        "a full export groups nothing"
    );

    // CSV: the file rows add up to the root's total exactly.
    let mut out = Vec::new();
    let stats = write_export(&shared, &root, ExportFormat::Csv, &mut out).unwrap();
    let csv = String::from_utf8(out).unwrap();
    assert_eq!(stats.entries, 37);
    let mut lines = csv.lines();
    assert_eq!(
        lines.next().unwrap(),
        "path,kind,size_bytes,files,folders,modified_utc"
    );
    let rows: Vec<Vec<&str>> = lines.map(|l| l.split(',').collect()).collect();
    assert_eq!(rows.len(), 37);
    let root_row = &rows[0];
    assert_eq!(root_row[1], "folder");
    assert_eq!(root_row[2].parse::<u64>().unwrap(), total);
    assert_eq!(root_row[3], "33");
    let file_sum: u64 = rows
        .iter()
        .filter(|r| r[1] == "file")
        .map(|r| r[2].parse::<u64>().unwrap())
        .sum();
    let dirs_own = crate::platform::dir_meta(&root).alloc; // directories' own blocks, where counted
    assert!(file_sum <= total && (dirs_own > 0 || file_sum == total));
    // Files carry a modification time; folders do not.
    assert!(rows
        .iter()
        .filter(|r| r[1] == "file")
        .all(|r| r[5].ends_with('Z')));

    // Folders-only: no file names, but each folder's files are still counted.
    let mut out = Vec::new();
    let stats = write_export(&shared, &root, ExportFormat::FoldersOutline, &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    assert_eq!(stats.entries, 3 + 1);
    assert!(!text.contains("a.bin") && !text.contains("f00.dat"));
    assert!(text.contains("(30 files directly in this folder)"));
    assert!(text.contains("(2 files directly in this folder)"));

    // A subfolder export says which scan it came from.
    let mut out = Vec::new();
    write_export(&shared, &root.join("big"), ExportFormat::Outline, &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    assert!(
        text.contains("Part of a scan of:") && text.contains("c.txt") && !text.contains("f00.dat")
    );

    assert!(write_export(
        &shared,
        &root.join("missing"),
        ExportFormat::Csv,
        &mut Vec::new()
    )
    .is_err());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn export_helpers() {
    assert_eq!(crate::export::iso_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(
        crate::export::iso_utc(1_577_836_800),
        "2020-01-01T00:00:00Z"
    );
    assert_eq!(
        crate::export::iso_utc(1_709_210_096),
        "2024-02-29T12:34:56Z"
    );
    assert_eq!(crate::export::format_count(1_234_567), "1,234,567");
    assert_eq!(crate::export::format_count(999), "999");
    assert_eq!(crate::export::one_line("a\n````\nb"), "a?````?b");
    assert_eq!(
        ExportFormat::parse("folders"),
        Some(ExportFormat::FoldersOutline)
    );
    assert_eq!(ExportFormat::parse("exe"), None);
}

#[cfg(unix)]
#[test]
fn scan_reports_where_it_was_blocked_instead_of_leaving_a_gap() {
    use std::os::unix::fs::PermissionsExt;
    let root = fixture("blocked");
    // Six locked siblings (folded into one line) and one on its own.
    let vault = root.join("vault");
    fs::create_dir_all(&vault).unwrap();
    let mut locked = Vec::new();
    for i in 0..6 {
        let d = vault.join(format!("box{i}"));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("secret.bin"), vec![9u8; 4000]).unwrap();
        locked.push(d);
    }
    let lone = root.join("big").join("private");
    fs::create_dir_all(&lone).unwrap();
    locked.push(lone);
    for d in &locked {
        fs::set_permissions(d, fs::Permissions::from_mode(0o000)).unwrap();
    }
    // Running as root (containers) nothing is unreadable: nothing to assert.
    let blocked = fs::read_dir(&locked[0]).is_err();

    let mut s = Server::new();
    let (text, err) = call(&mut s, 1, "scan", json!({ "path": root.to_string_lossy() }));
    let (full, err2) = call(&mut s, 2, "unreadable_locations", json!({}));
    for d in &locked {
        fs::set_permissions(d, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(!err && !err2, "{text}\n{full}");
    if blocked {
        assert!(text.contains("UNREADABLE: 7 items"), "{text}");
        // Folded siblings are named; the lone folder is listed by path.
        assert!(text.contains("vault (6): box0, box1"), "{text}");
        assert!(text.contains("private (1)"), "{text}");
        assert!(
            text.contains("Readable only by the system or another account"),
            "{text}"
        );
        // Plain permissions are not something Full Disk Access fixes.
        assert!(!text.contains("ACTION FOR THE USER"), "{text}");
        assert!(
            full.contains("box0") && full.contains("NOT in any total"),
            "{full}"
        );
    } else {
        assert!(!text.contains("UNREADABLE"), "{text}");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn disk_usage_is_sane() {
    let here = std::env::current_exe().unwrap();
    let d = platform::disk_usage(here.parent().unwrap()).expect("disk usage");
    assert!(d.total > 0 && d.free <= d.total);
    // A build directory is not a volume root: no "used" to compare against.
    assert_eq!(d.used, None);
}
