# Qingyu Mode

A coding-expert agent preset for dsh: a short persona that pins coding quality, a native tool surface with no per-call wrapper, a persistent shell that keeps state across commands, and on-demand paging for high-fan-out tool families. Preset id is `qingyu`, display name "Qingyu Mode".

- **Coding quality**: read before writing, verify before claiming, smallest correct change, errors must propagate; no code sprawl (extend existing code, replace and delete old implementations, no dead code, named constants).
- **Tool surface**: native direct calls by default with zero wrapping; `ptc` remains optional.
- **Persistent shell**: state survives across commands, so no re-cd or re-export per command.
- **Tool paging**: seven high-fan-out families (`mcp__*`, `browser_*`, ...) stay off the visible surface and are pulled back with `tool_activate` (LRU cap 3).
- **Self-declared rows**: files, delegation, todo, web, skills, Goal, plan mode and compaction mount with the preset instead of hand-copied profile rows.

Full mechanisms, configuration and removal: see [README](../README.md).
