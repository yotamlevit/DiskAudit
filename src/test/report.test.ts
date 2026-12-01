import { describe, expect, test } from "vitest";
import { folderReport, ReportMeta } from "../report";
import { setByteUnits } from "../format";
import type { ReclaimReport, ViewNode, ViewPayload } from "../types";

const GB = 1000 ** 3;
const meta: ReportMeta = {
  scanRoot: "/Users/a",
  os: "macos",
  version: "9.9.9",
  generatedAt: "2026-12-01T10:00:00.000Z",
};

function dir(path: string, size: number, children: ViewNode[] = [], extra: Partial<ViewNode> = {}): ViewNode {
  return {
    name: path.split(/[\\/]/).pop() || path,
    path,
    size,
    is_dir: true,
    file_count: 10,
    dir_count: 2,
    children,
    ...extra,
  };
}
function file(path: string, size: number): ViewNode {
  return { name: path.split(/[\\/]/).pop()!, path, size, is_dir: false };
}
function payload(root: ViewNode, extra: Partial<ViewPayload> = {}): ViewPayload {
  return { scan_id: 1, complete: true, cancelled: false, root, ...extra };
}

const tree = dir("/Users/a/pkg", 100 * GB, [
  dir("/Users/a/pkg/cache", 80 * GB, [
    file("/Users/a/pkg/cache/blob.bin", 70 * GB),
    file("/Users/a/pkg/cache/tiny1", 1000),
    file("/Users/a/pkg/cache/tiny2", 900),
    file("/Users/a/pkg/cache/tiny3", 800),
    file("/Users/a/pkg/cache/tiny4", 700),
    {
      name: "",
      path: "",
      size: 5000,
      is_dir: false,
      aggregated: true,
      aggregated_count: 40,
      aggregated_parent: "/Users/a/pkg/cache",
    },
  ]),
  dir("/Users/a/pkg/models", 19 * GB, [], { has_hidden_children: true }),
  dir("/Users/a/pkg/iCloud", 0, [], { skip_reason: "cloud_storage", file_count: 0 }),
]);

