# Connecting an AI agent (MCP)

If you already use an AI agent — Claude Code, Codex, Cursor, Claude Desktop
or another that supports the Model Context Protocol — you can connect it to
DiskAudit. The agent can then scan folders and look through the results by
itself, and you ask it questions in its own chat:

> Use DiskAudit to scan my home folder and tell me what I can safely remove.

No API key is needed in DiskAudit for this. The agent uses its own model.

![Agent setup in the Ask AI tab](screenshots/agents.png)

## Set it up

1. In DiskAudit, open **Ask AI** and expand **Already use an AI agent?**
2. Find your agent and press **Copy**.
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

Seven tools, all read-only:

| Tool | What it does |
| --- | --- |
| `scan` | Scans a folder and returns totals and the largest items |
| `folder` | Shows what takes the space in a folder, as an outline |
| `list_folder` | Lists everything directly inside one folder, in pages |
| `search` | Finds files and folders by name, type, or minimum size |
| `file_types` | Breaks the scan down by kind of file |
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

## Things to know

- **Scans take time.** Roughly a minute per million files. Ask the agent to
  scan the specific folder you care about, not the whole disk, when you can.
  An agent with a short tool time limit may give up on a very large scan.
- **`find_duplicates` reads file contents** (read-only) and can take minutes.
- **What the agent sees goes to the agent's model.** Folder and file names
  from your disk become part of its conversation, under that agent's privacy
  terms. DiskAudit itself sends nothing anywhere.
- **macOS privacy prompts.** The background copy is started by your agent,
  so macOS applies the *agent's* permissions (or your terminal's) to
  protected folders such as Desktop and Documents, not DiskAudit's. If the
  agent reports items that could not be read, grant Full Disk Access to the
  agent's app or your terminal.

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
real scan. As of 1.3 it has **not** been tried with each agent listed here,
and the setup text for Codex and for JSON-configured agents follows those
tools' documented formats without having been run. If your agent needs
something different, the "by hand" section above has what it needs.
