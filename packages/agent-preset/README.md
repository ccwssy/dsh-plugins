# dsh-agent-preset-qingyu（青羽模式）

一个给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）用的
**编程专家 agent 预设**：人格写死编码质量标准，工具面走原生直调，
shell 持久化跨命令保状态，高扇出工具族按需分页。

预设 id 固定为 `qingyu`，显示名「青羽模式」。

> **提示词语言：全部英文。** persona、plan 模式策略段、工作区目录行、指令注入引导语与
> `tool_activate` 文案统一用英文。中文化试过一轮并撤回——中文一字约一 token，
> 而英文约四字符一 token，`/4` 口径量中文会低估约 4 倍，换算后中文并不更省。
> 实测数据与撤回理由见 CHANGELOG v1.0.0 §15。

---

## 它做什么

| 机制 | 效果 |
|---|---|
| 编程专家人格 | 2,059 字符，只写模型默认**不会做对**的事：先读后写、先验证再宣称、最小正确改动、错误必须传播、结论要有工具输出支撑、独立子任务同回合并发派工、**防屎山（扩展现有代码、替换即删旧实现、无死代码、常量具名）** |
| 原生工具呈现 | 默认 `native`：工具 schema 直接上线，**每次调用零包装**。`ptc` 仍可选，适合挂 MCP 后工具面扇出的部署 |
| 持久化 shell | `dsh-terminal` + `dsh-tool-*-persistent` 组：状态跨命令保持，免去每条命令重进目录、重导环境变量。`timeoutMs=300000` |
| **交互式终端** | 自己声明 `tool-terminal` 行（`@deepseek-ai/dsh-tool-terminal`，在 `persistent-shell` 组内、同 `isolate.terminals` realm）：6 个 `terminal_*` 工具——`terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` / `terminal_close` / `terminal_list`，跨调用保持状态的 PTY 会话（REPL、命令式调试器、交互式确认）。`terminal_send(run_in_background: true)` 返回 job id，由 `tool-jobs` 行的 `job_output` / `job_kill` 消费。`terminal_open` 的 `type` 传已注册后端名，通常 `shell`（win 上 `terminal-pwsh` 行同样注册为 `shell`） |
| 工具分页 | 匹配 `mcp__*` / `browser_*` / `task_board_*` / `team_*` / `squad*` / `ui_*` / `ssh_*` 七族前缀的工具默认不在会话可见面上，用 `tool_activate` 按需拉回（LRU 上限 3）。族没挂到就匹配不到，无副作用 |
| 成本折叠 | 把 5 个「定义重、与编码主路径无关」的工具折进分页（`a2a` / `misc` 两个 namespace）。**派工编排族已常驻**，见下文 |
| **精确代码导航** | `lsp` 工具：`goToDefinition` / `findReferences` / `goToImplementation` / `hover`。grep 猜不准的符号关系（同名、同前缀、字符串里出现的名字）由语言服务器给真位置。三个行：`dsh-lsp`（接缝）+ `dsh-lsp-stdio`（provider）+ `dsh-tool-lsp`（工具） |
| **并行编排** | dsh 0.4.0 移除了 workflow 引擎，本预设**不声明任何并行编排插件行**（1.1.0 已移除 `workflow` 组）。替代路径三条：① **并行派工**用常驻 `subagent`——入口 `subagent` / `subagent_fork`，收口 `list_agents` / `send_message` / `wait_agent`（`interrupt_agent` 默认关闭，要打断须在 `tool-subagent-control` 行开 `interrupt: true`）；独立子任务在**同一回合**并发发起多个 `subagent`，别再串行等。② **长线跨轮**用已内置的 Goal：`create_goal` / `update_goal` + `command-goal` / `tool-goal` 行，只给跨回合的长期目标。③ **确定性 JS 编排**由自研 Cordis 插件用 `ctx.subagents.startActivation({ delivery: 'caller' })` 自编承担，不进默认工具面。**Team 模式（`dsh-agent-team` / `dsh-tool-agent-team`）不是默认挂载项**——属可选协作增强，需要共享任务板 / 依赖时再自行加行 |
| 自带注册器 | 插件激活时把 `presets/qingyu/` 注册进 harness 的 agent-preset registry，**不用手抄任何插件行到 profile** |
| 工作区指令 | 自己声明 `agent-instructions` 行：`.git` 项目根到会话 cwd 的每层 `AGENTS.md`/`CLAUDE.md`（含 `.local.md`）+ 用户全局 `~/.dsh/AGENTS.md`，按 `instructionsMaxBytes` 分链预算 |
| 文件工具 | 自己声明 `tool-fs` + `tool-fs-search` 行：`read` / `write` / `edit` / `glob` / `grep` / **`read_image`**。Web bundle 会在 host scope 关掉这两行，不自行声明的话 web profile 的会话**没有任何文件工具**（连图片都读不了） |
| 派工 | 自己声明 `delegation` 组行：`tool-subagent-control`（`list_agents` / `send_message` / `wait_agent`）、`tool-subagent`（`subagent`，`modelSelection` + `modelDiscovery`）、`tool-subagent-fork`（`subagent_fork`）。不声明 = 只能 shell 拉起第二个 dsh 进程，子会话不在当前代理树里 |
| 任务清单 | 自己声明 `tool-todo` 行：`todo_write`。同因：Web bundle 在 host scope 关掉这行，不声明 = 会话**没有任务清单工具**，只能把计划写在正文里 |
| Web 工具 | 自己声明 `tool-web` 行：`web_fetch` / `web_search`。Web bundle 同样在 host scope 关掉，不声明 = 无法抓网页 |
| 后台作业 | 自己声明 `tool-jobs` 行：`job_output` / `job_kill` 等模型侧控制。作业**注册表**留在 host plane，这里只挂控制面。不声明 = `run_in_background` 拉起的命令读不到也停不掉 |
| 技能 | 自己声明 `skill-filesystem` + `tool-skill` 行。技能**注册表**（`skill`）留在 host plane，本地发现与模型侧加载器归预设。不声明 = 会话没有技能目录 |
| 目标 | 自己声明 `command-goal` + `tool-goal` 行。goal 服务与轮次驱动留在 host plane，预设只挂 `/goal` 命令和模型侧工具 |
| 会话搜索 | 自己声明 `tool-session-query` 行（dsh 0.4 实验性只读工具：`session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read`）。搜索索引在 host 的 `sessionSearch`（`dsh-base` 自带 `session-search-sqlite`）；profile 的 bundles 还需含 `@deepseek-ai/dsh-experimental-session-search` 才有该工具包可挂，不声明 = 会话不能搜历史 |
| plan 模式 | 自己声明 `planning` 组（`isolate.planMode`）：`plan-mode` 行。`dsh-plan-mode` 是 Cordis 服务，必须包在 `isolate` 组里，否则 preset registry 直接拒绝挂载 |
| 压缩 | 自己声明 `compaction` 组（`isolate.compaction` + `toolResultPruner`）：`compaction-basic`、`command-compact`、`tool-result-pruner`。两个都是服务，同样必须进 realm。不声明 = 长会话无法自我压缩 |

