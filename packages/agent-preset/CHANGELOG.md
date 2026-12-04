# Changelog

版本号跟随 `package.json` / `VERSION`。用法与安装见 [README.md](README.md)。

## v0.4.4

**`subagent` / `subagent_fork` 移出成本折叠并加上代码层硬保护（NEVER_FOLD）。
工具面 16 → 18，`tools` 段 2,952 → 3,923 token（+971），首请求 prompt 3,943 → 4,796。**
多付的 token 是**修复缺陷的代价**，不是回退：上一轮把刚装上的功能立刻折没了。

### 1. 上一轮折错了，错在判据用在一个不具代表性的样本上

v0.4.3 的折叠判据本身没问题（占用 ≥ 90 tok 且 < 10% 会话使用），
**问题是 `subagent` 的 0% 不表示「没人要」，它表示「压根没装」**：
0.4.1 的预设只有 11 个 row、没有 `delegation` 行，`subagent` 这个工具在那些会话里
根本不存在，自然 0 调用。而 0.4.2 部署后它是用户点名要的能力
（原话：「青羽没有任务列表，没有子代理，改个功能要1个小时」）。
刚装上就折掉 = 换一种方式让它不可用。

### 2. 改了什么

- `foldedToolPatterns` 去掉 `agents@subagent` / `agents@subagent_fork`（11 → 9 项）。
- **新增代码层硬保护** `DEFAULT_NEVER_FOLD_TOOL_PATTERNS = ['subagent', 'subagent_fork']`
  （`presets/qingyu/paging.mjs`）。`partitionTools()` / `withheldToolNames()` /
  `describeFold()` 都先过硬保护、再看模式：**把这两个工具重新写进折叠清单也不会被折走**。
  按**工具名**匹配（不是按 pattern 匹配），所以 `agents@subagent*` 这种前缀写法同样被拦住。
- 配套新增配置键 `neverFoldToolPatterns`：部署**只能加**名字，不能减 —— 加进来的名字
  与内置的取并集，所以传 `[]` 也不会把内置那两个放开。
- 保留在折叠里的编排工具：`list_agents` / `send_message` / `wait_agent` /
  `list_subagent_models`。它们是**配合**一次派工，不是**发起**一次派工。
- `a2a_call` / `sidebar_open` / `create_worktree` / `read_image` / `working_directory`
  不动（R3）。

### 3. 为什么保护必须在代码里

折叠成员是**测量结果**，档案更新就要重跑。`subagent` 在新档案上仍会排到成本表最前面，
「这次记得别写进去」是记忆，不是约束；一次重跑就把它折回来。所以豁免放在
**分区发生的地方**（`partitionTools`），而不是放在一份需要人记得维护的配置清单里。

### 4. 实测（隔离环境，改前/改后各一次，同一 profile 同一任务）

| 项 | 改前（0.4.3） | 改后（0.4.4） |
|---|---|---|
| 工具数 | 16 | **18** |
| `tools` 段字符 | 11,791 | 15,676 |
| `tools` 段 token（tok4） | 2,952 | **3,923**（+971，需求书预估 +400~600，实际偏多，见报告） |
| 首请求 prompt token | 3,943 | 4,796 |
| `subagent` 在工具面 | ❌ | ✅ |
| `subagent_fork` 在工具面 | ❌ | ✅ |
| `a2a_call` 在工具面 | ❌ | ❌（折叠仍在工作） |

`subagent` + `subagent_fork` 两份定义实测 977 tok4（539 + 438），比预估的 400~600 高，
因为 `subagent` 的定义里带 `modelSelection` / `modelDiscovery` 的参数表。

### 5. 未做的事

- 只改源仓，**未部署**（主控统一部署到本机 + 240）。
- `lib/index.js` 的 host half **未改**：NEVER_FOLD 完全落在预设侧 `paging.mjs`，
  host half 只负责把 profile 的 `pagedToolPatterns` 换掉，与豁免逻辑无交集。
