# 青羽模式

给 dsh 用的编程专家 agent 预设：人格写死编码质量标准，工具面原生直调，shell 持久化跨命令保状态，高扇出工具族按需分页。预设 id 固定为 `qingyu`，显示名「青羽模式」。

- **编码质量**：先读后写、验证后再宣称、最小正确改动、错误必须传播；防屎山——扩展现有代码、替换即删旧实现、无死代码、常量具名。
- **工具面**：默认原生直调，每次调用零包装；`ptc` 仍可选。
- **持久化 shell**：状态跨命令保持，不必每条命令重进目录、重导环境变量。
- **工具分页**：`mcp__*` / `browser_*` 等七族高扇出工具按需 `tool_activate` 拉回（LRU 上限 3）。
- **会话搜索**：`tool-session-query` 行提供 5 个只读会话搜索工具（`session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read`）。
- **交互式终端**：`persistent-shell` realm 内挂 `tool-terminal`，6 个 `terminal_*` 工具，跨调用保持 PTY 会话。
- **后台作业唤醒上限**：`tool-jobs` 行设 `maxConsecutiveWakes: 1`，只作用于青羽会话。
- **自带声明**：文件、派工、任务清单、Web、技能、Goal、plan 模式、压缩等行随预设自动挂载，不用手抄插件行到 profile。

完整机制、配置项与卸载方式见 [README](../README.md)。