### 为什么默认是 `native` 而不是 `ptc`（v1.0.0）

本机 web profile 上同任务、同模型的对照实测：

| 呈现 | system 字符 | tools 字符 | 合计 | 工具数 | 首轮 token |
|---|---|---|---|---|---|
| `ptc` | 14,356 | 2,534 | 16,890 | 1 | 6,834 |
| `native` | 1,204 | 16,098 | 17,302 | 17 | 6,995 |

**只差 2.3%。** PTC 的前提是「一张 schema 代替几十张」，但在本预设的工具面规模下
「几十张」根本不出现，省下的定义被它自己的生成式 SDK 文本抵掉了。
而它留下的是必付成本：**每次工具调用都要在 `run_code` 里包一层程序**，多一次模型往返、
多一份输出 token，全在热路径上。

`ptc` 仍是正确选择，但**只在工具面真的扇出时**（挂 MCP 服务器）。那种部署在 profile patch 里
设 `presentation: ptc` 即可。README 旧版引用的 62,750 → 26,505 字符对照是 0.1.0 时代
对 `liangshen` 的历史实测，**line 已不可复现**，不要拿它当本版依据。

### 派工编排族为什么不折叠（v1.0.0）

旧判据是「定义 ≥ 90 token **且** 调用它的会话 < 10%」——**这是个流行度测试**，
分不清「冷门工具」与「在本预设所服务的任务里处于主路径上的工具」。

折叠 `agents` 族（`list_agents` / `send_message` / `wait_agent` / `list_subagent_models`）
省下 592 token 定义，代价是**每次派工多一次激活**；而折叠是每会话从日志重建的状态，
激活一次付一次，恰好付在延迟本就是抱怨点的路径上。

**跨会话罕见、但在会话内是核心的工具，不是折叠候选，是常驻。**

`subagent` / `subagent_fork` 的**代码层硬保护**（`DEFAULT_NEVER_FOLD_TOOL_PATTERNS`）保持不变：
那是**入口**，与「编排工具退出折叠」是两件事。编排工具只是罕见，部署仍可自行折叠；入口不行。

---

## 环境要求

- `dsh` **>= 0.4.0-rc.1 < 0.5.0**（`package.json` 的**顶层** `engines.dsh`；0.4.0-rc.1 实测）
- **0.2.x 不再支持**：1.0.4 起 preset 行改用 `tool-registry-*`，该包首个发布版本是 `0.2.3-alpha.3`，0.2.2 及更早解析不到这两行——版本门必须与实现同源，不能靠运行期才失败
- Node.js **>= 20**

