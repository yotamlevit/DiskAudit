// Folder report: a plain-text summary of one folder's disk usage, sized to be
// pasted into a chat, an issue, or an AI assistant.
//
// Like every other export it is CLIPBOARD TEXT ONLY — nothing is saved, sent
// or executed by the app. It contains no commands; anything that emits shell
// text belongs in shell.ts instead.
//
// The report is built from the same bounded view the treemap uses (get_view)
// plus the reclaim findings that sit inside the folder, so it costs one cheap
// query and can never grow past a few hundred lines however big the folder.

import { formatBytes, formatNumber } from "./format";
import { isWithin, samePath, sepOf } from "./nav";
import type { OsId, ReclaimReport, ViewNode, ViewPayload } from "./types";

/** What to ask get_view for when building a report. */
export const REPORT_DEPTH = 4;
export const REPORT_BUDGET = 600;

/** A child below this share of the report's folder is folded into its
 * parent's "smaller items" line (unless it is among the parent's first few). */
const MIN_SHARE = 0.005;
/** Children always listed per folder, however small. */
const KEEP_TOP = 3;
/** Same, for the report's own folder. */
const KEEP_TOP_ROOT = 12;
/** Hard cap on outline lines. */
const MAX_LINES = 260;
/** Cap on listed findings and duplicate groups. */
const MAX_FINDINGS = 40;
const MAX_DUP_GROUPS = 15;

export interface ReportMeta {
  /** The scan's root (the report's folder may be anywhere beneath it). */
  scanRoot: string;
  os: OsId;
  version: string;
  /** ISO timestamp of when the report was generated. */
  generatedAt: string;
}

const OS_NAME: Record<OsId, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

const SKIP_NOTE: Record<string, string> = {
  cloud_storage: "not scanned: cloud storage",
  other_volume: "not scanned: separate volume",
  firmlink_alias: "not scanned: counted at its usual location",
};

/** File names are arbitrary bytes. Keep each on one line so a name can never
 * break the outline's structure. */
function oneLine(name: string): string {
  let out = "";
  for (const ch of name) {
    const c = ch.codePointAt(0)!;
    out += c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029 ? "?" : ch;
  }
  return out;
}

function pct(part: number, whole: number): string {
  if (whole <= 0) return "";
  const p = (part / whole) * 100;
  if (p >= 99.95) return "100%";
  if (p > 0 && p < 0.1) return "<0.1%";
  return `${p.toFixed(1)}%`;
}

/** `path` relative to `root` when it is inside it; otherwise unchanged. */
function relativeTo(root: string, path: string): string {
  if (samePath(root, path)) return ".";
  if (!isWithin(root, path)) return path;
  const sep = sepOf(root);
  const base = root.endsWith(sep) ? root.length : root.length + 1;
  return path.slice(base);
}

interface Line {
  size: number;
  depth: number;
  text: string;
}

function outline(root: ViewNode): { lines: Line[]; truncated: boolean } {
  const lines: Line[] = [];
  let truncated = false;
  const sep = sepOf(root.path);

  const label = (n: ViewNode): string => {
    if (n.aggregated) {
      return `(${formatNumber(n.aggregated_count ?? 0)} smaller items)`;
    }
    let s = oneLine(n.name) + (n.is_dir ? sep : "");
    const notes: string[] = [];
    if (n.is_dir && n.file_count) {
      notes.push(`${formatNumber(n.file_count)} ${n.file_count === 1 ? "file" : "files"}`);
    }
    if (n.is_symlink) notes.push("link");
    if (n.skip_reason) notes.push(SKIP_NOTE[n.skip_reason] ?? "not scanned");
    if (n.error_count) notes.push(`${formatNumber(n.error_count)} unreadable`);
    if (notes.length) s += `  [${notes.join(", ")}]`;
    return s;
  };

  const walk = (node: ViewNode, depth: number) => {
    const kids = [...(node.children ?? [])].sort((a, b) => b.size - a.size);
    const keepTop = depth === 0 ? KEEP_TOP_ROOT : KEEP_TOP;
    let foldedSize = 0;
    let foldedCount = 0;
    let shown = 0;
    for (const k of kids) {
      const small = k.size < root.size * MIN_SHARE;
      if (k.aggregated || (small && shown >= keepTop) || lines.length >= MAX_LINES) {
        if (lines.length >= MAX_LINES && !k.aggregated) truncated = true;
        foldedSize += k.size;
        foldedCount += k.aggregated ? (k.aggregated_count ?? 0) : 1;
        continue;
      }
      shown++;
      lines.push({ size: k.size, depth: depth + 1, text: label(k) });
      if (k.is_dir && k.children?.length) {
        walk(k, depth + 1);
      } else if (k.is_dir && k.has_hidden_children) {
        lines.push({ size: -1, depth: depth + 2, text: "(contents not expanded)" });
      }
    }
    if (foldedCount > 0) {
      lines.push({
        size: foldedSize,
        depth: depth + 1,
        text: `(${formatNumber(foldedCount)} smaller items)`,
      });
    }
  };

  lines.push({ size: root.size, depth: 0, text: label({ ...root, name: root.path, is_dir: false }) });
  walk(root, 0);
  return { lines, truncated };
}