- `pagedToolPatterns` **未改**（那是部署侧覆盖的 key）。

## v0.4.3

**首请求工具定义从 27 个工具 / 5,381 token 降到 16 个 / 2,952 token（-45.1%），
首请求 `inputTokens` 从 6,200 降到 3,687（-40.5%）。一行 row 没删，核心六件套全resident。**

### 1. 改了什么

新增 `foldedToolPatterns` 这一个配置键，把 11 个「定义重、几乎不调用」的工具折进
`tool_activate` 分页：`subagent` / `subagent_fork` / `list_agents` / `send_message` /
`wait_agent` / `list_subagent_models`（namespace `agents`）、`a2a_call`（`a2a`）、
`sidebar_open` / `create_worktree` / `read_image` / `working_directory`（`misc`）。

折叠 ≠ 删除：`tool_activate` 仍常驻，激活后工具回到线上（实测 C1 见报告）。

### 2. 为什么要新开一个键，而不是往 `pagedToolPatterns` 里加

`pagedToolPatterns` 是**部署**设置。本机 web profile 就在
`~/.dsh/profiles/web/cordis.patch.yml` 里显式传了它自己那 7 个族，而
`applyPresetOverrides`（`lib/index.js`）对 profile 值的处理是**整体替换**。
折叠项如果写进那个键，在这台机器上会被 profile 的列表直接覆盖掉——**一行都不会生效**，
而且不会有任何报错。这是本轮实测踩到的坑，所以折叠单独一个键（`foldedToolPatterns`），
两键在 `paging.mjs` 里取并集：

| 键 | 归谁 | profile 可覆盖 | 作用 |
|---|---|---|---|
| `pagedToolPatterns` | 部署 | ✅（整体替换） | MCP 桥 + 部署自己扇出的插件族 |
| `foldedToolPatterns` | 本预设 | ❌（没有 profile 键写它） | 本预设的成本折叠 |

`pagedToolPatterns: []` 仍是「关掉分页」的语义（host half 那时会 disable 整行），
此时折叠也一并不生效——显式要关就真关。

### 3. 判据（可复算，不是凭感觉）

工具被折叠的条件是**同时**满足：定义占用 `>= 90` token、**不到 10% 的会话调用过它**、
且不是 `bash`/`read`/`write`/`edit`/`grep`/`glob`。数据来自本机 170 个 `qingyu` 会话档案
（`runs/prefixslim/outputs/a3-before.json`，逐工具给了 chars/tok4/tok3 原始列）。

`tool_activate` 永不折叠——它是「出页」的把手，折了就没有回来的路。

### 4. `tool_activate` 描述里带上折叠清单

折叠把工具从线上和生成的 SDK 里一起拿走，模型不主动去猜就发现不了，等于删掉。
所以注册时把「哪些 namespace 里有哪些工具」直接写进 `tool_activate` 的 description
（约 90 token，一次付清，换回 2,400+ token）。

### 5. 未做的事 / 已知边界

- 只改源仓，**未部署**。`~/.dsh/profiles/*/node_modules` 下的拷贝需要主控刷新并重启 dsh-web。
- `run_code` 不能进任何 pattern：`tools.restrict()` 对它是硬拒绝（harness 保留名）。
- 前缀族（`mcp__*`）的成员是运行时才知道的，不进 `tool_activate` 的静态清单；
  传错 namespace 时错误信息会列出当前真实可用的那些。
- 折叠后 `subagent` 系工具要先 `tool_activate agents` 才能用。青羽的派工链路依赖它，
  所以**折叠省的是常驻成本，不是首次派工的延迟**：一条要派工的任务会多一次激活调用。

## v0.4.2

**补齐被 Web bundle 在 host scope 关掉、而本预设一直没声明的 9 个顶层 row（含 4 个组内叶子行），
修掉一句让它们看起来"本来就有"的错误注释。**

### 1. 根因：预设是会话工具面的成员清单

