# Changelog

版本号跟随 `package.json` / `VERSION`。用法与安装见 [README.md](README.md)。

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