/** Build the report text for the folder at `view.root`. */
export function folderReport(
  view: ViewPayload,
  reclaim: ReclaimReport | null,
  meta: ReportMeta
): string {
  const root = view.root;
  const out: string[] = [];

  out.push(`# Disk usage report: ${oneLine(root.path)}`);
  out.push("");
  out.push(
    `- Total: ${formatBytes(root.size)} in ${formatNumber(root.file_count ?? 0)} files ` +
      `and ${formatNumber(root.dir_count ?? 0)} folders`
  );
  if (!samePath(root.path, meta.scanRoot)) {
    out.push(`- Part of a scan of: ${oneLine(meta.scanRoot)}`);
  }
  out.push(
    `- Sizes are space actually used on disk (${
      meta.os === "windows" ? "1 GB = 1024 MB" : "1 GB = 1000 MB"
    }); percentages are of this folder's total`
  );
  out.push(
    `- Generated by DiskAudit ${meta.version} on ${OS_NAME[meta.os]}, ${meta.generatedAt}`
  );
  if (!view.complete) {
    out.push("- NOTE: the scan was still running; all numbers are partial");
  } else if (view.cancelled) {
    out.push("- NOTE: the scan was stopped early; numbers are incomplete");
  }
  if (root.error_count) {
    out.push(
      `- ${formatNumber(root.error_count)} items could not be read (no permission) and are not counted`
    );
  }

  const { lines, truncated } = outline(root);
  const sizeW = Math.max(...lines.map((l) => (l.size < 0 ? 0 : formatBytes(l.size).length)));
  out.push("");
  out.push("## What takes the space");
  out.push("");
  out.push("Largest first. Indentation shows nesting; small items are grouped.");
  out.push("");
  out.push("````text");
  for (const l of lines) {
    const size = l.size < 0 ? "" : formatBytes(l.size);
    const share = l.size < 0 ? "" : pct(l.size, root.size);
    out.push(
      `${size.padStart(sizeW)}  ${share.padStart(5)}  ${"  ".repeat(l.depth)}${l.text}`
    );
  }
  out.push("````");
  if (truncated) {
    out.push("");
    out.push("The outline was cut short to keep this report small.");
  }

  // Findings inside this folder.
  const findings: { size: number; line: string }[] = [];
  let hiddenFindings = 0;
  for (const g of reclaim?.groups ?? []) {
    for (const it of g.items) {
      if (!isWithin(root.path, it.path)) continue;
      findings.push({
        size: it.size,
        line:
          `- ${formatBytes(it.size)}  ${oneLine(relativeTo(root.path, it.path))}` +
          `  (${g.label}; ${CONFIDENCE[g.confidence]}) ${oneLine(it.reason)}`,
      });
    }
    hiddenFindings += g.more_count ?? 0;
  }
  findings.sort((a, b) => b.size - a.size);

  const dups = (reclaim?.dup.groups ?? []).filter((g) =>
    g.copies.some((c) => isWithin(root.path, c.path))
  );

  if (findings.length || dups.length) {
    out.push("");
    out.push("## What DiskAudit flagged here");
    out.push("");
    out.push(
      "Detected by fixed rules (known cache, build and trash locations). " +
        "A hint to check, not a verdict; nothing has been deleted."
    );
    if (findings.length) {
      out.push("");
      for (const f of findings.slice(0, MAX_FINDINGS)) out.push(f.line);
      if (findings.length > MAX_FINDINGS) {
        out.push(`- … and ${formatNumber(findings.length - MAX_FINDINGS)} smaller findings`);
      }
    }
    if (dups.length) {
      out.push("");
      out.push("Identical files (verified by content):");
      out.push("");
      for (const g of dups.slice(0, MAX_DUP_GROUPS)) {
        out.push(
          `- ${oneLine(g.name)}: ${g.copies.length} copies, ${formatBytes(g.logical)} each, ` +
            `${formatBytes(g.reclaimable)} freed by keeping one`
        );
        for (const c of g.copies) {
          out.push(`  - ${oneLine(relativeTo(root.path, c.path))}`);
        }
      }
      if (dups.length > MAX_DUP_GROUPS) {
        out.push(`- … and ${formatNumber(dups.length - MAX_DUP_GROUPS)} more groups`);
      }
    }
    if (hiddenFindings > 0) {
      out.push("");
      out.push("Some smaller findings in this scan are not listed.");
    }
  }

  return out.join("\n") + "\n";
}

const CONFIDENCE: Record<string, string> = {
  safe: "regenerates if deleted",
  careful: "gone for good if deleted",
  hint: "only a hint",
};
