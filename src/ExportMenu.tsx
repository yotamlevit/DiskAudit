import { useEffect, useRef, useState } from "react";

export type SaveFormat = "outline" | "folders" | "csv";

interface ExportMenuProps {
  /** Name of the folder the menu acts on (the one open in the map). */
  folderName: string;
  /** Full exports need cached totals: only after the scan has finished. */
  canSave: boolean;
  onCopyReport: () => void;
  onSave: (format: SaveFormat) => void;
}

/** "Export" above the map: a short summary to the clipboard, or everything
 * to a file the user chooses. */
export default function ExportMenu({
  folderName,
  canSave,
  onCopyReport,
  onSave,
}: ExportMenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const pick = (fn: () => void) => {
    setOpen(false);
    fn();
  };
  const saveHint = canSave ? undefined : "Available when the scan finishes";

  return (
    <div className="export-wrap" ref={ref}>
      <button
        className="crumb crumb-action"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        title={`Export what is in “${folderName}”`}
      >
        Export ▾
      </button>
      {open && (
        <div className="export-menu" role="menu" aria-label="Export this folder">
          <div className="export-menu-head">Summary — fits in a chat</div>
          <button className="ctx-item" role="menuitem" onClick={() => pick(onCopyReport)}>
            Copy summary
            <span className="ctx-subtext">
              The largest items, a few hundred lines at most. Small items are
              grouped and counted, so the sizes still add up.
            </span>
          </button>
          <div className="ctx-sep" />
          <div className="export-menu-head">Everything — saved to a file</div>
          <button
            className="ctx-item"
            role="menuitem"
            disabled={!canSave}
            title={saveHint}
            onClick={() => pick(() => onSave("outline"))}
          >
            Save full outline…
            <span className="ctx-subtext">
              Every folder and every file, as indented text (.md).
            </span>
          </button>
          <button
            className="ctx-item"
            role="menuitem"
            disabled={!canSave}
            title={saveHint}
            onClick={() => pick(() => onSave("folders"))}
          >
            Save folders only…
            <span className="ctx-subtext">
              Every folder, with each folder's files added up. Much smaller;
              usually the best one to give an AI (.md).
            </span>
          </button>
          <button
            className="ctx-item"
            role="menuitem"
            disabled={!canSave}
            title={saveHint}
            onClick={() => pick(() => onSave("csv"))}
          >
            Save as spreadsheet…
            <span className="ctx-subtext">
              One row per folder and file, with exact bytes and dates (.csv).
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
