# Connecting an AI agent (MCP)

If you already use an AI agent — Claude Code, Codex, Cursor, Claude Desktop
or another that supports the Model Context Protocol — you can connect it to
DiskAudit. The agent can then scan folders and look through the results by
itself, and you ask it questions in its own chat:

> Use DiskAudit to scan my home folder and tell me what I can safely remove.

No API key is needed in DiskAudit for this. The agent uses its own model.

![Agent setup in the Ask AI tab](screenshots/agents.png)

## Set it up

1. In DiskAudit, open **Ask AI**. The right-hand column is **Or ask your
   own AI agent**.
2. Choose your agent and press **Copy**.
3. Paste it where that section says:

   | Agent | What you paste, and where |
   | --- | --- |
   | Claude Code | A command. Run it once in a terminal |
   | Codex | A block for `~/.codex/config.toml` |
   | Cursor, Claude Desktop and others | A JSON block for the app's MCP settings file |

4. Restart the agent, or start a new session in it.

The text DiskAudit gives you already contains the location of DiskAudit on
your computer. If you later move DiskAudit or install it somewhere else,
repeat these steps.

### Doing it by hand

The agent needs to start the DiskAudit program with the argument `--mcp`.
The program is at:

| System | Location |
| --- | --- |
| macOS | `/Applications/DiskAudit.app/Contents/MacOS/diskaudit` |
| Windows | `diskaudit.exe` in the folder DiskAudit was installed to |
| Linux | Usually `/usr/bin/diskaudit`, or the `.AppImage` file itself |

For example, for Claude Code on macOS:

```bash
claude mcp add --scope user diskaudit -- /Applications/DiskAudit.app/Contents/MacOS/diskaudit --mcp
```

and for agents configured with JSON:

```json
{
  "mcpServers": {
    "diskaudit": {
      "command": "/Applications/DiskAudit.app/Contents/MacOS/diskaudit",
      "args": ["--mcp"]
    }
  }
}
```

## What the agent can do

Eight tools, all read-only:

| Tool | What it does |
| --- | --- |
| `scan` | Scans a folder and returns totals and the largest items |
| `folder` | Shows what takes the space in a folder, as an outline |
| `list_folder` | Lists everything directly inside one folder, in pages |
| `search` | Finds files and folders by name, type, or minimum size |
| `file_types` | Breaks the scan down by kind of file |
| `unreadable_locations` | Lists what the scan was not allowed to read, why, and how to grant access |
| `cleanup_candidates` | Lists what DiskAudit's rules flagged, with reasons |
| `find_duplicates` | Finds identical files by comparing their contents |

There is no tool that deletes, moves, writes or runs anything, and there
never will be. If the agent decides something should be deleted, it has to
use its own tools to do that, and your agent's own permission prompts apply.
DiskAudit tells the agent to explain what it wants to delete and get your
agreement first; whether it does is up to the agent and how you have
configured it.

The DiskAudit window does not need to be open. The agent starts its own
copy in the background, with no window, and that copy stops when the agent
does. Scans made by the agent do not appear in the DiskAudit window, and
the other way round.

## When the agent cannot see everything

A scan can only count what it is allowed to read. When something is
blocked, the scan result tells the agent three things, so it can report
facts instead of guessing:

- **How full the disk is, and how much of that the scan could count.** If
  there is a gap, it says what the gap can consist of (unreadable folders,
  other volumes on the same disk such as swap, and space only the system
  can see) and that DiskAudit cannot tell how it divides between them.
- **Which folders were blocked, by name**, in two groups:
  - blocked by macOS privacy protection — you can allow these;
  - readable only by the system or another account — these stay closed;
    DiskAudit never asks for administrator rights.
- **Exactly what to do**, which the agent should pass on to you:
  1. Open **System Settings → Privacy & Security → Full Disk Access**.
  2. Turn it on for **the app the agent runs in** — your terminal, or your
     editor. The scan result names it when it can tell.
  3. Quit and reopen that app, then ask the agent to scan again.

Turning on Full Disk Access for *DiskAudit* does not help in this case.
macOS applies the permissions of the app that started the scan, and when an
agent starts DiskAudit, that is the agent's app. (When you scan from the
DiskAudit window, it is DiskAudit itself, and the banner there says so.)

Neither DiskAudit nor the agent can turn this on for you: macOS only lets
you do it, in System Settings.

## Things to know

- **Scans take time.** Roughly a minute per million files. Ask the agent to
  scan the specific folder you care about, not the whole disk, when you can.
  An agent with a short tool time limit may give up on a very large scan.
- **`find_duplicates` reads file contents** (read-only) and can take minutes.
- **What the agent sees goes to the agent's model.** Folder and file names
  from your disk become part of its conversation, under that agent's privacy
  terms. DiskAudit itself sends nothing anywhere.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| The agent does not list DiskAudit's tools | Restart the agent. Check that the path in its settings points at where DiskAudit is now |
| "Nothing has been scanned yet" | The agent called another tool before `scan`. Ask it to scan a folder first |
| "… is not a folder inside the current scan" | The agent asked about a folder outside what it scanned. Ask it to scan that folder |
| A scan never finishes | The folder is very large, or the agent's time limit is short. Scan a subfolder |

To check the connection yourself, run the program with `--mcp` in a
terminal and paste this line; it should answer with one line of JSON
listing the tools:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
```

Press Ctrl+D (Ctrl+Z then Enter on Windows) to stop it.

## What has and has not been tested

The server is covered by automated tests on macOS, Windows and Linux, and
the macOS app's `--mcp` mode has been driven by a scripted client through a
real whole-disk scan and used from Claude Code. As of 1.3 it has **not**
been tried with the other agents listed here,
and the setup text for Codex and for JSON-configured agents follows those
tools' documented formats without having been run. If your agent needs
something different, the "by hand" section above has what it needs.
