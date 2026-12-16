# dsh-workspace-bump — 工作区自动置顶

Web 侧边栏的「工作区」列表里，哪个工作区出现了新会话，就把它移到最顶端，
并打开那个新会话；多个工作区都有新会话时按新会话时间排序，最新始终在最前。

## 行为

| 触发 | 动作 |
|---|---|
| 某个工作区出现一条新会话 | 该工作区进入「新会话工作区」集合，记下它最近一次新会话时间 |
| 任一新会话事件 | 所有「新会话工作区」按最近新会话时间降序排在工作区列表最前（其余工作区保持相对顺序），并打开时间最新的那条新会话 |
| 同一批出现多个工作区的新会话 | 一次性按时间排好；只打开其中最新的那条会话 |
| 同一工作区出现更晚的新会话 | 更新它的新会话时间，该工作区重新排到最前；打开这条更新会话 |
| 新会话先出现、工作区归属后到 | 归属解析出来后再生效（不会丢） |

如果目标顺序与当前顺序一致（例如工作区已经在最前），不会调用移动，只打开新会话。

## 判定规则（重要）

- **基线**：插件生效后第一份「会话列表与工作区列表都 ready」的快照是基线，
  基线上的所有会话都算已见，**不会**把所有工作区重新置顶。因此页面刷新或插件重载后
  不会重放历史；只有在页面打开期间新出现的会话才会触发。
- **跳过**：`origin` 为 `subagent` 或 `side` 的会话（侧边栏本来就不按普通行展示）、
  已在归档集合里的会话。其余（含 fork、blank 会话）都算新会话。
- **时间**：用会话摘要的 `updatedAt`；同时间用 `sessionId` 稳定排序。
- **新会话工作区集合**：插件在本页生命周期内记住哪些工作区曾触发过置顶及其最近新会话时间
  （集合规模不超过工作区数，工作区被删除时同步移除）。之后每次新会话事件都会按这个集合
  重新排出时间顺序，所以后出现的新会话总能把对应工作区顶到最前；归属晚到、先解析出较新
  的再解析出较旧的，也不会把顺序排反。
- **自动打开的单调性**：只打开时间不早于「上次自动打开」的会话；如果一批全是更旧的新会话
  （归属乱序晚到），只参与排序，不抢当前主视图。
- **工作区顺序**：通过 `workspaces.insertBefore(id, anchor)` 写入，属于 Host 持久化的工作区
  分组顺序，会同步给所有客户端。
- **不抢用户**：只在「发现新会话」时动作。用户之后手动拖拽工作区，不会自动纠正；
  下一次有新会话时再按规则排序。

## 安装

```bash
# 本地目录（file: 是拷贝副本，改源码后要重装）
dsh plugin --profile web add 'file:/path/to/dsh-plugins/packages/workspace-bump'

# 或从 GitHub 子目录
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/workspace-bump'
```

只对带 Web UI 的 profile 有意义（`web` / `desktop`）；装进 `headless` 不会生效。

## 兼容性

| 项 | 范围 |
|---|---|
| dsh | `>=0.3.0-rc.2 <0.4.0`（`engines.dsh` 顶层声明，实测于 0.3.0-rc.2 的 API 源码） |
| Node | `>=20`（本包只含浏览器侧代码 + 空 Host 壳） |
| 依赖的 Client 服务 | `sessions`（`@deepseek-ai/dsh-api-session-controller/client`）、`workspaces`（`@deepseek-ai/dsh-api-workspace-controller/client`）、`uiWorkspace`（`@deepseek-ai/dsh-client-ui-workspace/client`） |

不 require 任何第三方包；`client.js` 是零构建产物，不含 React 组件，也不读写 DOM。

## 已知边界

- 只在**页面打开且插件生效期间**检测新会话；页面关着时产生的会话在下次打开时算基线。
- 一次批量里只会打开最新的那个新会话；其余新会话只参与工作区排序。
- 工作区尚未把会话归属（`sessionIds`）同步上来时，置顶/打开会延后，直到归属到达或该会话从列表消失。
- 会话列表、工作区列表快照未 ready 时不建立基线，也不做任何动作。
- 不保证「打开」不被其他导航覆盖：若打开后有更晚的导航，由宿主导航策略接管。
- 「新会话工作区」集合只存在于本页内存，刷新或插件重载后清零（重新基线）。

## 为什么自己写

按调研优先流程查了本机（`dsh-doc` skill、已装 `dsh-client-ui-workspace` / 控制器源码与 README）与上游实现：

| 现成方案 | 结论 | 原因 / 改造点 |
|---|---|---|
| `dsh-client-ui-workspace` 的「Last updated」会话排序 | 不适用 | 只排**会话行**、仅浏览器本地状态；不排工作区分组、不跨客户端、不自动打开会话 |
| 工作区手动拖拽（`workspaces.insertBefore`） | 可适配 | 直接复用它的 Host 持久化顺序 API，作为置顶手段 |
| `uiWorkspace.openSession` | 可适配 | 直接复用来打开新会话 |
| 其它现成 dsh 开源插件 | 未找到满足「工作区自动置顶 + 自动打开」的 | 时间盒内无现成实现，故在仓内自研 |

没有新造排序服务或事件协议：全部基于上游已有的快照与服务，减少耦合面。

## 目录

```
workspace-bump/
├── package.json          # 包名 dsh-workspace-bump；dsh.bundle.patch + dsh.client（platform: web）
├── cordis.patch.yml      # 插入 id/name 同包名的一行
├── index.js              # Host 壳（空 apply）
├── client.js             # 全部逻辑（window.__ModuleLoader__.load 零构建客户端模块）
├── locale/{en,zh}.json   # 插件管理器卡片文案
├── icon.svg
├── test/index.test.mjs   # node --test 单测（假快照/假服务）
├── README.md / CHANGELOG.md / VERSION
```

## 测试

```bash
cd packages/workspace-bump && npm test
```

用例覆盖：包清单/版本/locale、基线不动作、置顶并打开、多工作区按时间、同工作区多次、
归属迟到、来源/归档过滤、已在顶端、连续两次事件、快照未 ready、卸载退订、
较晚新会话重排、归属乱序不挤下较新工作区且不抢视图、插入失败不阻断打开。