本包**没有运行时依赖**：不依赖任何第三方预设包，
也不 import harness 的内部深层路径——只用公开入口与公开服务
（`ctx.agentPresets`、`ctx.tools`、`ctx.systemPrompt`）。

---

## 安装

`dsh plugin` 只是把参数转发给该 profile 目录里的 pnpm，所以任意 pnpm 支持的安装源都能用。

### 从本仓安装（推荐）

```bash
dsh plugin --profile <profile> add 'github:ccwssy/dsh-plugins#path:/packages/agent-preset'
```

### 从本地目录安装（开发/自用）

```bash
dsh plugin --profile <profile> add file:/absolute/path/to/dsh-plugins/packages/agent-preset
```

`file:` 是**拷贝副本不是软链**，改完源码要 `rm -rf node_modules/dsh-agent-preset-qingyu`
再 `pnpm install` 才会生效。

> 本包**未发布到 npm**（`dsh-agent-preset-qingyu` 在 registry 上是 404），
> 别照包名直接 `dsh plugin add dsh-agent-preset-qingyu`。

安装会做两件事：把包写进 profile 的 `package.json` 依赖，并把包名追加到
`dsh.profile.bundles`——后者才是让 `cordis.patch.yml` 里的插件行生效的那一步。
装完用下面的「验证」确认它真的挂上了。

### 设为默认预设（可选）

预设是**会话创建时**绑定的，不会自动成为默认。想让它成为新会话的默认：

```bash
# web / 桌面 profile：在 profile patch 里设 registry 默认
# ~/.dsh/profiles/<profile>/cordis.patch.yml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: qingyu
```

如果你的 profile 是 `headless`，还需要**额外两步**——headless 的 `run()` 不经过
`composeAgent()`，没有任何代码替 agent 调 `presets.mount()`：

1. 上面那个 `agent-preset-registry` 行（headless bundle 不自带它）；
2. 一个监听 `agent/created` 并调用 `agentPresets.select(agent, 'qingyu')` 的桥接插件
   （headless 默认不带）。

缺任一步，插件会声明成功、roster 里能看到 `qingyu`，但会话仍跑在默认组合上。

---

## 验证

改完预设包后，**Web / 桌面 profile 必须重启该 profile 才生效**：预设的声明
（`presets/qingyu/*`）是插件激活时读盘并 `register` 进 registry 的，进程不重启就一直是旧声明。
「重启后才能验」的项要在交付里显式标出来，别拿旧进程的结果当新代码的结论。

不依赖 dsh 进程的一层（回归测试，改判定逻辑必跑）：

```bash
cd packages/agent-preset && node --test test/    # 106 项全绿，含双挂载判定与配置覆盖
```

```bash
# 1. 配置层：exit 0，stderr 0 行
dsh --profile <profile> --dump-config > /tmp/cfg.out 2>/tmp/cfg.err
echo "exit=$?"; wc -l < /tmp/cfg.err; grep -c qingyu /tmp/cfg.out

# 2. roster 层：qingyu 在列，且 broken 为空
#    Web UI：新建会话 → 预设选择器里能看到「青羽模式」
```

```bash
# 3. 行为层：真跑一次，核实落盘（别信模型自述）
echo "在 evidence/ 下创建 hello.txt，内容写 preset-ok。完成后只回答：done" \
  | dsh --profile <profile> -
cat evidence/hello.txt   # 应为 preset-ok
```

```bash
# 4. 指令注入：会话里必须出现工作区的 AGENTS.md 正文
#    仓根放一份带独有串的 AGENTS.md，跑上面第 3 步，然后：
zstd -dc ~/.dsh/sessions/<cwd-key>/session-*/session.v4.jsonl.zstd \
  | grep -o '<独有串>' | head -1     # 应为 1（重复出现 > 1 次 = 双挂载）
# 隔离性：把它改名后重跑，上面应变成 0 命中
```

```bash
# 5. ground truth：会话档案里确认 persona、预设绑定与真实工具面
#    （把 <cwd-key> 换成该工作目录对应的目录名）
zstd -dc ~/.dsh/sessions/<cwd-key>/session-*/session.v4.jsonl.zstd \
  | grep -o '"agentPreset":"qingyu"'
# ptc 下线上工具只有 run_code；期望能直接用的原生 read / bash 是**不存在**的，
# 它们由 run_code 程序内经生成的 SDK 调用。别照着原生工具面写判据。
# native 下（`presentation: native`）工具清单直接上 wire，按名字数即可。
# web profile 实测对比（同任务、同模型，取 request/header.tools + system/message）：
#   ptc    system 14,356 + tools 2,534 = 16,890 字符，1 个工具，首轮 6,834 tokens
#   native system  1,204 + tools 16,098 = 17,302 字符，17 个工具，首轮 6,995 tokens
# 注意：native 加齐 delegation 后静态字符数略高于 ptc，但 prefix-cache 逐轮命中
# （6 轮实测 cacheRead 5,376→6,912 单调增长不断点），实际计费按 cacheRead 走。
zstd -dc ~/.dsh/sessions/<cwd-key>/session-*/session.v4.jsonl.zstd \
  | grep -o '"name":"run_code"' | head -1
```