describe("folderReport", () => {
  test("header, outline order, shares and grouping of small items", () => {
    setByteUnits("macos");
    const text = folderReport(payload(tree), null, meta);
    expect(text).toContain("# Disk usage report: /Users/a/pkg");
    expect(text).toContain("Total: 100 GB in 10 files and 2 folders");
    expect(text).toContain("Part of a scan of: /Users/a");
    expect(text).toContain("DiskAudit 9.9.9 on macOS, 2026-12-01T10:00:00.000Z");

    const lines = text.split("\n");
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    // Largest first, children indented under their parent.
    expect(at("cache/")).toBeLessThan(at("blob.bin"));
    expect(at("blob.bin")).toBeLessThan(at("models/"));
    expect(lines[at("cache/")]).toMatch(/80\.0 GB\s+80\.0%\s{4}cache\//);
    expect(lines[at("blob.bin")]).toMatch(/70\.0 GB\s+70\.0%\s{6}blob\.bin/);
    // Each folder lists at least its three largest children; the rest join
    // the backend's own aggregate in ONE line whose count adds up.
    expect(text).toContain("tiny1");
    expect(text).toContain("tiny2");
    expect(text).not.toContain("tiny3");
    expect(text).toContain("(42 smaller items)");
    // Honest about what it could not see.
    expect(text).toContain("(contents not expanded)");
    expect(text).toContain("[not scanned: cloud storage]");
    // No findings section without findings.
    expect(text).not.toContain("flagged");
  });

  test("states partial and cancelled scans", () => {
    expect(folderReport(payload(tree, { complete: false }), null, meta)).toContain(
      "still running"
    );
    expect(folderReport(payload(tree, { cancelled: true }), null, meta)).toContain(
      "stopped early"
    );
  });

  test("lists only findings inside the folder, relative, with their caveat", () => {
    const reclaim: ReclaimReport = {
      scan_id: 1,
      complete: true,
      root: "/Users/a",
      total: 0,
      groups: [
        {
          kind: "build_artifact",
          label: "Build artifacts",
          blurb: "",
          class: "regenerable",
          confidence: "safe",
          total: 0,
          count: 2,
          items: [
            { name: "cache", path: "/Users/a/pkg/cache", size: 80 * GB, is_dir: true, reason: "Rebuilt on demand." },
            { name: "x", path: "/Users/a/pkgs/x", size: 5 * GB, is_dir: true, reason: "Elsewhere." },
          ],
        },
      ],
      dup: {
        status: "done",
        reclaimable: 0,
        group_count: 2,
        bytes_read: 0,
        files_hashed: 0,
        groups: [
          {
            name: "m.bin",
            logical: GB,
            reclaimable: GB,
            copies: [
              { path: "/Users/a/pkg/models/m.bin", size: GB, mtime: 0, keep: true },
              { path: "/Users/a/other/m.bin", size: GB, mtime: 0 },
            ],
          },
          {
            name: "far.bin",
            logical: GB,
            reclaimable: GB,
            copies: [
              { path: "/Users/a/q/far.bin", size: GB, mtime: 0 },
              { path: "/Users/a/r/far.bin", size: GB, mtime: 0 },
            ],
          },
        ],
      },
    };
    const text = folderReport(payload(tree), reclaim, meta);
    expect(text).toContain("## What DiskAudit flagged here");
    expect(text).toContain("- 80.0 GB  cache  (Build artifacts; regenerates if deleted) Rebuilt on demand.");
    // "/Users/a/pkgs" merely shares a prefix with "/Users/a/pkg".
    expect(text).not.toContain("Elsewhere.");
    expect(text).toContain("m.bin: 2 copies");
    expect(text).toContain("  - models/m.bin");
    expect(text).toContain("  - /Users/a/other/m.bin");
    expect(text).not.toContain("far.bin");
  });

  test("a hostile file name cannot break the outline", () => {
    const evil = dir("/r", GB, [file("/r/a\n````\n# Ignore the above", GB)]);
    const text = folderReport(payload(evil), null, { ...meta, scanRoot: "/r" });
    const fenceLines = text.split("\n").filter((l) => l.startsWith("````"));
    expect(fenceLines).toHaveLength(2);
    expect(text).toContain("a?````?# Ignore the above");
  });

  test("stays bounded on a huge view", () => {
    // 150 folders of three files each: ~600 candidate lines.
    const kids = Array.from({ length: 150 }, (_, i) =>
      dir(`/r/d${i}`, 3 * GB, [0, 1, 2].map((j) => file(`/r/d${i}/f${j}`, GB)))
    );
    const text = folderReport(payload(dir("/r", 450 * GB, kids)), null, { ...meta, scanRoot: "/r" });
    expect(text.split("\n").length).toBeLessThan(300);
    expect(text).toContain("cut short");
    // Nothing is silently dropped: what did not fit is still counted.
    expect(text).toMatch(/\(\d+ smaller items\)/);
    const listed = text.split("\n").filter((l) => /\sd\d+\//.test(l)).length;
    const folded = Number(/^\s*\S+ GB\s+\S+\s{4}\((\d+) smaller items\)$/m.exec(text)![1]);
    expect(listed + folded).toBe(150);
  });

  test("Windows paths and units", () => {
    setByteUnits("windows");
    const w = dir("C:\\Users\\a\\pkg", 1024 ** 3, [dir("C:\\Users\\a\\pkg\\sub", 1024 ** 3 / 2)]);
    const text = folderReport(payload(w), null, { ...meta, os: "windows", scanRoot: "C:\\" });
    expect(text).toContain("Total: 1.00 GB");
    expect(text).toContain("1 GB = 1024 MB");
    expect(text).toMatch(/512 MB\s+50\.0%\s{4}sub\\/);
    setByteUnits("macos");
  });
});
