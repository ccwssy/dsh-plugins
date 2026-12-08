# dsh-agent-preset-qingyu（青羽模式）

一个给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）用的
**极简 agent 预设**：把系统提示压到一小段通用 persona，把工具面收成一个传输工具，
再把 MCP 这类高扇出工具族按需分页。目标只有一个——**长任务里每个请求的静态上下文尽量小**。

预设 id 固定为 `qingyu`，显示名「青羽模式」。

---

## 它做什么

| 机制 | 效果 |
|---|---|
| 极简 persona | 系统提示只剩「persona + 工作区目录」，其余 harness 段落（身份、web 说明、文件引用、结构化输出、工具指南）全部不进模型 |
| 会话级工具呈现 | 默认 `ptc`：线上只有一个 `run_code`，其它工具从程序内经生成的 SDK 调用 |
| 工具分页 | 匹配 `mcp__*` / `browser_*` / `task_board_*` / `team_*` / `squad*` / `ui_*` / `ssh_*` 七族前缀的工具默认不在会话可见面上，用 `tool_activate` 按需拉回（LRU 上限 3）。族没挂到就匹配不到，无副作用 |
| 成本折叠 | 本预设把 9 个「定义重、调用少」的低频工具折进同一套分页机制（`agents` / `a2a` / `misc` 三个 namespace），首请求工具面 27 → 18；`subagent` / `subagent_fork` 等入口由**代码层**硬保护，永不折叠 |
| 自带注册器 | 插件激活时把 `presets/qingyu/` 注册进 harness 的 agent-preset registry，**不用手抄任何插件行到 profile** |
| 工作区指令 | 自己声明 `agent-instructions` 行：`.git` 项目根到会话 cwd 的每层 `AGENTS.md`/`CLAUDE.md`（含 `.local.md`）+ 用户全局 `~/.dsh/AGENTS.md`，按 `instructionsMaxBytes` 分链预算 |
| 文件工具 | 自己声明 `tool-fs` + `tool-fs-search` 行：`read` / `write` / `edit` / `glob` / `grep` / **`read_image`**。Web bundle 会在 host scope 关掉这两行，不自行声明的话 web profile 的会话**没有任何文件工具**（连图片都读不了） |
| 命令执行 | 自己声明 `tool-bash` / `tool-pwsh` 两行，`disabled` 用 `!!js` 按平台二选一（Linux/macOS 挂 bash，Windows 挂 pwsh）。同因：Web bundle 在 host scope 关掉这两行，不声明 = 会话里没有 shell |
| 派工 | 自己声明 `delegation` 组行：`tool-subagent-control`（`list_agents` / `send_message` / `wait_agent`）、`tool-subagent`（`subagent`，`modelSelection` + `modelDiscovery`）、`tool-subagent-fork`（`subagent_fork`）。不声明 = 只能 shell 拉起第二个 dsh 进程，子会话不在当前代理树里 |
| 任务清单 | 自己声明 `tool-todo` 行：`todo_write`。同因：Web bundle 在 host scope 关掉这行，不声明 = 会话**没有任务清单工具**，只能把计划写在正文里 |
| Web 工具 | 自己声明 `tool-web` 行：`web_fetch` / `web_search`。Web bundle 同样在 host scope 关掉，不声明 = 无法抓网页 |
| 后台作业 | 自己声明 `tool-jobs` 行：`job_output` / `job_kill` 等模型侧控制。作业**注册表**留在 host plane，这里只挂控制面。不声明 = `run_in_background` 拉起的命令读不到也停不掉 |
| 技能 | 自己声明 `skill-filesystem` + `tool-skill` 行。技能**注册表**（`skill`）留在 host plane，本地发现与模型侧加载器归预设。不声明 = 会话没有技能目录 |
| 目标 | 自己声明 `command-goal` + `tool-goal` 行。goal 服务与轮次驱动留在 host plane，预设只挂 `/goal` 命令和模型侧工具 |
| plan 模式 | 自己声明 `planning` 组（`isolate.planMode`）：`plan-mode` 行。`dsh-plan-mode` 是 Cordis 服务，必须包在 `isolate` 组里，否则 preset registry 直接拒绝挂载 |
| 压缩 | 自己声明 `compaction` 组（`isolate.compaction` + `toolResultPruner`）：`compaction-basic`、`command-compact`、`tool-result-pruner`。两个都是服务，同样必须进 realm。不声明 = 长会话无法自我压缩 |

实测（同一任务、同一 profile，仅换预设）：系统提示 **62,750 → 26,505 字符（42.2%）**，
线上工具条数 **23 → 1（4.3%）**，单次任务总 token **38,164 → 17,758（46.5%）**。
完整数字与测量方法见 [`docs/design.md`](docs/design.md)。