---

## 配置项

全部可选。写在该 profile `cordis.patch.yml` 的插件行里：

```yaml
- id: qingyu
  name: dsh-agent-preset-qingyu
  config:
    presentation: ptc
    pagedToolPatterns: ['mcp__*']
    # 折叠本预设的成本项；[] = 只关折叠，保留上面的部署分页
    foldedToolPatterns: ['agents@list_agents', 'a2a@a2a_call', 'misc@sidebar_open']
    # subagent / subagent_fork 永不折叠（代码层硬保护），传了也不生效
    neverFoldToolPatterns: ['subagent', 'subagent_fork']
    maxActiveNamespaces: 3
    instructions: true
    instructionsMaxBytes: 65536
    # LSP 三件套整体开关；false = 不挂这个 realm（会话里没有 lsp 工具）
    lsp: true
    # 部署侧的完整 server 清单，**整体替换**预设值（不是合并）
    # ${npmRoot} 在声明期用 `npm root -g` 解析；解析不到的项被丢弃而不是让挂载失败
    lspServers:
      go:         { command: gopls, extensionToLanguage: { '.go': go } }
      python:     { command: node, args: ['${npmRoot}/pyright/langserver.index.js', '--stdio'], extensionToLanguage: { '.py': python } }
      typescript: { command: node, args: ['${npmRoot}/typescript-language-server/lib/cli.mjs', '--stdio'], extensionToLanguage: { '.ts': typescript } }
      bash:       { command: node, args: ['${npmRoot}/bash-language-server/out/cli.js', 'start'], extensionToLanguage: { '.sh': shellscript } }
      yaml:       { command: node, args: ['${npmRoot}/yaml-language-server/bin/yaml-language-server', '--stdio'], extensionToLanguage: { '.yaml': yaml } }
```

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 是否把预设声明进 registry。`false` = 从 roster 移除，不动其它插件 |
| `presentation` | `'native'` \| `'ptc'` | `'native'` | `native`：工具 schema 直接上线，零包装；`ptc`：线上只有 `run_code`，其它工具从程序内经生成的 SDK 调用。**两个执行器成对声明、择一启用**，切换不会留下没有传输的会话 |
| `personaPrefix` | string | 见 `presets/qingyu/agent.cordis.yml` | 直接替换 persona 正文。想换成自己的话就用它，别改包内文件 |
| `pagedToolPatterns` | string[] | `['mcp__*']` 起步的七族 | **部署**族的 glob，命中且未激活的工具不进会话可见面。profile 传值会**整体替换**本行默认值（这是本键的约定）。传 `[]` 关闭分页 |
| `foldedToolPatterns` | string[] | 见下表 | 本预设的**成本折叠**，`ns@prefix*` / `ns@name` 形式，同 namespace 一次激活。**没有 profile 键写它**，所以覆盖 `pagedToolPatterns` 不会把它冲掉。传 `[]` 只关折叠、保留部署分页 |
| `neverFoldToolPatterns` | string[] | `['subagent','subagent_fork']` | **追加**到永不折叠白名单。只增不减：内置那两个由 `paging.mjs` 的 `DEFAULT_NEVER_FOLD_TOOL_PATTERNS` 保证，传 `[]` 也不会放开。条目是工具名或 `prefix*`，按**工具名**匹配（`agents@subagent` 这种折叠写法里带 namespace 也一样命中） |
| `maxActiveNamespaces` | integer >= 1 | `3` | 同时激活的命名空间上限，超出按 LRU 驱逐 |
| `instructions` | boolean | `true` | 是否加载工作区指令文件（`AGENTS.md` 等）。`false` = 该行不声明，会话读不到任何指令文件 |
| `instructionsMaxBytes` | integer >= 1 | `65536` | 每条指令链（用户全局 / 项目）的字节预算，与 harness 默认一致 |
| `instructionFileCandidates` | string[] | `['AGENTS.md','CLAUDE.md','AGENTS.local.md','CLAUDE.local.md']` | 每个目录内按序探测的文件名，从宽到具体 |
| `presetInstructions` | boolean | `true` | 是否注入本预设**专属**的指令文件（`preset-instructions` 行）。`false` = 该行不声明 |
| `presetInstructionFile` | string | `'qingyu/AGENTS.md'` | 专属指令文件路径，相对 `$DSH_HOME`（`~/.dsh`）；绝对路径原样使用 |
| `presetInstructionsMaxBytes` | integer >= 1 | `65536` | 专属指令文件的字节上限，超限视为缺失并告警一次 |
| `lsp` | boolean | `true` | 是否挂 LSP 三件套（`lsp-stack` 组）。`false` = 把该组**整行从组合里移除**（loader 对 group 行的 `disabled` 恒为 `false`，所以不能靠打标记关组），会话里没有 `lsp` 工具；不会有「工具在但永远回 no provider」的中间态 |
| `lspServers` | map | `go`（gopls）/ `python`（pyright）/ `typescript`（typescript-language-server）/ `bash`（bash-language-server）/ `yaml`（yaml-language-server） | 传给 `dsh-lsp-stdio` 的完整 `servers` 清单，**整体替换**预设值（不是合并）。每项必须含 `command` 与非空的 `extensionToLanguage`（键以 `.` 开头），可选 `args` / `env`（string map）/ `shutdownTimeoutMs` · `killGraceMs`（正整数，≤ 2147483647）/ `maxMessageBytes` · `maxStderrBytes` · `maxDocumentBytes`（正整数）。这些字段 provider 会在 apply 时拒绝并**导致整个预设挂载失败**，所以在设置面就校验 |
| `lspServers.${npmRoot}` | 占位符 | — | `command` 与 `args` 里可写 `${npmRoot}`，声明期用 `npm root -g` 解析成该机的 npm 全局根，按进程缓存。用途只有一个：win32 上 npm 全局的 server 是 `.cmd` 包装，而 provider **不带 shell** spawn（绝对路径 `.cmd` → `EINVAL`），必须改成 `command: node` + `args: ['${npmRoot}/<pkg>/<entry>.js', '--stdio']` 绕过它 |

