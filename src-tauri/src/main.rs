// Prevents additional console window on Windows in release; harmless on macOS.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `diskaudit --mcp`: no window; serve the read-only MCP tools on
    // stdin/stdout for a local AI agent (see core/src/mcp.rs).
    if std::env::args().skip(1).any(|a| a == "--mcp") {
        diskaudit_lib::run_mcp();
        return;
    }
    diskaudit_lib::run()
}