`@deepseek-ai/dsh-web-app/cordis.patch.yml` 在 host scope 把整个 agent plane 关掉
（22 个 `disabled: true` 的 row），交给各会话预设自己声明。本预设此前只声明了 shell、
文件、指令、派工四族，其余全部缺失——用户在 web 会话里**没有 `todo_write`**，这只是最先被注意到的一个。

本文件头部与 README「它故意不做什么」都写着「shell、文件工具、job 控制、skill、goal、plan 模式、
压缩、子代理、todo、ask-user、web 工具都由 host 组合全局挂载」。**那句话在 web profile 下不成立**，
和 v0.3.3 修 `tool-fs` / `read_image` 踩的是同一个坑。

### 2. 补了哪些（9 个顶层 row，11 个叶子行）

| 新增 row | 挂的包 | 效果 |
|---|---|---|
| `tool-jobs` | `dsh-tool-jobs` | `job_output` / `job_kill` 等作业控制（注册表仍在 host plane） |
| `skill-filesystem` | `dsh-skill-filesystem` | 技能本地发现（注册表 `skill` 仍在 host plane） |
| `tool-skill` | `dsh-tool-skill` | 技能目录 + 加载器 |
| `command-goal` | `dsh-command-goal` | `/goal` 命令 |
| `tool-goal` | `dsh-tool-goal` | 目标工具 |
| `planning`（组）→ `plan-mode` | `dsh-plan-mode` | plan 模式。**必须** `isolate.planMode`，它是 Cordis 服务 |
| `compaction`（组）→ `compaction-basic` / `command-compact` / `tool-result-pruner` | 对应三包 | 上下文压缩。两个是服务，**必须** `isolate.compaction` + `isolate.toolResultPruner` |
| `tool-todo` | `dsh-tool-todo` | **`todo_write`** —— 用户报的现象 |
| `tool-web` | `dsh-tool-web` | `web_fetch` / `web_search` |

所有新增行的 `config` 与官方 `ptc.patch.yml` 同名 row 逐字一致（官方无 config 的，这里也不加）。
`plan-mode` 的 `section` 原文照抄官方——`prompt.mjs` 保留 `plan:policy` 段落，没有它 plan 模式只有状态没有规则。

### 3. 为什么不补

推导口径：`host 禁用清单 ∩ liangshen 声明 − 青羽改前声明` = **13 项**。上面补了 11 项，
剩下 2 项不补：

| row | 不补的理由 |
|---|---|
| `workflow-ptc`、`tool-workflow` | 并行工作流引擎，不是单层派工。本预设的 `delegation` 已覆盖 `subagent` / `subagent_fork` 两条路径；官方 `ptc` 预设对这两行也是显式 `disabled: true`（只有 `standard` 挂），说明"要不要并行工作流"本就是预设可选能力，不是缺省必备 |

差集之外还有一类候选：官方预设声明过、但本预设同样不要的行（它们不在差集里，
因为 liangshen 也没声明，但会被"官方有我们是不是也该有"追问，一并说明）：

| row | 不补的理由 |
|---|---|
| `time-context`、`tool-schedule` | host 层**压根没有**这两行（absent，不是 disabled）——它们是"只有预设才会挂"的行。声明 = 新增两项能力（时间段落 + 提醒工具），与本预设的极简取向冲突 |
| `present`、`tool-office`、`tool-ask-user` | 同为预设专属行，本模式有意不用：不做 artifact 渲染 / Office 文档 / 提问交互 |
| `tool-plugin-manager`、`tool-plugin-market` | 插件管理工具面。属宿主管理职责，不该进会话工具面；官方 `ptc` 对两者都显式 `disabled: true` |

