# 遗留问题与后续路线

> 本文件记录**没做完**的事，供下一次接手。每条都写了：现状、为什么没做、怎么做、
> 以及"做完了怎么证明"。不写臆测，未实测的推断会显式标成「未验证」。
>
> 最后更新：2026-12-03

## 已解决（不要再重复排查）

| 问题 | 解法 | 版本 |
|---|---|---|
| A2A 响应不带 `sessionId`，调用方无法定位会话/续轮 | `taskSnapshot()` 顶层补 `sessionId`/`cwd`/`turn` | web-submit 0.6.6 |
| 桥的 `realSID` 只写本地 history，不进响应 | `result` 顶层补 `sessionId`/`cwd`/`engine` | a2a-bridge 2.5.2 |
| 宿主端口 OS 分配、每次重启都变，外部只能扫端口猜 | 插件自报实例 → `$DSH_HOME/web-submit-instances/` | web-submit 0.6.7 + a2a-bridge 2.5.3 |

第三条的实测证据（2026-12-03）：停掉 3080、只在 **47821** 起一个实例，
桥 `/env/refresh` 后 `webUrl: http://127.0.0.1:47821`，派工成功、会话入 UI。
这一条是判断"发现机制是否真的生效"的唯一硬证据 —— **端口必须落在
3080/3081/3099 与扫描枚举范围之外才算**，否则无法排除"是扫出来的"。

---

## 遗留 1：桌面版（Electron）宿主的 web-submit 未挂载

**现状**：240 上 `DeepSeek Harness.exe` 主进程监听动态端口（实测 54903），
`/` 回 401（说明宿主活着）、`/x/headless/health` 回 **404**（插件没挂）。
UI 走的是独立 `dsh web`（3080），桌面前端与 web 后端是**两套并存**。

**为什么没做**：桌面版的 Electron 宿主不读 `profiles/web`，它用
`profiles/desktop`；该 profile 里 `dsh-web-submit` **装了、bundles 里有、能 import**
（实测 `IMPORT_OK keys=Config,...`），但运行期 404 —— 说明宿主在加载插件阶段
就跳过了它，或加载失败被静默吞掉。尚未定位到具体原因（未验证：可能是
Electron 宿主不 compose `web` 平台插件）。