> **部署期剔除（1.0.3）**：`resolveLspServers` 在声明前把清单筛一遍——`command`
> 在 PATH（或绝对路径）上解析不到、或 `args[0]` 是绝对路径却不存在，该项就被丢掉并
> `warn`，**不会**让挂载失败。理由：`dsh-lsp-stdio` 在 load 时解析全部 command，
> 任一失败就一个 server 都不发布，异常会落到整个预设挂载上——「没装 pyright」不该等于
> 「会话起不来」。全都解析不到时整组 LSP 不挂（等价 `lsp: false`），不留「工具在但
> 永远回 no provider」的中间态。

> **v1.0.0 修过的坑**：上表里 `foldedToolPatterns` 与 `neverFoldToolPatterns` 从 0.4.3 起
> 就写在这里，但 `resolveConfig` **没有解析、`applyPresetOverrides` 没有写入**这两个键——
> 照文档配置**静默无效且不报错**。现已接通，`test/instructions.test.mjs` 用三条断言
> （含拷贝非别名）钉住。

### 成本折叠（`foldedToolPatterns`）

工具定义是**每个会话的每一次请求都要付**的固定成本，而工具本身可能整月不被调用。
v1.0.0 按「编码主路径」重估后，折叠收缩到 5 项：

| namespace | 折叠的工具 | 为什么可以折 |
|---|---|---|
| `a2a` | `a2a_call` | 对等通道，编码任务不依赖 |
| `misc` | `sidebar_open` / `create_worktree` / `read_image` / `working_directory` | UI / 工作区 / 视觉边角，非编码循环成员 |

**派工编排族（`list_agents` / `send_message` / `wait_agent` / `list_subagent_models`）
已退出折叠**，理由见上文「派工编排族为什么不折叠」。
`subagent` / `subagent_fork` 仍由代码层硬保护。

**折叠不等于删除**：`tool_activate` 常驻，且它的 description 直接列出折叠清单——
不列的话模型不会主动去猜一个已被拿走的工具，那等于删掉。


#### 永不折叠（`neverFoldToolPatterns` / `NEVER_FOLD`）

三组工具不受任何折叠模式影响：

| 工具 | 为什么 |
|---|---|
| `bash` `read` `write` `edit` `grep` `glob` | 工作循环本身；折叠只会给最常见的路径多加一次激活 |
| `tool_activate` | 它是**回来的路**，折了就没有出页的把手 |
| `subagent` `subagent_fork` | 派工的**入口**（不是配套工具），且是用户点名要的能力 |

前两组由折叠清单本身保证（它们从不写进去）。第三组是**代码层硬保护**：
`paging.mjs` 的 `DEFAULT_NEVER_FOLD_TOOL_PATTERNS`，一个 `agents@subagent` 模式
**写了也不生效**。

**为什么必须硬保护而不是「这次别写进去」**：折叠成员是**测量结果**，重跑就会变。
`subagent` 在历史档案里是 0% 使用率，但那是因为 0.4.1 以前这个预设**根本没有
`delegation` 行** —— 工具不存在，自然不会有人调用。下次拿新档案重跑判据，
它照旧会排到成本表最前面被折走。把「主入口不被折叠」交给记忆而不是代码，
就是一次编辑之外的事故。

