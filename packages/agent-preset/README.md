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
| 自带注册器 | 插件激活时把 `presets/qingyu/` 注册进 harness 的 agent-preset registry，**不用手抄任何插件行到 profile** |
| 工作区指令 | 自己声明 `agent-instructions` 行：`.git` 项目根到会话 cwd 的每层 `AGENTS.md`/`CLAUDE.md`（含 `.local.md`）+ 用户全局 `~/.dsh/AGENTS.md`，按 `instructionsMaxBytes` 分链预算 |
| 文件工具 | 自己声明 `tool-fs` + `tool-fs-search` 行：`read` / `write` / `edit` / `glob` / `grep` / **`read_image`**。Web bundle 会在 host scope 关掉这两行，不自行声明的话 web profile 的会话**没有任何文件工具**（连图片都读不了） |
| 命令执行 | 自己声明 `tool-bash` / `tool-pwsh` 两行，`disabled` 用 `!!js` 按平台二选一（Linux/macOS 挂 bash，Windows 挂 pwsh）。同因：Web bundle 在 host scope 关掉这两行，不声明 = 会话里没有 shell |
| 派工 | 自己声明 `delegation` 组行：`tool-subagent-control`（`list_agents` / `send_message` / `wait_agent`）、`tool-subagent`（`subagent`，`modelSelection` + `modelDiscovery`）、`tool-subagent-fork`（`subagent_fork`）。不声明 = 只能 shell 拉起第二个 dsh 进程，子会话不在当前代理树里 |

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
把下面的 `<path-to-this-package>` 换成本仓里 `packages/agent-preset` 的绝对路径。

### 从本地目录安装（开发/自用）

```bash
dsh plugin --profile <profile> add file:/absolute/path/to/packages/agent-preset
```

### 从 npm 安装（发布后）

```bash
dsh plugin --profile <profile> add dsh-agent-preset-qingyu
```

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
    maxActiveNamespaces: 3
    instructions: true
    instructionsMaxBytes: 65536
```

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 是否把预设声明进 registry。`false` = 从 roster 移除，不动其它插件 |
| `presentation` | `'ptc'` \| `'native'` | `'ptc'` | `ptc`：线上只有 `run_code`；`native`：原生工具清单。切换会禁用/启用 `tool-executor-ptc` 行 |
| `personaPrefix` | string | 见 `presets/qingyu/agent.cordis.yml` | 直接替换 persona 正文。想换成自己的话就用它，别改包内文件 |
| `pagedToolPatterns` | string[] | `['mcp__*']` | 前缀 glob，命中且未激活的工具不进会话可见面。传 `[]` 关闭分页 |
| `maxActiveNamespaces` | integer >= 1 | `3` | 同时激活的命名空间上限，超出按 LRU 驱逐 |
| `instructions` | boolean | `true` | 是否加载工作区指令文件（`AGENTS.md` 等）。`false` = 该行不声明，会话读不到任何指令文件 |
| `instructionsMaxBytes` | integer >= 1 | `65536` | 每条指令链（用户全局 / 项目）的字节预算，与 harness 默认一致 |
| `instructionFileCandidates` | string[] | `['AGENTS.md','CLAUDE.md','AGENTS.local.md','CLAUDE.local.md']` | 每个目录内按序探测的文件名，从宽到具体 |
| `presetInstructions` | boolean | `true` | 是否注入本预设**专属**的指令文件（`preset-instructions` 行）。`false` = 该行不声明 |
| `presetInstructionFile` | string | `'qingyu/AGENTS.md'` | 专属指令文件路径，相对 `$DSH_HOME`（`~/.dsh`）；绝对路径原样使用 |
| `presetInstructionsMaxBytes` | integer >= 1 | `65536` | 专属指令文件的字节上限，超限视为缺失并告警一次 |

**为什么要分两个指令文件**：`agent-instructions` 的用户全局链是**硬编码路径**
（`$DSH_HOME/AGENTS.md` + `<agentsHome>/AGENTS.md`），没有按预设区分的开关 —— 写在里面的东西
对**所有**挂载了加载器的预设生效（青羽、官方 standard / ptc / minimal、梁神）。所以：

| 文件 | 放什么 | 谁读 |
|---|---|---|
| `$DSH_HOME/AGENTS.md` | 对所有预设都成立的规矩：语言要求、调研优先 | 所有预设（加载器） |
| `$DSH_HOME/qingyu/AGENTS.md` | 本模式专有：persona、身份、落款、派工协议、对等通道 | 只有青羽（`preset-instructions` 行） |

把部署身份写进前者的效果是污染其他模式；写进后者才是「只在青羽生效」。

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

- **不管 harness 的全局组合**。shell、文件工具、job 控制、skill、goal、plan 模式、压缩、
  子代理、todo、ask-user、web 工具都由 host 组合全局挂载，会话天然可用。预设再挂一遍只会
  产生重复注册，不能"替换"宿主行——所以本包这些行一行都不重挂。
- **唯一的例外，且是被迫的**：指令加载器（`agent-instructions`）。Web bundle 把 host 那行
  **无条件 disable**，让每个会话按自己的预设选择指令加载方式；预设不声明这行 = 会话根本读不到
  `AGENTS.md`（实测：`user/message` 里除了任务正文和 cwd 提醒之外什么都没有）。所以预设自己声明
  一行，并**在声明时检查 host 那行是否还在**：host 已启用（一次性 CLI profile 就是）则本行置
  `disabled`，避免同一份指令被投递两次（实测重复时是两条各 7,891 字节的相同基线）。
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