liangshen 还有一批部署专属自有行，本预设不认领（也不是差集成员，供对照）：
`fact-ledger` / `subagent-routes` / `dispatch-guard` / `tool-catalog` / `tool-activate` /
`working-context` / `minimal-prompt`（自带 `.mjs` 实现），以及 `str-replace-editor`、
`tool-ralph`、`tool-subagent-codex`、`tool-subagent-claude-code`（前者的编辑器功能已由
`tool-fs` 的 `edit` 覆盖，后三者依赖本机未安装的 provider）。

### 4. 文档

- `agent.cordis.yml` 头部改成讲清机制（host 关哪些、预设必须声明哪些），并列出"仍然故意不声明"的名单与理由。
- `README.md`「它故意不做什么」同步改写，删掉"由 host 全局挂载"的错误论断；「它做什么」表补 5 行。

### 5. 已知副作用：`maxConsecutiveWakes` 收口会失效

`tool-jobs` 行的 `config` 与官方 `ptc` 一致（空），**这是有意的**——`maxConsecutiveWakes`
是部署策略不是预设策略。但有个真实后果：

本机 web profile 的 `cordis.patch.yml` 在 **host 的** `tool-jobs` 行上设了
`maxConsecutiveWakes: 1`（turn 预算护栏）。该行被 Web bundle `disabled: true` 之后，
**它的 config 永远到不了插件**；本预设新挂的这行又不带 config，于是会话里的作业唤醒
**没有上限**。

`lib/index.js` 的 `applyPresetOverrides` 没有为这行开覆盖键，所以本版**不在预设里硬编码**这个值。
需要保留该护栏的部署，请在自建分支里给这行加 `config.maxConsecutiveWakes`，或等一个明确的配置键。

### 6. 未做的事

只改源仓。部署到 `~/.dsh/profiles/web/node_modules/dsh-agent-preset-qingyu` 与重启
dsh-web 由主控安排——`file:` / `github:` 依赖装的是**拷贝**，不改副本不生效。

## v0.4.1

**修 1 个红测试的根因（`displayPath` 语义偏离宿主）+ 1 处数组别名泄漏。**

### 1. `displayPath` 与 `dsh-home-paths` 的 `rootDisplay` 对齐

现象：`node --test test/` 有 1 项红 —— 期望 `~/.dsh/qingyu/AGENTS.md`，实际
`$DSH_HOME/qingyu/AGENTS.md`。

**判定是实现 bug，不是测试 bug**，三条独立证据：

1. dsh 自己的语义是「先比路径，再决定标签」：
   `resolvedRoot === resolve(defaultRoot) ? defaultLabel : '$' + envName`
   （`dsh-home-paths/lib/index.js:95-97`）。设了 `DSH_HOME` 但它就是默认根时，标签**仍是** `~/.dsh`。
2. 本文件自己的 docblock 就写着「for a **non-default** root」，实现没做这个判断。
3. 这个字符串是**注入给模型的**，而模型读不到环境变量 —— `~/.dsh/...` 自解释，
   `$DSH_HOME/...` 会让模型以为这是某个部署专属根。

修法：`displayPath` 的 `$DSH_HOME` 分支先判 `root !== resolve(join(homedir(), '.dsh'))`。

**受众范围说明**：只影响「`DSH_HOME` 被显式设成默认根」的部署（Linux 本机正是，实测中招）。
PC106 桌面版的 `DSH_HOME=I:\dsh-data\.dsh` 是真·非默认根，本就应该显示 `$DSH_HOME`，修复后行为不变。

### 2. `pagedToolPatterns` 改为拷贝而非别名

`applyPresetOverrides` 的 paging 分支直接把调用方的数组塞进 row，而同一函数里
`instructionFileCandidates` 是复制的、且有测试钉住「Copied, not aliased」。
调用方在本调用之后 push 自己的配置数组，会静默改写**已注册进 registry** 的 row。
改为 `[...values.pagedToolPatterns]`，并补一条对称断言。

### 3. 合规

- 补 `icon.svg`（36×36，单主体、无文字/脚本/渐变引用），`exports` 放行 `./icon`、`files` 含之 ——
  这是 dsh 官方 plugin 标准对「插件管理器卡片显示图标」的要求，三包此前都缺。