配套的编排工具（`list_agents` / `send_message` / `wait_agent` /
`list_subagent_models`）在 v1.0.0 **也退出了折叠**。它们过去被折的理由是
「只配合、不发起派工」，但那混淆了「罕见」与「可省」：实际派工时这四次调用全在路径上，
而折叠让每次派工先付一次激活。它们没有进代码层硬保护 —— 只是罕见，不具结构特殊性，
想要它们的部署仍可自行折叠。

<details>
<summary>判据（可复算）</summary>

v1.0.0 的判据是**三条同时成立**：定义占用 `>= 90` token、调用它的会话 `> 10%` 以外
（即确实罕见）、**且它不在「编辑—构建—验证」循环及其派工路径上**。

第三条是 0.4.3–0.4.4 缺的那条，也是 `subagent` 被折错的根因。前两条是**流行度测试**，
它们无法区分「冷门工具」与「在主路径上但跨会话少见」的工具。

数据来源与口径：`scripts/tool-cost-audit.py`（扫 `$DSH_HOME/sessions`，按 `agentPreset`
分桶，`tok4 = ceil(len(JSON)/4)` 对齐 `dsh-token-meter` 的 `estimateToolsTokens`；
频次同时计 `tool/call` 与 `tool/ptc-dispatch`）。原始数字见 `runs/prefixslim/outputs/`。

⚠️ 该脚本的 `--new-tool-grace-days`（默认 14 天）与曝光样本下限（20 会话）是必要的保护：
一个刚上线的工具在旧档案里必然 0% 使用率，直接套判据等于用未经验证的数据否决新功能。

想换成自己的口径：`foldedToolPatterns: []` 只关折叠，或直接写自己的 namespace 列表。
`neverFoldToolPatterns` 只能**加**名字，不能减 —— 这是刻意的。

⚠️ 前缀族（`mcp__*`）的成员要到运行时才知道，所以**不进** `tool_activate` 的静态清单；
传错 namespace 时错误信息会列出当前真实可用的那些。

</details>


**为什么要分两个指令文件**：`agent-instructions` 的用户全局链是**硬编码路径**
（`$DSH_HOME/AGENTS.md` + `<agentsHome>/AGENTS.md`），没有按预设区分的开关 —— 写在里面的东西
对**所有**挂载了加载器的预设生效（青羽、官方 standard / ptc / minimal、梁神）。所以：

| 文件 | 放什么 | 谁读 |
|---|---|---|
| `$DSH_HOME/AGENTS.md` | 对所有预设都成立的规矩：语言要求、调研优先 | 所有预设（加载器） |
| `$DSH_HOME/qingyu/AGENTS.md` | 本模式专有：persona、身份、落款、派工协议、对等通道 | 只有青羽（`preset-instructions` 行） |

把部署身份写进前者的效果是污染其他模式；写进后者才是「只在青羽生效」。

### 仓内维护的两份 persona 母版

多机部署时，`$DSH_HOME/qingyu/AGENTS.md` 的正确内容因机器而异（身份名、路径约定、工具链）。
本仓在 `presets/qingyu/` 下维护两份母版，**按机器取用**：

| 路径 | 目标机器 |
|---|---|
| `presets/qingyu/local/AGENTS.md` | Linux 侧 dsh |
| `presets/qingyu/pc240/AGENTS.md` | Windows 侧 dsh |

两份**结构完全一致**（同一套二级/三级标题序列），只有机器特征值不同：
身份名、落款、路径写法、通道脚本、环境清单。改规则时两份都要改，
只改一份会让两侧行为分叉——这正是这两份存在的理由。

两份都被仓根 `.gitignore` 的 `AGENTS.md` 规则覆盖，**不会进入公开仓**：
母版含内网地址与主机名。部署靠手工复制：

```bash
cp presets/qingyu/local/AGENTS.md "$DSH_HOME/qingyu/AGENTS.md"
```

（Windows 侧换成 `presets/qingyu/pc240/AGENTS.md` → `%DSH_HOME%\qingyu\AGENTS.md`。）

**为什么不自动渲染**：加载器按原文读取，不做变量替换；引入模板引擎等于给
「改一句话」增加一层间接。两份直白文本，diff 就能看出差异。

预设**内部**还有两个可调项，写在 `presets/qingyu/agent.cordis.yml` 的对应行里，
或在 profile patch 里按行 id 覆盖：

| 行 id | 键 | 默认 | 说明 |
|---|---|---|---|
| `prompt` | `keepPlanPolicy` | `true` | 是否保留 plan 模式的 `plan:policy` 段。plan 模式只靠这段约束，关掉等于放弃 plan 模式 |
| `prompt` | `includeWorkspaceLine` | `true` | 是否在 persona 末尾追加「Your working directory is …」 |

