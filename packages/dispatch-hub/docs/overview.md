# 派工枢纽

dsh 宿主侧派工链的唯一服务插件：把命令行提交的任务跑进正在运行的 `dsh web` 进程，任务在 Web UI 实时可见。

- **入站派工**：`/x/headless` 提交 / status / health，附 SSE 实时事件；无人值守须带 `permission`。
- **A2A**：`/a2a` 服务端，另有出站 `a2a_call`。
- **审批**：`/approvals` 回传，含超时判拒与 409 语义。
- **事件外推**：会话关键事件外推到桥的 `/internal/event`。
- **Web UI**：侧边栏底部「重启 DSH」按钮（二次确认）。
- **兼容范围**：dsh `>=0.2.2-rc.5 <0.4.0`。

完整端点、配置与调用示例见 [README](../README.md)。
