# Exporting a folder

An export turns what DiskAudit knows about a folder into text you can read,
share, or hand to an AI. There are two kinds:

- a **summary**, copied to the clipboard, that is short enough to paste into
  a chat;
- a **complete export**, saved to a file, that lists everything.

![The Export menu](screenshots/export.png)

## Where to find it

- **Export** at the right end of the path bar above the map. It acts on the
  folder you are looking at. Open a subfolder in the map first to export
  just that subfolder.
- **Right-click any folder** — in the map, in search results, or in a list —
  for **Copy Folder Report** (the summary) and **Save Full Export…** (the
  full outline). This works on any folder without opening it.

The summary works while a scan is still running (it says the numbers are
partial). The complete exports are available once the scan has finished.

## Which one to use

| Export | Contains | Typical size | Good for |
| --- | --- | --- | --- |
| Copy summary | The largest items, four levels deep; the rest grouped | At most a few hundred lines | Pasting into a chat or an issue |
| Save folders only | Every folder; each folder's files added up into one line | One line per folder | Giving an AI the whole picture |
| Save full outline | Every folder and every file | One line per item | Reading, searching, keeping a record |
| Save as spreadsheet | Every folder and every file, with exact bytes and dates | One row per item | Sorting and filtering in a spreadsheet |

All four agree with each other and with the map: sizes are the space
actually used on disk, largest first.

### Copy summary

Copies a Markdown report to the clipboard. Nothing is saved. It contains:

- the folder's total size, file count and folder count;
- an indented outline of its largest contents, each with its size and its
  share of the folder;
- anything the [Free up space](../README.md#free-up-space) rules flagged
  inside the folder, with the reason.

To stay short, the summary groups small items. A folder always shows at
least its three largest children; beyond that, anything under 0.5% of the
exported folder is folded into a line such as `(1,204 smaller items)` that
carries their combined size. **Nothing is left out of the totals** — the
lines of a folder always add up to that folder — but small items are not
named. When you need every name, use a complete export.

### Save folders only

Writes a Markdown file listing **every folder**, however small. The files
directly inside each folder are added up into one line, for example
`(312 files directly in this folder)`. Sizes still add up exactly.

This is usually the best file to give an AI: for a folder with a million
files it is tens of thousands of lines, not a million, and it still shows
where every byte is.

### Save full outline

Writes a Markdown file listing **every folder and every file**. Nothing is
grouped. For a large folder this file is large: expect roughly 60–100 bytes
per item, so a million files is on the order of 80 MB. That is too big for
most AI chats; use it for searching and record-keeping.

### Save as spreadsheet

Writes a CSV file with one row per folder and file:

| Column | Meaning |
| --- | --- |
| `path` | Full path |
| `kind` | `folder`, `file`, `link`, or `folder (not scanned)` |
| `size_bytes` | Space used on disk, in bytes. For a folder, everything inside it |
| `files`, `folders` | For folders: how many files and folders are inside, at any depth |
| `modified_utc` | For files: last modified time, in UTC |

Folder rows include their contents, so **add up only the `file` rows** if
you total the column yourself. On macOS and Linux the folder total is
slightly higher than that sum, because folders themselves occupy a little
space.

## Giving an export to an AI

1. Open the folder you are curious about in the map.
2. Choose **Export → Copy summary** and paste it into the chat, with a
   question such as *"What here is safe to delete, and what should I leave
   alone?"*
3. If the AI needs more detail about a part of it, open that subfolder and
   copy its summary too, or save **folders only** and attach the file.

DiskAudit can also do this for you: see [AI analysis](ai-analysis.md), or
[connect an agent](agents-mcp.md) that can look around by itself.

## Privacy

An export lists **file and folder names**. It never contains file contents.
Names can still be revealing (project names, client names, document
titles), so read an export before you paste it somewhere public.

Exporting sends nothing anywhere. The summary goes to your clipboard; a
complete export goes to the file you choose.

## What DiskAudit writes

A complete export is the only file DiskAudit ever writes. It opens your
system's Save dialog and writes to the location you pick there — nowhere
else, and never without that dialog. If you pick an existing file, the
system asks whether to replace it, as it does in any app.

## Limits

- Complete exports need a finished scan.
- Folders that a scan [deliberately skips](../README.md#what-a-scan-deliberately-skips)
  (cloud storage, other volumes) appear with a note and a size of zero.
- Items that could not be read (no permission) are counted in a note at the
  top, not listed.
- File names containing line breaks are shown with `?` in place of the line
  break in the outlines. The spreadsheet keeps them exactly.