`prompt.mjs` 按 **allowlist** 过滤系统提示段，只保留：persona、plan 模式 `plan:policy`
（受上面开关）、PTC 传输段（仅 wire 带 `run_code` 时）、`tool:lsp`、宿主
`@deepseek-ai/dsh-timeline` 的 `timeline:planning` 段（任务树更新时机的指引；无 timeline 的
profile 上不存在，无副作用），以及 `tool:pty`（`@deepseek-ai/dsh-tool-terminal` 注册的终端
使用引导；名字是 `tool:pty` 而非 `tool:terminal`，没挂该行时是空转）。其它 section 一律丢弃。
timeline 的 `timeline:state` / `timeline:maintenance` 是 runtime context（不是 section），
不经过这个过滤。

---

## 卸载

```bash
dsh plugin --profile <profile> remove dsh-agent-preset-qingyu
```

再把它从该 profile `package.json` 的 `dsh.profile.bundles` 数组里删掉，
否则 dsh 启动时会报找不到这个 bundle。若你还在 patch 里设了 `default: qingyu`，
一并改回你原来的预设。

**回滚到装它之前**：profile 目录下的 `package.json`、`cordis.patch.yml` 可以直接用你自己的
版本控制或备份还原；本包只往这两处写入，且只在 harness home 之外。

---

## 它故意不做什么

- **不假装继承宿主没挂的行**。机制只有一条：**预设是会话工具面的成员清单**。
  profile 的 host 层把某些行 `disabled: true` 之后，那些行对会话就是**不存在**——
  不管 harness 别处有没有这个包。Web bundle（`@deepseek-ai/dsh-web-app/cordis.patch.yml`）
  正是在 host scope 关掉了整个 agent plane：shell、文件工具、job 控制、skill、goal、
  plan 模式、压缩、派工、todo、web 工具、`agent-instructions`，全部交给预设自己声明。
  所以本包的这些行**必须**逐行写上，不能靠"宿主全局挂载"的说法省掉。
  （早期版本的 README 与 yml 注释都写着"todo / ask-user / web 由 host 全局挂载"，那句话在
  web profile 下是错的，实测后果是会话里连 `todo_write` 都没有。）
- **不补宿主压根没有的行**。`time-context`（时间段落）与 `tool-schedule`（提醒工具）在
  host 层根本不存行，属于「只有预设才会挂」的项。这里不声明它们，是**有意不要**这项能力，
  不是漏补。
- **不要 artifact 渲染 / Office / 并行工作流**。`present`、`tool-office`、
`workflow-ptc` + `tool-workflow` 已随 dsh 0.4.0 从内核移除，0.4.0-rc.1 的预设不再声明它们。
  （`tool-ask-user` 曾在此列，2026-12-08 移出：见下条。）
- **不声明宿主已经挂好的护栏**（v1.0.0 核对）。`dsh-repeat-tool-reminder` 与
  `dsh-tool-call-timeout-policy` 在 `dsh-base` 的 458–462 / 418–419 行**已挂载**，
  且 Web bundle 的禁用清单**没有**它们。预设再声明一行会开新 scope、开新实例，
  结果是重复注入提醒——不是「多一层保险」。
  ⚠️ 概念陷阱，记在这里免得再踩：`Config.listConfigs` 报的 **`absent` 不是「没挂载」，
  而是「该包不导出 Config schema」**。`include:tool-executor-native` 与
  `include:timeout-policy` 都是 `absent`，但它们都**在运行**。
- **唯一的条件例外**：指令加载器（`agent-instructions`）。Web bundle 把 host 那行
  **无条件 disable**，让每个会话按自己的预设选择指令加载方式；预设不声明这行 = 会话根本读不到
  `AGENTS.md`（实测：`user/message` 里除了任务正文和 cwd 提醒之外什么都没有）。所以预设自己声明
  一行，并**在声明时检查 host 那行是否还在**：host 已启用（一次性 CLI profile 就是）则本行置
  `disabled`，避免同一份指令被投递两次（实测重复时是两条各 7,891 字节的相同基线）。
- **`tool-ask-user` 用 `mode: timed`，不用 `legacy`**（2026-12-08 加回）。Web profile 下
  回答者是 `dsh-client-ui-user-questions`：它认领请求、建好卡片，然后等一个**可能没人在看**的
  浏览器点击。`legacy` 就此永久阻塞，整个 turn 挂在那里；`timed` 到点把「没有回答」当作事实
  交还给模型，模型继续走。`timeout: 120` 取包 schema 默认值，不是拍脑袋的数字。
  （往 `mode` 里塞 `legacy` 等于把「没人看 UI」变成「会话卡死」，这是本行存在的唯一理由。）
