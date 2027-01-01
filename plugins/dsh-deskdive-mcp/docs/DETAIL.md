# DeskDive MCP connection

Connects the locally installed DeskDive v0.5.2 binary over stdio MCP (`deskdive mcp`), registering its desktop tools as `mcp__deskdive__*`.

DeskDive provides screen observation, on-screen annotation, and guarded desktop input. Physical mouse or keyboard input pauses automation immediately; risky actions wait at a local Confirm overlay that MCP callers cannot approve or bypass. Use Guide mode for annotation without input injection.

Binary: `D:\ai模型探索\_apps\DeskDive\deskdive.exe` (v0.5.2, SHA-256 verified against upstream `SHA256SUMS`). Windows release binaries are unsigned pending production signing; the archive checksum was verified before extraction.

Known limitation: desktop capture may return `CreateForMonitor failed (0x80070005)` in restricted sessions; check with `deskdive doctor --json` in a normal interactive desktop session.
