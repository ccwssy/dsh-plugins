## 0.1.3

**文档同步：README 的兼容性表范围更新到 `>=0.4.0-rc.1 <0.5.0`。**

- `README.md`「兼容性」表：dsh 范围从 `>=0.3.0-rc.2 <0.4.0` 改为 `>=0.4.0-rc.1 <0.5.0`（实测于 0.4.0-rc.1 的 API 源码）。
- `package.json` / `VERSION` 0.1.2 → 0.1.3；无代码/配置改动。

## 0.1.2

**补 npm 仓库元数据：`repository.directory` 指向本 monorepo 子目录，支持按包名 tag 查更新；无代码变动。**

- `package.json`：新增 `repository`（`https://github.com/ccwssy/dsh-plugins.git`，`directory: packages/workspace-bump`）；版本号 0.1.1 → 0.1.2。
- `VERSION` → 0.1.2；`engines.dsh` / peer 范围与 `lib/` 不动。

## 0.1.1

**适配 dsh 0.4.0-rc.1：放宽版本门，代码不需要改动。**

- `engines.dsh` / `peerDependencies.@deepseek-ai/dsh`：`>=0.3.0-rc.2 <0.4.0` →
  `>=0.4.0-rc.1 <0.5.0`；`VERSION` / `package.json` → 0.1.1。
- 对照 0.4.0-rc.1 源码核对：`workspaces.list.getSnapshot()` 仍有
  `items` / `archivedSessionIds` / `pinnedSessionIds` / `phase`；
  `WorkspaceView` 仍带 `workspaceId` / `sessionIds` / `archivedSessionIds`；
  `workspaces.insertBefore(workspaceId, beforeWorkspaceId?)` 与
  `uiWorkspace.openSession(sessionId)` 均保持不变。
- `node --test test/`（结果见交付回执）。

## 0.1.0

首个版本：Web 侧边栏工作区自动置顶。

- 新会话出现时，把出现过新会话的工作区按「最近一次新会话时间」降序排到工作区列表最前
  （`workspaces.insertBefore`，Host 持久化顺序），并用 `uiWorkspace.openSession` 打开最新会话。
- 每个工作区记录最近新会话时间，集合规模不超过工作区数、工作区消失即移除；后续新会话按该时间
  重排，归属乱序晚到也按时间排。多个工作区同时有新会话时最新在最前；批量只打开最新的会话。
- 自动打开只前进到时间不早于上次的会话；更旧的新会话晚到时不抢当前视图。
- 会话先到、工作区归属后到时等待归属到达，再执行置顶与打开；归属解析不到则不动作。
- 首份 ready 快照作为基线，不重放历史；`subagent` / `side` / 已归档会话跳过。
- 目标顺序与当前一致时不重复移动，仅按规则打开新会话。
- 两个快照订阅在插件卸载时成对退订；无定时器、无 React、无第三方依赖。
- 单测 14 项：`node --test test/`。

已知边界见 README.md（仅在页面打开期间检测；只打开批量里最新的会话）。