- **不用 `dsh-persona` 的 `complete: true`**（v1.0.0 明确）。它能把 persona 变成**唯一**的
  系统提示段，看起来正好替掉自有的 `prompt.mjs`，但 complete 模式会抹掉**全部** section，
  包括 `plan:policy`——而 plan 模式**只靠这段文本**约束（它没有任何工具限制兜底）。
  省 149 行自有代码 vs 让 plan 模式「有状态、无规则」：后者是功能损坏。
  （工作区目录行不受影响：它是 `dsh-working-directory` 提供的 **required runtime context**，
  不是 section，`complete` 和 allowlist 都不过滤它。）
- **不写死模型**。provider / model / effort 属部署配置，不属预设。
- **不认领用户身份**。没有用户名、没有绝对路径、没有主机名、没有端口：工作区目录在组装时
  从会话里读，包目录按模块自身位置解析。
- **不做前端**。没有浏览器半、没有设置卡片、没有自定义 RPC。

---

## 已知限制

- 诊断信息里的 workspace 目录来自会话 header，所以在会话中途切换工作区不会改写已发出的提示。
- 分页依赖 `ctx.tools.restrict()`（agent 作用域）。若某个部署把该作用域拿掉，
  分页会自动降级为「不拦截」并告警一次——不会让会话失去工具。
- `presentation` 在 profile patch 里改，改完需要重载该 profile 才生效（预设是会话创建时绑定的）。
- **LSP 的 server 清单默认五种语言**（v1.0.3 起）：go / python / typescript / bash / yaml。
  `dsh-lsp-stdio` 的 `command` 在 **load 时**解析，一个坏条目会让**所有** provider 都不注册，
  所以 `lib/index.js` 的 `resolveLspServers` 在声明期就按「`${npmRoot}` 解析得到、command 可执行
  （PATH × PATHEXT）、入口模块存在」**逐项剔除并 warn**，全被剔除时整组不挂 —— 没装 pyright 只是少一项能力，
  不该让会话起不来。
  `.cmd` 陷阱仍在：provider spawn 时**不带 shell**，所以 py / ts / bash / yaml 都走 `node` +
  `${npmRoot}/<包>/` 入口，不点 `.cmd` 包装脚本（裸名 ENOENT、绝对路径 EINVAL）。
  要换清单**用插件 config 的 `lspServers` 传**，它整体替换预设默认值（唯一通道）。
  **要做强判据探活**先跑 `node scripts/lsp-probe.mjs`。
- **不要用 profile patch 覆盖 LSP 行**。1.0.0 的文档曾这么写，是错的：profile 层是 host
  层，写 `- id: lsp-stdio` 不会命中预设里的同名行，只会**再挂一份**同服务的 host 行，
  报 `service "lsp" has been registered at <Lsp>`；把 host 行删掉则退回
  `Preset services require isolate realms: lsp`（预设树拒绝挂载，会话起不来）。
  见 CHANGELOG v1.0.1。
- **TypeScript 必须是 5.x**。7.x 已移除 `tsserver`（改原生实现），
  `typescript-language-server` 找不到它就会拒绝启动。
- **持久化 shell 是有状态的**：一条命令把 shell 弄死（`exit`、前台死循环、把 PTY 关了）
  会污染同一会话的后续命令。长跑、服务、构建用后台作业，不要在持久 shell 里前台等。
- **后台作业唤醒上限**（v1.1.6）：青羽预设的顶层 `tool-jobs` 行设了
  `maxConsecutiveWakes: 1`（只对本预设生效，host 行那个 config 被 Web bundle 丢掉）。
  后台作业连续唤醒一次后不再自动续跑。
- **交互式终端的能力边界**（v1.1.5）：交互由模型自己分步 `terminal_send` / `terminal_read`
  驱动（REPL、命令式调试器、`y/N` 确认），**不依赖人喂 stdin**；无人值守任务优先用非交互参数
  （`-y` / `--non-interactive` / `PAGER=cat` / `ssh` key / `sudo -n`）。
  **不支持 TUI / 按键序列**：上游 `terminalType` 是 dumb 形态，没有方向键、功能键、BEL、
  resize、auto-start。**不做 GUI / 桌面自动化**（无鼠标、窗口、截图）。
- ~~`test/preset-instructions.test.mjs` 有 3 项既有失败~~ **已修复（v1.0.0）**：
  根因是测试用 POSIX 风格假路径（`/srv/harness`、`/srv/own.md`）—— 对 `path.posix` 是绝对路径，
  对 `path.win32` 不是，`resolve()` / `join()` 于是拼出 cwd 前缀、`displayPath` 的前缀也拼出反斜杠。
  这是**测试与实现的路径契约不一致**，不是实现 bug（`lib/` 未改）。修法是让测试用同一套 `path`
  函数构造期望值（`resolve(tmpdir(), ...)`、`join(root, ...)`），断言口径随平台走而不是绕开断言。
  现在 `node --test test/` 在两平台都是全绿（v1.0.6 / v1.0.7 时为 96 项，v1.1.1 起 100 项，v1.1.2 起 102 项，v1.1.5 起 106 项）。


---

## 许可

MIT
