// End-to-end smoke test of the whole frontend against the dev mock backend
// (src/devMock.ts): scan → streaming summary → treemap → drill → breadcrumbs.
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import App from "../App";

// Vitest globals are off, so testing-library can't auto-register cleanup;
// without this every test keeps the previous App mounted.
afterEach(cleanup);

describe("App (against mock backend)", () => {
  test("idle → scan → map renders → drill down and back", async () => {
    render(<App />);

    // Welcome screen: the pitch, one obvious action, one-click targets and
    // the read-only promise.
    await screen.findByText("Where did the space go?");
    expect(screen.getByRole("button", { name: "Choose a folder…" })).toBeTruthy();
    await screen.findByText("Home folder");
    expect(screen.getByText("Downloads")).toBeTruthy();
    expect(screen.getByText(/never changes, moves or deletes/)).toBeTruthy();

    // Path is prefilled from platform_info; Scan becomes enabled.
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);

    // Scanning phase streams progress.
    expect((await screen.findAllByText(/Scanning|files/)).length).toBeGreaterThan(0);

    // Mock scan takes ~3s; summary bar appears when done.
    await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });
    expect(screen.getByText(/on disk in/)).toBeTruthy();

    // Skipped territory is surfaced.
    expect(screen.getByText(/not scanned/)).toBeTruthy();

    // The treemap rendered blocks; folder headers include top-level dirs.
    await waitFor(() => {
      expect(document.querySelector(".treemap-svg")).toBeTruthy();
      expect(screen.getAllByText("Movies").length).toBeGreaterThan(0);
    });

    // Drill into Movies via its aria-labelled block.
    const movies = document.querySelector(
      'g[aria-label^="Movies"]'
    ) as SVGGElement;
    expect(movies).toBeTruthy();
    fireEvent.click(movies);

    // Breadcrumbs now show root + Movies, and a back button exists.
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Go up one level" })
      ).toBeTruthy();
      expect(screen.getByTitle("/Users/you/Movies")).toBeTruthy();
    });

    // Go back up.
    fireEvent.click(screen.getByRole("button", { name: "Go up one level" }));
    await waitFor(() =>
      expect(screen.queryByTitle("/Users/you/Movies")).toBeNull()
    );

    // Statistics tab is linked and populated.
    fireEvent.click(screen.getByRole("tab", { name: "File types" }));
    await screen.findByText("By category");
    await screen.findByText("Largest files");
  }, 30000);

  test("search finds files and context menu offers the three actions", async () => {
    render(<App />);
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);
    await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

    // Search: type a query, get ranked results.
    const search = screen.getByPlaceholderText(/Search files and folders/);
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: "movies" } });
    await waitFor(
      () => {
        expect(
          document.querySelectorAll(".search-row").length
        ).toBeGreaterThan(0);
      },
      { timeout: 5000 }
    );

    // Context menu on a search result.
    const row = document.querySelector(".search-row") as HTMLElement;
    fireEvent.contextMenu(row, { clientX: 100, clientY: 100 });
    await screen.findByText("Reveal in Finder");
    await screen.findByText("Copy Path");
    await screen.findByText("Copy Delete Command");
    expect(screen.getByText(/never deletes anything/)).toBeTruthy();

    // Copy Path puts the path on the (mock) clipboard and shows a toast.
    fireEvent.click(screen.getByText("Copy Path"));
    await screen.findByText("Path copied.");
  }, 30000);

  test("reclaimable tab: headline, groups, explicit selection, script modal", async () => {
    render(<App />);
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);
    await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

    // The headline metric appears in the summary bar; clicking opens the tab.
    const cell = await screen.findByTitle(
      "What could plausibly be freed (before duplicate detection)"
    );
    expect(cell.textContent).toContain("can be freed");
    fireEvent.click(cell);
    await screen.findByText(/could be freed/);

    // Groups arrive sorted by size with visible confidence classes.
    await screen.findByText("App caches");
    expect(screen.getByText("Build artifacts")).toBeTruthy();
    expect(screen.getByText("Used installers")).toBeTruthy();
    expect(screen.getAllByText(/Safe · comes back by itself/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Careful · gone for good/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Hint · review first/).length).toBeGreaterThan(0);
    // Findings explain themselves.
    expect(screen.getByText(/npm \/ yarn \/ pnpm install/)).toBeTruthy();

    // Selection starts empty; the script action is locked until it isn't.
    expect(screen.getByText(/Nothing is ever pre-selected/)).toBeTruthy();
    const scriptBtn = screen.getByRole("button", {
      name: "Create cleanup script…",
    }) as HTMLButtonElement;
    expect(scriptBtn.disabled).toBe(true);

    // Select-all exists ONLY on regenerable groups — never on gone-forever.
    const selAlls = screen.getAllByText("Select all in this group");
    expect(selAlls.length).toBe(2); // App caches + Build artifacts
    const trashGroup = screen.getByText("Trash").closest(".reclaim-group")!;
    expect(trashGroup.textContent).not.toContain("Select all in this group");

    // Explicit per-row selection updates the running readout.
    fireEvent.click(screen.getByLabelText("Select node_modules"));
    fireEvent.click(screen.getByLabelText("Select target"));
    await waitFor(() => {
      const info = document.querySelector(".reclaim-footer-info");
      expect(info?.textContent).toMatch(/2\s*selected — would\s*free/);
    });

    // The script modal: Trash is the default, dry-run is stated, and the
    // permanent variant is a visible, explicit alternative.
    expect(scriptBtn.disabled).toBe(false);
    fireEvent.click(scriptBtn);
    await screen.findByText("Create cleanup script");
    expect(screen.getByText("Move to Trash")).toBeTruthy();
    expect(screen.getByText("Delete permanently")).toBeTruthy();
    expect(screen.getByText(/preview by default/)).toBeTruthy();
    const copyBtn = screen.getByRole("button", {
      name: /Copy move-to-Trash script/,
    });
    fireEvent.click(copyBtn);
    await screen.findByText(/Cleanup script copied/);
  }, 30000);

  test("duplicate pass: explicit start, progress, kept copy excluded", async () => {
    render(<App />);
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);
    await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

    fireEvent.click(screen.getByRole("tab", { name: /Free up space/ }));
    // Duplicates are a separate, explicitly-triggered pass.
    const findBtn = await screen.findByRole("button", {
      name: "Find duplicates",
    });
    expect(screen.getByText(/reads file contents/)).toBeTruthy();
    fireEvent.click(findBtn);

    // It reports its own progress, then verified groups.
    await waitFor(
      () => {
        const name = document.querySelector(".reclaim-dup-name");
        expect(name?.textContent).toBe("export-final.jpg");
      },
      { timeout: 10000 }
    );
    // The kept copy is visibly excluded from the number and unselectable.
    expect(screen.getByText("kept — not counted")).toBeTruthy();
    expect(
      screen.queryByLabelText("Select copy /Users/you/Pictures/export-final.jpg")
    ).toBeNull();
    expect(
      screen.getByLabelText("Select copy /Users/you/Documents/export-final.jpg")
    ).toBeTruthy();
    // Keep-one accounting is spelled out.
    expect(screen.getByText(/one copy stays/)).toBeTruthy();
  }, 30000);

  test("skipped panel opens with explanations", async () => {
    render(<App />);
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);
    await waitFor(() => screen.getByText(/not scanned/), { timeout: 15000 });

    fireEvent.click(screen.getByTitle("What wasn't scanned, and why"));
    await screen.findByText("Cloud storage");
    await screen.findByText("/Users/you/Library/CloudStorage");
  }, 30000);

  test("Copy report puts a bounded text report of the current folder on the clipboard", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      render(<App />);
      const scanBtn = await screen.findByRole("button", { name: "Scan" });
      await waitFor(() =>
        expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
      );
      fireEvent.click(scanBtn);
      await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

      fireEvent.click(screen.getByRole("button", { name: "Export ▾" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Copy summary/ }));
      await screen.findByText(/Report for .* copied/);
      const copied = log.mock.calls
        .filter((c) => c[0] === "[mock] copy to clipboard:")
        .map((c) => String(c[1]))
        .pop()!;
      expect(copied).toContain("# Disk usage report: /Users/you");
      expect(copied).toContain("## What takes the space");
      // The mock scan has findings inside the home folder.
      expect(copied).toContain("## What DiskAudit flagged here");
      // A report is text to read, never something to run.
      expect(copied).not.toMatch(/rm -rf|Remove-Item|gio trash/);
      expect(copied.split("\n").length).toBeLessThan(400);
    } finally {
      log.mockRestore();
    }
  }, 30000);

  test("Export menu offers the summary and the three complete saves", async () => {
    render(<App />);
    const scanBtn = await screen.findByRole("button", { name: "Scan" });
    await waitFor(() =>
      expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
    );
    fireEvent.click(scanBtn);
    await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

    fireEvent.click(screen.getByRole("button", { name: "Export ▾" }));
    expect(screen.getByRole("menuitem", { name: /Copy summary/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Save folders only/ })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /Save as spreadsheet/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /Save full outline/ }));
    // The backend reports where the file went and how much is in it.
    await screen.findByText(/Saved [\d,]+ items .* to .*disk usage\.md/);
    // The menu closes after a choice.
    expect(screen.queryByRole("menu", { name: "Export this folder" })).toBeNull();
  }, 30000);

  test("Ask AI: set up a provider, analyze, and see verdicts checked against the scan", async () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, String(v)),
      removeItem: (k: string) => void data.delete(k),
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      render(<App />);
      const scanBtn = await screen.findByRole("button", { name: "Scan" });
      await waitFor(() =>
        expect((scanBtn as HTMLButtonElement).disabled).toBe(false)
      );
      fireEvent.click(scanBtn);
      await waitFor(() => screen.getByText(/scanned in/), { timeout: 15000 });

      fireEvent.click(screen.getByRole("tab", { name: /Ask AI/ }));
      // Not set up yet: nothing can be sent anywhere.
      expect(screen.queryByRole("button", { name: /^Analyze/ })).toBeNull();
      await screen.findByText("1. Choose where the model runs");

      // Claude is preselected; Connect needs a key.
      const connect = screen.getByRole("button", { name: "Connect" }) as HTMLButtonElement;
      expect(connect.disabled).toBe(true);
      fireEvent.change(screen.getByPlaceholderText("Paste your key"), {
        target: { value: "sk-test" },
      });
      fireEvent.click(connect);
      await screen.findByText(/Connected\. 3 models available\./);
      // The provider's default model is preselected from the fetched list.
      expect(
        (screen.getByPlaceholderText("Type to search the list") as HTMLInputElement).value
      ).toBe("claude-opus-5-5");
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      // Configured: the destination is stated before anything is sent, and
      // automatic analysis is off.
      await screen.findByText(/Sends folder and file names and their sizes to api\.anthropic\.com/);
      expect(
        (screen.getByLabelText("Analyze automatically after every scan") as HTMLInputElement).checked
      ).toBe(false);
      expect(log.mock.calls.some((c) => c[0] === "[mock] ai request:")).toBe(false);

      // "See exactly what is sent" shows the report text itself.
      fireEvent.click(screen.getByRole("button", { name: "See exactly what is sent" }));
      const preview = await screen.findByLabelText("Text that will be sent");
      expect(preview.textContent).toContain("# Disk usage report: /Users/you");

      fireEvent.click(screen.getByRole("button", { name: /^Analyze/ }));
      await screen.findByText("Safe to remove", undefined, { timeout: 5000 });
      // What was sent is what the preview showed: the report, and no key.
      const sent = String(log.mock.calls.find((c) => c[0] === "[mock] ai request:")![1]);
      expect(sent).toContain("# Disk usage report: /Users/you");
      expect(sent).not.toContain("sk-test");

      expect(screen.getByText("Check first")).toBeTruthy();
      expect(screen.getByText("Leave alone")).toBeTruthy();
      expect(screen.getByText("Application caches are rebuilt on demand.")).toBeTruthy();
      // The made-up item is dropped and that is disclosed.
      expect(screen.queryByText("Not a real item.")).toBeNull();
      expect(screen.getByText(/1 suggestion left out because they matched nothing in the scan/)).toBeTruthy();
      expect(screen.getByText(/it can be\s+wrong/)).toBeTruthy();

      // Agents: copy-paste setup that points at this program's --mcp mode.
      // It sits beside the model setup, with Claude Code shown first.
      await screen.findByText(
        "claude mcp add --scope user diskaudit -- '/Applications/DiskAudit.app/Contents/MacOS/diskaudit' --mcp"
      );

      fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
      await screen.findByText(/\[mcp_servers\.diskaudit\]/);

      // Disconnect forgets the key.
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      expect(data.has("diskaudit.ai.v1")).toBe(false);
      await screen.findByText("1. Choose where the model runs");
    } finally {
      log.mockRestore();
      vi.unstubAllGlobals();
    }
  }, 40000);
});
