# 完工守卫

堵住 dsh 的「假完成」：turn 即将被判为 `completed`、但最后一步没有任何工具调用时，注入一条续跑消息强制它继续干活。

- **触发**：`agent/turn-stopping` 之后 `inbox.nextStep` 仍为空且最后一步只有文字计划。
- **动作**：往 `inbox.nextStep` 注入续跑消息，turn 继续而不是记成 completed。
- **不改 dsh 源码**：靠 profile 挂载，dsh 升级不覆盖。

完整判据与配置见 [README](../README.md)。