测试 25 → 27 项，全绿。

## v0.4.0

- **新增 `preset-instructions` 行：本预设专属指令文件，不再借道用户全局链。**
  根因在 `@deepseek-ai/dsh-agent-instructions`：用户全局指令的文件名与路径是**硬编码**的
  （`USER_GLOBAL_FILE = 'AGENTS.md'`、`$DSH_HOME/AGENTS.md` + `<agentsHome>/AGENTS.md`），
  它没有任何「按预设区分」的开关。于是任何声明了加载器的预设（青羽、官方 standard / ptc /
  minimal、梁神）都会读到**同一份** `~/.dsh/AGENTS.md`：把部署 persona（身份、落款、派工协议）
  写在那里，就等于对所有预设生效 —— 这正是「污染其他预设」的机制本身。

  解法不是改加载器，而是**分文件 + 在预设内自注入**：
  `$DSH_HOME/AGENTS.md` 只留「对所有预设都成立」的规矩（语言、调研优先），
  本模式专有的散文搬到 `$DSH_HOME/qingyu/AGENTS.md`，由新增的 `presets/qingyu/instructions.mjs`
  在 `agent/pre-step` 里作为一条 user 消息注入 —— 与加载器自己用的通道、`<system-reminder>`
  框架一致，因此对模型权威性相同，且只花一次 token。

  为什么不改写加载器渲染出的消息：那要依赖它的内部版式和 `syncInbox` 的对账状态；
  追加一条消息两样都不碰，加载器继续独占全局链与项目链。

  触发时机与生命周期：每会话一次，落在第一个**放行**的 step 上（`prepend: true`，
  `await next()` 之后能看到下游全部结果）。标记挂 `Session` 而非 `Agent`，恢复会话不会重复注入；
  `compaction/end` 会清标记 —— 压缩丢掉了它搭乘的那段历史，不重注的话会话后半程会静默失去 persona。

  配置：`presetInstructions`（默认 `true`）、`presetInstructionFile`（默认 `qingyu/AGENTS.md`，
  相对 `$DSH_HOME`，也接受绝对路径）、`presetInstructionsMaxBytes`（默认 `65536`）。
  按 `stat` 的 mtime+size 缓存读盘，文件缺失只告警一次、不打断 step。

  行 id 用 `preset-instructions` 而不是 `instructions`，避免与本包既有的
  `instructions`（控制 `agent-instructions` 那一行）配置键混淆。

## v0.3.5

- **补 `delegation` 组行：`subagent` 成为一等工具，不再靠 shell 拉起第二个 dsh 进程。**
  v0.3.4 加了 bash 之后，派工仍要绕路：web-app 在 host scope 同时 disable 了
  `tool-subagent` / `tool-subagent-control`，preset 不声明 = 会话里没有 `subagent`。
  实测（native 下三步任务）模型自述「工具目录里没有独立的 subagent 命名空间，
  只有 task_* 系列」，于是退回 `dsh --profile headless` 开子会话——能出结果，但
  子会话脱离当前会话树：`list_agents` 看不见、`send_message` 接不上、`wait_agent` 等不到。

  写法照官方 `ptc` / `standard` 预设的 `delegation` 组：
  `cordis:group` + `isolate` 不需要（青羽没有 workflowEngine 隔离需求），
  子行 `tool-subagent-control`（`interrupt: false`）、`tool-subagent`
  （`provider: spawn`，`modelSelection` + `modelDiscovery` 同开）、
  `tool-subagent-fork`（`provider: fork`）。

  `modelDiscovery` 只在 spawn 行开：它把 `list_subagent_models` 以固定名注册进
  该组 scope，同 scope 第二个注册者会让整个会话挂掉，所以 fork 行必须留空
  （官方 roster 就是这个不对称写法）。`workflow-ptc` 不进这一组——那是并行工作流
  引擎，不是委派。

## v0.3.4