**怎么做**：
1. 先确认插件是否真的被 compose：桌面版启动日志里搜 `dsh-web-submit`。
   日志位置 `%APPDATA%\@deepseek-ai\dsh-desktop\logs\`（实测该目录只有旧
   crash 文件，当前版本可能不打日志 —— 这本身就是一条待查项）。
2. 若确认不 compose，查 `dsh-desktop-*` 的插件加载白名单（在
   `I:\dsh\resources\app.asar` 内，需先 `_asar_dump` 解包）。
3. 得出「能挂 / 不能挂」的确定结论后，二选一：
   - 能挂 → 让它登记实例表，桥就能同时看到桌面版与独立 web；
   - 不能挂 → 在文档与 `health` 里明确标注桌面版不支持 A2A 落 UI，
     避免下次再从零排查一遍。

**怎么算完成**：桌面版端口上 `/x/headless/health` 返回 200，且该端口出现在
`$DSH_HOME/web-submit-instances/` 里。

---

## 遗留 2：`dsh plugin add` 会覆盖本地源码改动

**现状**：240 上部署 web-submit 0.6.6 后，跑了一次
`dsh plugin --profile web add ...`，pnpm 从 GitHub 重拉，把 0.6.6 **退回 0.6.5**，
修复静默消失。发现方式是对比 `package.json` 版本 + 检查
`a2a.js` 里是否含 `snapshot.sessionId = task.sessionId`。

**为什么没做**：这是 pnpm 的正常行为（依赖声明指向 GitHub 分支，本地改动
不在依赖里），不是 bug。

**怎么做**（任选，建议前两条一起）：
1. 升级流程固化成脚本：`add` 之后**必须**再覆盖一次源码并校验版本，
   校验失败就非零退出。
2. 用 `file:` 依赖指向本地 checkout，而不是 GitHub 分支 —— 这样 `add`
   拉的就是本地代码。注意 `file:` 相对路径在 profile 目录下解析，
   必须写绝对路径。
3. 长期正解：把改动提交并推 tag，让 `add` 拉到含修复的版本。

**怎么算完成**：跑一次完整 upgrade 流程后，`package.json` 版本与
`a2a.js` 的特征串都符合预期（脚本能自动判定并报告）。

---

## 遗留 3：`headless` profile 的 web-submit 未安装

**现状**：240 的 `headless` profile 只有 `guard`，没有 `web-submit`（本机同样）。
CLI 回落路径因此没有 `/x` 端点 —— 这是**设计如此**（headless 进程不该开 HTTP），
但如果将来需要"headless 也登记实例"（例如 SDK 常驻层要出现在发现表里），
就需要重新考虑。

**为什么没做**：当前不需要。headless 的正确行为就是不进 UI，登记它反而会
让调用方误以为可投递。

**怎么做**：若确有需求，把 `registry.js` 抽成**不依赖 ctx** 的独立包，
让 SDK runtime 也能 `publishInstance()`（它知道自己的会话目录但不监听端口，
登记时 `port: null`，读取方按「无端口 = 不可投递、但会话可查」处理）。

**怎么算完成**：`readInstances()` 能同时返回带端口与不带端口的条目，
且 `pickInstance()` 仍只挑带端口的。

---

## 遗留 4：`tasks/get` 查不到已完成的 A2A 任务

**现状**：本机 19912 上用 `tasks/get` 查一个刚完成的任务，返回
`-32001 task not found`。任务记录存在内存里（`tasks` Map），进程重启即丢，
而 A2A 协议期望 `tasks/get` 能查到已完成任务。

**为什么没做**：影响面小 —— 调用方拿同步响应的 `result` 就够了，
`tasks/get` 主要用于流式/异步场景。

**怎么做**：把任务记录落盘到 `$DSH_HOME/a2a-tasks/`，或者在 `tasks/get`
未命中内存时回落到「按 `contextId` + `sessionId` 从会话历史重建快照」。
后者不需要新存储，但重建出的 `state` 只能是推断值。

**怎么算完成**：重启进程后 `tasks/get` 仍能返回重启前的任务。

---

## 遗留 5：实例登记表没有跨机能力

**现状**：登记表写在**本机** `$DSH_HOME` 下，桥只能发现本机实例。
跨机派工仍靠 `a2a_agents` 里手写 URL + token。

**为什么没做**：跨机发现需要额外的传输协议（mDNS / 注册中心），
与当前"一条桥对一个对端"的架构不匹配，改动面大。

**怎么做**：短期维持手写配置即可；若要自动化，让每台机的桥在
`/health` 里回自己的 `registry` 摘要，中心端定期拉取并合成全局表。

**怎么算完成**：不适用（当前无需求）。

---

## 附：本次改动涉及的文件

| 仓库 | 文件 | 作用 |
|---|---|---|
| dsh-plugins | `web-submit/platform/registry.js` | 实例登记的发布/读取/判活，纯函数 + 注入 fs |
| dsh-plugins | `web-submit/platform/registry.test.mjs` | 23 条断言，含三处变异验证 |
| dsh-plugins | `web-submit/index.js` | 心跳发布 + `GET /x/headless/instances` |
| dsh-tools | `a2a-bridge/registry.go` | Go 侧读登记表，平台无关（路径由 `$DSH_HOME` 推导） |
| dsh-tools | `a2a-bridge/registry_test.go` | 10 条断言，用真临时目录 |
| dsh-tools | `a2a-bridge/envprobe.go` | `webCandidates()` 三级优先级：登记表 → 配置 → 扫端口 |

——喵