> 对照基线 `liangshen` 已于 2026-11-30 下线（从 web profile 的 `bundles` 移除）。
> 上面的比值是**它下线前的历史实测**，不再可复现；复现对照需要自己装一个基线预设。

---

## 环境要求

- `dsh` **>= 0.2.2-rc.1**（`package.json` 的 `dsh.engines.dsh`；实测于 0.2.2-rc.5）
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
cd packages/agent-preset && node --test test/    # 13 项全绿，含双挂载判定与配置覆盖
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
```

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 是否把预设声明进 registry。`false` = 从 roster 移除，不动其它插件 |
| `presentation` | `'ptc'` \| `'native'` | `'ptc'` | `ptc`：线上只有 `run_code`；`native`：原生工具清单。切换会禁用/启用 `tool-executor-ptc` 行 |
| `personaPrefix` | string | 见 `presets/qingyu/agent.cordis.yml` | 直接替换 persona 正文。想换成自己的话就用它，别改包内文件 |
| `pagedToolPatterns` | string[] | `['mcp__*']` | **部署**族的 glob，命中且未激活的工具不进会话可见面。profile 传值会**整体替换**本行默认值（这是本键的约定）。传 `[]` 关闭分页 |
| `foldedToolPatterns` | string[] | 见下表 | 本预设的**成本折叠**，`ns@prefix*` / `ns@name` 形式，同 namespace 一次激活。**没有 profile 键写它**，所以覆盖 `pagedToolPatterns` 不会把它冲掉。传 `[]` 只关折叠、保留部署分页 |
| `neverFoldToolPatterns` | string[] | `['subagent','subagent_fork']` | **追加**到永不折叠白名单。只增不减：内置那两个由 `paging.mjs` 的 `DEFAULT_NEVER_FOLD_TOOL_PATTERNS` 保证，传 `[]` 也不会放开。条目是工具名或 `prefix*`，按**工具名**匹配（`agents@subagent` 这种折叠写法里带 namespace 也一样命中） |
| `maxActiveNamespaces` | integer >= 1 | `3` | 同时激活的命名空间上限，超出按 LRU 驱逐 |
| `instructions` | boolean | `true` | 是否加载工作区指令文件（`AGENTS.md` 等）。`false` = 该行不声明，会话读不到任何指令文件 |
| `instructionsMaxBytes` | integer >= 1 | `65536` | 每条指令链（用户全局 / 项目）的字节预算，与 harness 默认一致 |
| `instructionFileCandidates` | string[] | `['AGENTS.md','CLAUDE.md','AGENTS.local.md','CLAUDE.local.md']` | 每个目录内按序探测的文件名，从宽到具体 |
| `presetInstructions` | boolean | `true` | 是否注入本预设**专属**的指令文件（`preset-instructions` 行）。`false` = 该行不声明 |
| `presetInstructionFile` | string | `'qingyu/AGENTS.md'` | 专属指令文件路径，相对 `$DSH_HOME`（`~/.dsh`）；绝对路径原样使用 |
| `presetInstructionsMaxBytes` | integer >= 1 | `65536` | 专属指令文件的字节上限，超限视为缺失并告警一次 |

### 成本折叠（`foldedToolPatterns`）

工具定义是**每个会话的每一次请求都要付**的固定成本，而工具本身可能整月不被调用。
本预设据此把 9 个「定义重、调用少」的工具折进 `tool_activate`：

| namespace | 折叠的工具 | 定义占用 | 会话调用占比 |
|---|---|---|---|
| `agents` | `list_agents` `send_message` `wait_agent` `list_subagent_models` | 592 | 0–1.2% |
| `a2a` | `a2a_call` | 221 | 5.3% |
| `misc` | `sidebar_open` `create_worktree` `read_image` `working_directory` | 697 | 0–3.5% |

效果（同一 profile、同一任务，改前/改后各跑实测）：**27 → 18 个工具，`tools` 段
5,381 → 3,923 token（-27.1%）**。

**折叠不等于删除**：`tool_activate` 常驻，且它的 description 直接列出上表——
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
`list_subagent_models`）留在折叠里：它们**配合**一次派工，不**发起**一次派工。

<details>
<summary>判据（可复算）</summary>

折叠条件同时满足三条：定义占用 `>= 90` token、**不到 10%** 的会话调用过它、
且不是上面那六个核心工具。数据来自本机 170 个 `qingyu` 会话档案，逐工具原始数字见
`runs/prefixslim/outputs/a3-before.json`。

判据是必要条件、不是充分条件：一个工具的**历史使用率可能不具代表性**（见上节的
`subagent`），所以判据之外还有 `neverFoldToolPatterns` 这一层。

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
  `workflow-ptc` + `tool-workflow` 同为预设专属行，本模式不用。
  （`tool-ask-user` 曾在此列，2026-12-08 移出：见下条。）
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

---

## 许可

MIT