- **补 `tool-bash` / `tool-pwsh` 行：青羽在 web profile 下终于有 shell。**
  与 v0.3.3 的文件工具同因：`@deepseek-ai/dsh-web-app` 在 host scope 把
  `tool-bash` / `tool-pwsh` 也 disable 掉，preset 不声明 = 会话里没有 shell。
  写法照 `@linxin666/dsh-liangshen`：两行同挂，`disabled` 用 `!!js` 按平台二选一
  （`process.platform === 'win32'` / `!== 'win32'`），非当前平台那行在解析期即停用，
  不留死挂载。

- **`pagedToolPatterns` 对齐 liangshen 的 7 项**
  （`mcp__*`、`browser_*`、`task_board_*`、`team_*`、`squad*`、`ui_*`、`ssh_*`）。
  本部署没挂到的族匹配不到即不生效，无副作用；作用是切 `native` 后高扇出族
  不会一次性全量上 wire。

- 与 `presentation` 无关，两个变量独立：`ptc` 下 shell 由 `run_code` 程序内经生成
  SDK 调用；`native` 下 bash 自身 schema 直接上 wire。

## v0.3.3

- **修复：web profile 下会话没有任何文件工具，模型读不了图片。**
  根因是「preset 是会话工具面的成员清单」这条机制：`@deepseek-ai/dsh-web-app` 的 bundle
  会在 **host scope** 关掉 `tool-fs` / `tool-fs-search`，而轻羽此前只声明了 persona /
  `agent-instructions` / executor，靠注释假设「文件工具由 host 全局挂载」——在 web profile 下
  那个假设不成立，会话里既没有 `read` / `write` / `edit`，也没有 **`read_image`**。
  症状是模型看不见图，只能退化成 shell 调 tesseract OCR（实测回显里直接写「文字来自 tesseract OCR」，
  并且认不出图上画的形状）。

  修法：`presets/qingyu/agent.cordis.yml` 自行声明 `tool-fs`（`applyPatch: false`，
  `readImage` 保持默认 true）与 `tool-fs-search`，与官方 `ptc` 预设的写法一致。
  host 行仍然启用的一次性 CLI profile 不受影响——额外的一行是独立 scope 的独立实例，不是重复注册，
  与 `agent-instructions` 行的既有处理方式同源。

- **不改 `presentation`（保持 `ptc`）**，并补上实测依据：`web + native` 会让会话只剩
  `working_directory` / `create_worktree` / `sidebar_open` / `tool_activate` 四个工具，
  连 `run_code` 都没了，派工链路直接断；而 `headless + ptc` 本来就有 25 个工具（含 `read_image`）。
  缺图与 presentation 无关，此前把它归因到 presentation 是错的。

验证（shim 派工，走 web profile 的真实链路）：
```
用 read_image 打开 /…/imgprobe.png，只回一行：图上文字 + 什么形状。不用 OCR。
→ 绿色文字「PANDA 8412 GREEN」；下方一个蓝色空心椭圆。
```
连颜色都能认出来，是原生视觉而非 OCR。

## v0.3.1

