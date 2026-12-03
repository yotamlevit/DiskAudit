import { useCallback, useEffect, useRef, useState } from "react";
import {
  copyText,
  invoke,
  listen,
  onDragDrop,
  openDialog,
  openFdaSettings,
  revealItem,
} from "./ipc";
import Treemap, { Highlight } from "./Treemap";
import Stats from "./Stats";
import ListPanel from "./ListPanel";
import Reclaim from "./Reclaim";
import SearchBar, { SearchRequest } from "./SearchBar";
import SkippedPanel from "./SkippedPanel";
import ContextMenu, { MenuAction, MenuTarget } from "./ContextMenu";
import { deleteCommand } from "./shell";
import { folderReport, REPORT_BUDGET, REPORT_DEPTH } from "./report";
import ExportMenu, { SaveFormat } from "./ExportMenu";
import Assistant, { AnalysisState } from "./Assistant";
import { AiSettings, analyzeFolder, buildReport, loadAiSettings } from "./ai";
import { APP_VERSION } from "./version";
import type {
  ProgressPayload,
  ReclaimProgress,
  ReclaimReport,
  ScanDone,
  PlatformInfo,
  ViewNode,
  ViewPayload,
} from "./types";
import { formatBytes, formatDuration, formatNumber, setByteUnits } from "./format";
import { Crumb, jumpTo, parentPath, pushCrumb, samePath, trailTo } from "./nav";
import { describePlatform, guessPlatform, Platform, PlatformContext } from "./platform";
import { loadRecents, saveRecent, RecentScan } from "./recents";
import type { Category } from "./categories";

type Phase = "idle" | "scanning" | "done" | "error";
type Tab = "treemap" | "stats" | "reclaim" | "ai";

const VIEW_DEPTH = 4;
const VIEW_BUDGET = 3000;
const ZERO_PROGRESS: ProgressPayload = {
  scan_id: 0,
  files: 0,
  dirs: 0,
  bytes: 0,
  errors: 0,
  current: "",
};