- **插件管理器卡片显示中文名称与中文说明**（「青羽模式」/ Qingyu Mode）。
  dsh 的插件元数据只认包内导出的 `locale/<lang>.json`（字段 `meta.title` / `meta.description`），
  读不到就回退 `package.json` 的 `name` 与 `description`，所以此前卡片显示的是英文。
  本版新增 `locale/en.json` + `locale/zh.json`，并在 `package.json` 的 `exports` 放行
  `"./locale/*.json"`、`files` 加上 `locale`——`exports` 这一条最常被漏，
  漏了会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` 被静默吞掉，表现为「建了 locale 目录却还是英文」。

## v0.3.0

- **修好「预设声明了但根本没挂载」的静默故障**（headless 侧）。
  `~/.dsh/profiles/headless` 的桥接三处仍写旧 id `niao`：`agent-preset-registry.config.default`、
  `preset-mount.config.preset`、`plugins/preset-mount.mjs` 的 `PRESET_ID`。
  后果是每次 `select` 抛 `Unknown agent preset: niao; roster=keys=[]`，**预设从未参与**，
  实际跑的是内置默认工具面（23 个工具），而任务照样 completed、文件照样落盘、退出码照样 0。
  三处改为 `qingyu` 后 `select ok -> qingyu`，工具面收敛为 `run_code` 一件。
  `dsh plugin --profile headless install` 顺带清掉 lockfile 里的旧包名残留。

- **`agent-instructions` 行由预设自己声明**（上一版 0.2.0 引入，本版补齐验证）。
  Web bundle 无条件 `disabled: true` 掉 host 的该行，预设不声明就一个指令文件都读不到。
  声明时会扫 host 的 loader 条目（`hostComposesInstructions()`）：host 行启用则本行置
  `disabled`，避免同一份 `AGENTS.md` 投递两次（实测重复时是两条各 7,891 字节的相同基线）。

- **修正 `presets/qingyu/agent.cordis.yml` 里写反的注释**。原文声称双实例会按 `baselineIdentity`
  去重复用消息，与实测矛盾——去重发生在单个实例内部，跨实例不生效。

- **新增回归测试** `test/instructions.test.mjs`（`node --test test/`，13 项）。
  覆盖 host 探测的三条分支（启用 / 禁用 / 不存在）、subpath 与版本后缀匹配、
  前缀相近的不同包不误匹配、loader 缺失或抛错时退化为「声明」、
  `instructions:false` 是把行置 `disabled` 而非零预算、以及配置覆盖不污染调用方数组。
  这类判定一旦回退就是静默的双倍指令开销，config 层（`--dump-config`）和 roster 层都看不出来。

- **liangshen 下线**：维护者于同日把它从 web profile 的 `dsh.profile.bundles` 移除，
  roster 里不再出现。本版 §6 的 token 对照表是它下线前的历史实测，**不再是可复现的 A/B**；
  qingyu 现在是 web profile 上唯一被加载的第三方预设。

- **新增 config 三项**：`instructions`（默认 `true`）、`instructionsMaxBytes`（默认 `65536`）、
  `instructionFileCandidates`（默认 `AGENTS.md` / `CLAUDE.md` / `AGENTS.local.md` / `CLAUDE.local.md`）。

### 实测（2026-11-30，dsh 0.2.2-rc.5）

| 项 | 命令 | 结果 |
|---|---|---|
| 配置层 | `dsh --profile {headless,web} --dump-config` | 均 exit 0、stderr 0 行，`niao` 零命中 |
| roster | `POST /api/agentPresets/list` | 6 个预设全在列，`qingyu` `broken=null` 且 `isDefault=true` |
| 线上会话 | `POST /x/headless` + `adopt` | `agentPreset=qingyu`，工具面 `['run_code']`，`turn/end completed` |
| 指令注入 | 数 `workspace instructions` 提醒消息 | 恰好 1 条，含 3 个文件 |
| headless 真跑 | 建 `evidence/hello.txt` | `preset-ok` |
| 回归测试 | `node --test test/` | 13 pass / 0 fail |

## v0.2.0

- 预设自带 `agent-instructions` 行（Web bundle 会禁用 host 那行），并在声明时探测 host
  是否已挂载，重复时自动退让。
- 修 `lib/index.js` 的 host 探测：只在 host 行**启用**时置 disabled，不再无条件挂载。
- README 补「改完预设必须重启 profile 才生效」与「重启后才能验的项要显式标出」。

## v0.1.0

- 首个版本：`ptc` 单工具面 + 极简 persona + `mcp__*` 分页 + 自带注册器。
- 同任务对照 liangshen：系统提示 62,750 → 26,505 字符（42.2%），
  线上工具条数 23 → 1（4.3%），总 token 38,164 → 17,758（46.5%）。