export default function App() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [path, setPath] = useState<string>("");
  const [summary, setSummary] = useState<ScanDone | null>(null);
  const [view, setView] = useState<ViewPayload | null>(null);
  const [progress, setProgress] = useState<ProgressPayload>(ZERO_PROGRESS);
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [stack, setStack] = useState<Crumb[]>([]);
  const [tab, setTab] = useState<Tab>("treemap");
  const [listPath, setListPath] = useState<string | null>(null);
  const [showSkipped, setShowSkipped] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [searchReq, setSearchReq] = useState<SearchRequest | null>(null);
  const [recents, setRecents] = useState<RecentScan[]>(() => loadRecents());
  const [fdaDismissed, setFdaDismissed] = useState(false);
  const [platform, setPlatform] = useState<Platform>(() => guessPlatform());
  const home = platform.home;
  const [reclaim, setReclaim] = useState<ReclaimReport | null>(null);
  const [dupProgress, setDupProgress] = useState<ReclaimProgress | null>(null);
  const [dupActive, setDupActive] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    target: MenuTarget;
    canOpen: boolean;
  } | null>(null);
  const [toast, setToast] = useState<{
    msg: string;
    danger?: boolean;
    ts: number;
  } | null>(null);

  // Generation counter: each startScan bumps it; async results from an older
  // generation are dropped instead of clobbering the new scan's state.
  const genRef = useRef(0);
  const stackRef = useRef<Crumb[]>([]);
  stackRef.current = stack;
  const navDirRef = useRef<"down" | "up" | "jump">("jump");
  const viewCache = useRef<Map<string, ViewPayload>>(new Map());

  // Ask the backend which OS this is and where home is, once on mount: it
  // drives wording, shortcuts, unit convention and the script dialect, and
  // home is the default scan path. (Keyed on nothing: clearing the input
  // must NOT repopulate it.)
  useEffect(() => {
    invoke<PlatformInfo>("platform_info")
      .then((info) => {
        setByteUnits(info.os);
        setPlatform(describePlatform(info));
        setPath((p) => p || info.home);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<ProgressPayload>("scan://progress", (event) => {
      setProgress((prev) =>
        event.payload.scan_id >= prev.scan_id ? event.payload : prev
      );
    }).then((u) => {
      unlisten = u;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Duplicate-pass progress ticker.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    listen<ReclaimProgress>("reclaim://progress", (event) => {
      setDupProgress(event.payload);
    }).then((u) => {
      unlisten = u;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const fetchReclaim = useCallback(async () => {
    const gen = genRef.current;
    try {
      const r = await invoke<ReclaimReport>("get_reclaim");
      if (genRef.current !== gen) return;
      setReclaim(r);
    } catch {
      // No scan yet, or a race during startup — the next call succeeds.
    }
  }, []);

  // Fetch findings when a scan completes (feeds the summary-bar headline)…
  useEffect(() => {
    if (phase === "done") fetchReclaim();
  }, [phase, fetchReclaim]);
  // …poll them while a scan streams in with the tab open (partial, labeled
  // as such)…
  useEffect(() => {
    if (phase !== "scanning" || tab !== "reclaim") return;
    fetchReclaim();
    const iv = setInterval(fetchReclaim, 2500);
    return () => clearInterval(iv);
  }, [phase, tab, fetchReclaim]);
  // …and make sure opening the tab never shows a stale blank.
  useEffect(() => {
    if (tab === "reclaim" && !reclaim) fetchReclaim();
  }, [tab, reclaim, fetchReclaim]);

  const startDup = useCallback(async () => {
    setDupProgress(null);
    setDupActive(true);
    try {
      await invoke("start_dup_scan");
    } catch (e) {
      setToast({ msg: String(e), danger: true, ts: Date.now() });
    } finally {
      setDupActive(false);
      fetchReclaim();
    }
  }, [fetchReclaim]);

  const cancelDup = useCallback(async () => {
    try {
      await invoke("cancel_dup_scan");
    } catch {
      /* noop */
    }
  }, []);

  const fetchView = useCallback(async (targetPath?: string) => {
    const gen = genRef.current;
    if (targetPath) {
      const cached = viewCache.current.get(targetPath);
      if (cached) {
        setView(cached);
        return;
      }
    }
    try {
      const vp = await invoke<ViewPayload>("get_view", {
        path: targetPath ?? null,
        depth: VIEW_DEPTH,
        budget: VIEW_BUDGET,
      });
      if (genRef.current !== gen) return;
      setView(vp);
      if (vp.complete) {
        viewCache.current.set(vp.root.path, vp);
      }
      setStack((s) =>
        s.length === 0 ? [{ path: vp.root.path, name: vp.root.name }] : s
      );
    } catch {
      // Races during scan startup/teardown are expected; the next poll or
      // navigation will succeed.
    }
  }, []);

  // While scanning, poll the (partial) view so the treemap fills in live.
  useEffect(() => {
    if (phase !== "scanning") return;
    const tick = () => {
      const top = stackRef.current[stackRef.current.length - 1];
      fetchView(top?.path);
    };
    const t0 = setTimeout(tick, 400);
    const iv = setInterval(tick, 1200);
    return () => {
      clearTimeout(t0);
      clearInterval(iv);
    };
  }, [phase, fetchView]);

  // If a cancel returned before finalization finished (walker stuck in a
  // syscall), keep polling for the full summary and upgrade when it lands.
  useEffect(() => {
    if (phase !== "done" || !summary?.cancelled) return;
    if (summary.stats.by_category.length > 0 || summary.total_files === 0)
      return;
    const gen = genRef.current;
    const iv = setInterval(async () => {
      try {
        const full = await invoke<ScanDone | null>("get_summary");
        if (genRef.current !== gen) return;
        if (full && full.scan_id === summary.scan_id) {
          setSummary(full);
          viewCache.current.clear();
          const top = stackRef.current[stackRef.current.length - 1];
          fetchView(top?.path);
        }
      } catch {
        /* keep polling */
      }
    }, 2000);
    return () => clearInterval(iv);
  }, [phase, summary, fetchView]);

  const browse = useCallback(async () => {
    try {
      const selected = await openDialog();
      if (selected) setPath(selected);
    } catch (e) {
      setErrorMsg(String(e));
    }
  }, []);

  // `pathOverride` lets recents/menu trigger a scan without waiting for the
  // path state to commit. (Guarded by typeof: onClick passes a MouseEvent.)
  const startScan = useCallback(async (pathOverride?: unknown) => {
    const target =
      typeof pathOverride === "string" && pathOverride ? pathOverride : path;
    if (!target) return;
    const gen = ++genRef.current;
    setPhase("scanning");
    setSummary(null);
    setView(null);
    setStack([]);
    setListPath(null);
    setShowSkipped(false);
    setCancelling(false);
    setHighlight(null);
    setSearchReq(null);
    setFdaDismissed(false);
    setTab("treemap");
    setProgress(ZERO_PROGRESS);
    setErrorMsg("");
    setReclaim(null);
    setDupProgress(null);
    setDupActive(false);
    viewCache.current.clear();
    try {
      const done = await invoke<ScanDone>("start_scan", { path: target });
      if (genRef.current !== gen) return; // superseded by a newer scan
      setSummary(done);
      setPhase("done");
      setRecents(saveRecent(done.root_path, done.allocated_bytes));
      // Refresh the current view with authoritative (finalized) totals.
      viewCache.current.clear();
      const top = stackRef.current[stackRef.current.length - 1];
      fetchView(top?.path);
    } catch (e) {
      if (genRef.current !== gen) return;
      setErrorMsg(String(e));
      setPhase("error");
    }
  }, [path, fetchView]);

  const cancel = useCallback(async () => {
    setCancelling(true);
    try {
      await invoke("cancel_scan");
    } catch {
      /* noop */
    }
  }, []);

  const drillDown = useCallback(
    (node: ViewNode) => {
      if (node.aggregated && node.aggregated_parent) {
        setListPath(node.aggregated_parent);
        return;
      }
      if (node.skip_reason || !node.is_dir) return;
      navDirRef.current = "down";
      setHighlight(null);
      setStack((s) => pushCrumb(s, { path: node.path, name: node.name }));
      fetchView(node.path);
    },
    [fetchView]
  );

  const goTo = useCallback(
    (index: number) => {
      const target = stackRef.current[index];
      if (!target) return;
      navDirRef.current = "up";
      setHighlight(null);
      setStack((s) => jumpTo(s, index));
      fetchView(target.path);
    },
    [fetchView]
  );

  const goUpOne = useCallback(() => {
    if (stackRef.current.length > 1) {
      goTo(stackRef.current.length - 2);
    }
  }, [goTo]);

  /** Jump the treemap straight to a directory (search / stats / list). */
  const navigateToPath = useCallback(
    (dirPath: string, highlightPath?: string) => {
      const root = stackRef.current[0];
      if (!root) return;
      navDirRef.current = "jump";
      setTab("treemap");
      setListPath(null);
      setStack(trailTo(root, dirPath));
      setHighlight(
        highlightPath ? { path: highlightPath, ts: Date.now() } : null
      );
      fetchView(dirPath);
    },
    [fetchView]
  );

  const openDirFromList = useCallback(
    (dirPath: string, _name: string) => {
      navigateToPath(dirPath);
    },
    [navigateToPath]
  );

  // Toast auto-hide.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.danger ? 6000 : 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const openContext = useCallback(
    (target: MenuTarget, x: number, y: number, canOpen = false) => {
      setCtxMenu({ x, y, target, canOpen });
    },
    []
  );

  /** Copy a text report of one folder (any folder of the scan, not only the
   * one on screen). Clipboard only, like every export. */
  const copyFolderReport = useCallback(
    async (folderPath: string) => {
      try {
        const vp = await invoke<ViewPayload>("get_view", {
          path: folderPath,
          depth: REPORT_DEPTH,
          budget: REPORT_BUDGET,
        });
        // Findings are a bonus: a report without them is still useful.
        const findings = await invoke<ReclaimReport>("get_reclaim").catch(
          () => null
        );
        const text = folderReport(vp, findings, {
          scanRoot: stackRef.current[0]?.path ?? vp.root.path,
          os: platform.os,
          version: APP_VERSION,
          generatedAt: new Date().toISOString(),
        });
        await copyText(text);
        setToast({
          msg: `Report for “${vp.root.name}” copied (${formatNumber(
            text.split("\n").length
          )} lines). Paste it anywhere — it lists file and folder names.`,
          ts: Date.now(),
        });
      } catch (e) {
        setToast({ msg: String(e), danger: true, ts: Date.now() });
      }
    },
    [platform]
  );

  /** Save EVERYTHING in a folder to a file the user picks (the dialog and
   * the write happen in Rust; see export_folder). */
  const saveExport = useCallback(async (folderPath: string, format: SaveFormat) => {
    try {
      const res = await invoke<{ path: string; entries: number; bytes: number } | null>(
        "export_folder",
        { path: folderPath, format }
      );
      if (!res) return; // cancelled in the dialog
      setToast({
        msg: `Saved ${formatNumber(res.entries)} items (${formatBytes(res.bytes)}) to ${res.path}`,
        ts: Date.now(),
      });
    } catch (e) {
      setToast({ msg: String(e), danger: true, ts: Date.now() });
    }
  }, []);

  // Optional AI analysis (see ai.ts). State lives here so a running analysis
  // survives switching tabs.
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(() => loadAiSettings());
  const [analysis, setAnalysis] = useState<AnalysisState>({ status: "idle" });
  const aiRunRef = useRef(0);
  const aiContext = useCallback(
    () => ({
      scanRoot: stackRef.current[0]?.path ?? "",
      os: platform.os,
      version: APP_VERSION,
    }),
    [platform]
  );
  const runAnalysis = useCallback(
    async (folderPath: string) => {
      if (!aiSettings) return;
      const run = ++aiRunRef.current;
      const folderName =
        stackRef.current.find((c) => c.path === folderPath)?.name ?? folderPath;
      setAnalysis({ status: "running", folder: folderPath, folderName });
      try {
        const result = await analyzeFolder(invoke, aiSettings, folderPath, aiContext());
        if (aiRunRef.current !== run) return;
        setAnalysis({ status: "done", analysis: result });
      } catch (e) {
        if (aiRunRef.current !== run) return;
        setAnalysis({
          status: "error",
          folder: folderPath,
          folderName,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    },
    [aiSettings, aiContext]
  );

  // A new scan invalidates the previous analysis; a finished one may start
  // an analysis by itself, but only if the user switched that on.
  const aiSeenScan = useRef(0);
  useEffect(() => {
    if (phase === "scanning") {
      aiRunRef.current++;
      setAnalysis({ status: "idle" });
      return;
    }
    if (phase !== "done" || !summary || summary.cancelled) return;
    if (aiSeenScan.current === summary.scan_id) return;
    aiSeenScan.current = summary.scan_id;
    if (aiSettings?.auto) runAnalysis(summary.root_path);
  }, [phase, summary, aiSettings, runAnalysis]);

  const handleMenuAction = useCallback(
    async (action: MenuAction, target: MenuTarget) => {
      try {
        switch (action) {
          case "open":
            navigateToPath(target.path);
            break;
          case "reveal":
            await revealItem(target.path);
            break;
          case "copy-path":
            await copyText(target.path);
            setToast({ msg: "Path copied.", ts: Date.now() });
            break;
          case "copy-report":
            await copyFolderReport(target.path);
            break;
          case "save-export":
            await saveExport(target.path, "outline");
            break;
          case "copy-delete":
            await copyText(deleteCommand(target.path, target.isDir, platform.os));
            setToast({
              msg:
                `Delete command copied. Paste it in ${platform.terminal} to run it — ` +
                "DiskAudit itself never deletes anything.",
              danger: true,
              ts: Date.now(),
            });
            break;
        }
      } catch (e) {
        setToast({ msg: String(e), danger: true, ts: Date.now() });
      }
    },
    [navigateToPath, platform, copyFolderReport, saveExport]
  );

  // Keyboard: ⌘O browse, ⌘R rescan, Esc/Backspace/⌘↑ go up. (⌘F is handled
  // by the search bar; panels handle their own Esc in the capture phase.)
  const startScanRef = useRef(startScan);
  startScanRef.current = startScan;
  const browseRef = useRef(browse);
  browseRef.current = browse;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const inField =
        !!t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable);
      const cmd = e.metaKey || e.ctrlKey;
      if (cmd && e.key.toLowerCase() === "o") {
        e.preventDefault();
        if (phaseRef.current !== "scanning") browseRef.current();
        return;
      }
      if (cmd && e.key.toLowerCase() === "r") {
        e.preventDefault(); // also stops the webview from reloading
        if (phaseRef.current !== "scanning") startScanRef.current();
        return;
      }
      if (inField) return;
      if (
        e.key === "Escape" ||
        e.key === "Backspace" ||
        ((cmd || e.altKey) && e.key === "ArrowUp")
      ) {
        e.preventDefault();
        goUpOne();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goUpOne]);

  // Native menu events (File → Open Folder… / Rescan).
  useEffect(() => {
    const unsubs: Array<() => void> = [];
    listen<void>("menu://open-folder", () => {
      if (phaseRef.current !== "scanning") browseRef.current();
    }).then((u) => unsubs.push(u));
    listen<void>("menu://rescan", () => {
      if (phaseRef.current !== "scanning") startScanRef.current();
    }).then((u) => unsubs.push(u));
    return () => unsubs.forEach((u) => u());
  }, []);

  // Drop a folder from the file manager anywhere on the window to scan it.
  // (Dropping a file scans its enclosing folder — the backend resolves it.)
  const [dragOver, setDragOver] = useState(false);
  useEffect(() => {
    let unsub: (() => void) | null = null;
    onDragDrop({
      onDrop: (paths) => {
        setDragOver(false);
        const p = paths[0];
        if (p && phaseRef.current !== "scanning") {
          setPath(p);
          startScanRef.current(p);
        }
      },
      onEnter: () => setDragOver(true),
      onLeave: () => setDragOver(false),
    })
      .then((u) => {
        unsub = u;
      })
      .catch(() => {});
    return () => {
      if (unsub) unsub();
    };
  }, []);

  const current = view?.root ?? null;
  const showResults = (phase === "done" || phase === "scanning") && current;
  const showFdaHint =
    phase === "done" &&
    !fdaDismissed &&
    (summary?.permission_errors ?? 0) > 0;


  const rescanSame = phase === "done" && !!summary && samePath(summary.root_path, path);
  const unreadable = summary?.permission_errors ?? 0;

  return (
    <PlatformContext.Provider value={platform}>
    <div className="app-root" data-os={platform.os}>
      <header className="app-header">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true" />
          <div className="brand-text">
            <div className="brand-name">DiskAudit</div>
            <div className="brand-tag">See what fills your disk</div>
          </div>
        </div>
        <div className="path-controls">
          <input
            className="path-input"
            value={path}
            spellCheck={false}
            onChange={(e) => setPath(e.target.value)}
            placeholder={platform.pathPlaceholder}
            aria-label="Folder to scan"
            onKeyDown={(e) => {
              if (e.key === "Enter" && phase !== "scanning") startScan();
            }}
          />
          <button
            className="btn btn-ghost"
            onClick={browse}
            disabled={phase === "scanning"}
            title={`Choose a folder (${platform.mod("O")})`}
          >
            Choose folder…
          </button>
          {phase === "scanning" ? (
            <button
              className="btn btn-danger"
              onClick={cancel}
              disabled={cancelling}
            >
              {cancelling ? "Stopping…" : "Stop"}
            </button>
          ) : (
            <button
              className="btn btn-primary"
              onClick={startScan}
              disabled={!path}
              title={rescanSame ? `Rescan (${platform.mod("R")})` : "Scan (Enter)"}
            >
              {rescanSame ? "Rescan" : "Scan"}
            </button>
          )}
        </div>
      </header>

      {phase === "scanning" && (
        <div className="status-banner" role="status" aria-live="polite">
          <div className="spinner" />
          <div className="status-stats">
            <span>
              <strong>{formatNumber(progress.files)}</strong> files
            </span>
            <span>
              <strong>{formatNumber(progress.dirs)}</strong> folders
            </span>
            <span>
              <strong>{formatBytes(progress.bytes)}</strong> found
            </span>
            {progress.errors > 0 && (
              <span className="warn">
                <strong>{formatNumber(progress.errors)}</strong> unreadable
              </span>
            )}
          </div>
          <div className="status-current" title={progress.current}>
            {progress.current}
          </div>
        </div>
      )}

      {phase === "error" && (
        <div className="error-banner" role="alert">
          <strong>Scan failed:</strong> {errorMsg}
          {/permission|denied|not permitted/i.test(errorMsg) && (
            <div className="error-hint">{platform.unreadableHelp}</div>
          )}
        </div>
      )}

      {phase === "done" && summary?.cancelled && (
        <div className="notice-banner" role="status">
          Scan stopped early — showing what was found up to that point.{" "}
          <button className="link-btn" onClick={startScan}>
            Scan again
          </button>
        </div>
      )}
      {phase === "done" && summary?.root_note && (
        <div className="notice-banner info" role="note">
          {summary.root_note}
        </div>
      )}
      {phase === "done" && summary && (
        <div className="summary-bar">
          <div className="summary-main">
            <span className="summary-total">
              {formatBytes(summary.allocated_bytes)}
            </span>
            <span className="summary-total-label">
              on disk in <span className="mono">{summary.root_name}</span>
            </span>
          </div>
          {reclaim && reclaim.total > 0 && (
            <button
              className="summary-chip chip-good"
              onClick={() => setTab("reclaim")}
              title={
                reclaim.dup.status === "done"
                  ? "What could plausibly be freed, and why"
                  : "What could plausibly be freed (before duplicate detection)"
              }
            >
              ≈ {formatBytes(reclaim.total)} can be freed
              <span className="summary-more" aria-hidden="true">›</span>
            </button>
          )}
          <div className="summary-meta">
            <span>
              <strong>{formatNumber(summary.total_files)}</strong> files
            </span>
            <span>
              <strong>{formatNumber(summary.total_dirs)}</strong> folders
            </span>
            <span title="How long the scan took">
              scanned in {formatDuration(summary.elapsed_ms)}
            </span>
            {unreadable > 0 && (
              <button
                className="summary-chip chip-warn"
                onClick={() => setFdaDismissed(false)}
                title="Some items could not be read, so they are not counted"
              >
                {formatNumber(unreadable)} unreadable
              </button>
            )}
            {summary.skipped_total > 0 && (
              <button
                className="summary-chip"
                onClick={() => setShowSkipped(true)}
                title="What wasn't scanned, and why"
              >
                {formatNumber(summary.skipped_total)} not scanned
                <span className="summary-more" aria-hidden="true">›</span>
              </button>
            )}
          </div>
        </div>
      )}
      {showFdaHint && (
        <div className="notice-banner" role="status">
          <span>
            <strong>
              {formatNumber(unreadable)} item{unreadable === 1 ? "" : "s"}{" "}
              couldn't be read
            </strong>{" "}
            and {unreadable === 1 ? "is" : "are"} missing from the totals.{" "}
            {platform.unreadableHelp}
          </span>
          <span className="notice-actions">
            {platform.hasPrivacySettings && (
              <button
                className="link-btn"
                onClick={() => openFdaSettings().catch(() => {})}
              >
                Open settings
              </button>
            )}
            <button className="link-btn" onClick={() => setFdaDismissed(true)}>
              Dismiss
            </button>
          </span>
        </div>
      )}

      {showResults && (
        <>
          <div className="toolbar-row">
            <div className="view-tabs" role="tablist">
              <button
                className={`view-tab ${tab === "treemap" ? "active" : ""}`}
                onClick={() => setTab("treemap")}
                role="tab"
                aria-selected={tab === "treemap"}
              >
                Map
              </button>
              <button
                className={`view-tab ${tab === "stats" ? "active" : ""}`}
                onClick={() => setTab("stats")}
                role="tab"
                aria-selected={tab === "stats"}
                disabled={!summary}
                title={summary ? undefined : "Available when the scan finishes"}
              >
                File types
              </button>
              <button
                className={`view-tab ${tab === "reclaim" ? "active" : ""}`}
                onClick={() => setTab("reclaim")}
                role="tab"
                aria-selected={tab === "reclaim"}
                title="What could plausibly be freed, and why"
              >
                Free up space
                {reclaim && reclaim.total > 0 && phase === "done" && (
                  <span className="tab-badge">{formatBytes(reclaim.total)}</span>
                )}
              </button>
              <button
                className={`view-tab view-tab-ai ${tab === "ai" ? "active" : ""}`}
                onClick={() => setTab("ai")}
                role="tab"
                aria-selected={tab === "ai"}
                title="Optional: have an AI model sort what can go"
              >
                <span className="view-tab-ai-mark" aria-hidden="true">✦</span>
                Ask AI
                {analysis.status === "done" && analysis.analysis.items.length > 0 && (
                  <span className="tab-badge">{analysis.analysis.items.length}</span>
                )}
              </button>
            </div>
            <SearchBar
              enabled={phase === "done"}
              request={searchReq}
              onNavigate={navigateToPath}
              onContext={(t, x, y) => openContext(t, x, y, true)}
            />
          </div>
          {tab === "treemap" && (
            <>
              <div className="breadcrumbs" aria-label="Path navigation">
                {stack.length > 1 && (
                  <button
                    className="crumb back"
                    onClick={goUpOne}
                    title={`Go up one level (${platform.upKeys})`}
                    aria-label="Go up one level"
                  >
                    ←
                  </button>
                )}
                {stack.map((c, i) => (
                  <span key={c.path} className="crumb-row">
                    <button
                      className={`crumb ${
                        i === stack.length - 1 ? "current" : ""
                      }`}
                      onClick={() => goTo(i)}
                      title={c.path}
                    >
                      {i === 0 ? c.path : c.name}
                    </button>
                    {i < stack.length - 1 && (
                      <span className="crumb-sep">›</span>
                    )}
                  </span>
                ))}
                {current && (
                  <ExportMenu
                    folderName={current.name}
                    canSave={phase === "done"}
                    onCopyReport={() => copyFolderReport(current.path)}
                    onSave={(format) => saveExport(current.path, format)}
                  />
                )}
              </div>
              <main
                className={`treemap-main nav-${navDirRef.current}`}
                key={current.path + ":" + (view?.complete ? "c" : "l")}
              >
                <Treemap
                  root={current}
                  onDrillDown={drillDown}
                  highlight={highlight}
                  onContext={openContext}
                />
              </main>
            </>
          )}
          {tab === "stats" && summary && (
            <main className="stats-main">
              <Stats
                summary={summary}
                onContext={(t, x, y) => openContext(t, x, y, true)}
                onFileClick={(filePath) => {
                  const parent = parentPath(filePath);
                  if (parent) navigateToPath(parent, filePath);
                }}
                onExtClick={(ext) => setSearchReq({ ext, text: "" })}
                onCategoryClick={(cat) =>
                  setSearchReq({ category: cat as Category, text: "" })
                }
              />
            </main>
          )}
          {tab === "ai" && (
            <main className="stats-main">
              <Assistant
                settings={aiSettings}
                onSettings={setAiSettings}
                folder={current ? { path: current.path, name: current.name } : null}
                scanning={phase === "scanning"}
                state={analysis}
                os={platform.os}
                onAnalyze={runAnalysis}
                onPreview={async (p) => (await buildReport(invoke, p, aiContext())).report}
                onOpen={(item) => {
                  if (item.isDir) {
                    navigateToPath(item.path);
                  } else {
                    const parent = parentPath(item.path);
                    if (parent) navigateToPath(parent, item.path);
                  }
                }}
                onContext={(t, x, y) => openContext(t, x, y, true)}
                onToast={(msg, danger) => setToast({ msg, danger, ts: Date.now() })}
              />
            </main>
          )}
          {tab === "reclaim" && (
            <main className="stats-main">
              <Reclaim
                report={reclaim}
                scanning={phase === "scanning"}
                dupActive={dupActive}
                dupProgress={dupProgress}
                home={home}
                os={platform.os}
                onStartDup={startDup}
                onCancelDup={cancelDup}
                onNavigate={navigateToPath}
                onContext={(t, x, y) => openContext(t, x, y, true)}
                onToast={(msg, danger) =>
                  setToast({ msg, danger, ts: Date.now() })
                }
              />
            </main>
          )}
        </>
      )}

      {phase === "scanning" && !current && (
        <div className="empty-state">
          <h2>Scanning…</h2>
          <p>The map will appear as soon as the first results are in.</p>
        </div>
      )}

      {phase === "idle" && (
        <div className="welcome">
          <div className="welcome-card">
            <h1>Where did the space go?</h1>
            <p className="welcome-lede">
              Scan a folder and see everything in it as a map, sized by the
              space it takes on disk. The biggest blocks are your answer.
            </p>
            <div className="welcome-actions">
              <button className="btn btn-primary btn-lg" onClick={browse}>
                Choose a folder…
              </button>
              <span className="welcome-or">or drop a folder anywhere on this window</span>
            </div>
            <div className="quick-picks" aria-label="Quick scan targets">
              {platform.quickPicks.map((q) => (
                <button
                  key={q.path}
                  className="quick-pick"
                  title={q.hint}
                  onClick={() => {
                    setPath(q.path);
                    startScanRef.current(q.path);
                  }}
                >
                  <span className="quick-pick-label">{q.label}</span>
                  <span className="quick-pick-path">{q.hint}</span>
                </button>
              ))}
            </div>
            <p className="welcome-safe">
              <span className="welcome-safe-mark" aria-hidden="true" />
              DiskAudit only looks. It never changes, moves or deletes
              your files — cleaning up is always something you do yourself.
            </p>
          </div>
          {recents.length > 0 && (
            <div className="recents">
              <div className="recents-title">Recent scans</div>
              <div className="recents-list">
                {recents.map((r) => (
                  <button
                    key={r.path}
                    className="recent-chip"
                    title={`Scan ${r.path} again`}
                    onClick={() => {
                      setPath(r.path);
                      startScanRef.current(r.path);
                    }}
                  >
                    <span className="recent-path">{r.path}</span>
                    {r.bytes !== undefined && (
                      <span className="recent-size">{formatBytes(r.bytes)}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {listPath && (
        <ListPanel
          path={listPath}
          onClose={() => setListPath(null)}
          onOpenDir={openDirFromList}
          onContext={(t, x, y) => openContext(t, x, y, true)}
        />
      )}
      {showSkipped && summary && (
        <SkippedPanel summary={summary} onClose={() => setShowSkipped(false)} />
      )}
      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          target={ctxMenu.target}
          canOpen={ctxMenu.canOpen}
          onAction={handleMenuAction}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {toast && (
        <div
          className={`toast ${toast.danger ? "toast-danger" : ""}`}
          role="status"
          key={toast.ts}
        >
          {toast.msg}
        </div>
      )}
      {dragOver && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-inner">Drop a folder to scan it</div>
        </div>
      )}
    </div>
    </PlatformContext.Provider>
  );
}
