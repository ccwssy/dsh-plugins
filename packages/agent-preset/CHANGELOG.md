# Changelog

版本号跟随 `package.json` / `VERSION`。用法与安装见 [README.md](README.md)。

## v1.1.7

**概述页文档同步：补齐 1.1.4–1.1.6 的能力并修顺描述。**

- `docs/overview.md` / `docs/overview.en.md`：新增「会话搜索」「交互式终端」「后台作业唤醒上限」三条（`tool-session-query`、`tool-terminal`、`tool-jobs` 的 `maxConsecutiveWakes: 1`）。
- 无代码/配置改动；`package.json` / `VERSION` 1.1.6 → 1.1.7；`test/terminal-realm.test.mjs` 版本断言同步。

## v1.1.6

**青羽预设的 `tool-jobs` 行加上 `maxConsecutiveWakes: 1`：唤醒上限只作用于青羽会话。**

- `presets/qingyu/agent.cordis.yml`：顶层 `tool-jobs` 行新增 `config: {maxConsecutiveWakes: 1}`。该行是预设自己的插件实例（host 的 `tool-jobs` 行被 Web bundle 禁用、config 到不了插件），所以上限只影响青羽，其他预设的唤醒策略不动。
- `README.md`：已知限制新增「后台作业唤醒上限」条目。
- `package.json` / `VERSION` 1.1.5 → 1.1.6（`lib/` 与 persona 不动、无新增依赖）。
- 回归：`node --test test/` → tests 106 / pass 106 / fail 0；`test/terminal-realm.test.mjs` 的 `tool-jobs` 断言改为 `config.maxConsecutiveWakes === 1`，版本断言同步 1.1.6。

## v1.1.5

**青羽预设接入 `@deepseek-ai/dsh-tool-terminal`：新增 6 个 `terminal_*` 交互式终端工具（与持久化 shell 同 `isolate.terminals` realm），`terminal_send(run_in_background)` 成为本预设首个后台作业生产者，接回既有 `tool-jobs` 行。**

- `presets/qingyu/agent.cordis.yml`：在 `persistent-shell` 组（`isolate.terminals: true`）末尾新增 `tool-terminal` 行（`@deepseek-ai/dsh-tool-terminal`，无 `config`、无 `disabled`，用上游默认 `enableRunInBackground: true` / `maxResultBytes: 262144`），实现 6 个工具：`terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` / `terminal_close` / `terminal_list`。

  为什么必须进 `persistent-shell` 组：`dsh-tool-terminal` 注入 `terminals` 服务；`ctx.terminals` 按 realm 解析，顶层平铺会被 preset registry 以 `Preset services require isolate realms` 拒挂整棵预设（与 `lsp-stack` 同一条教训）。

  后台路径：`terminal_send(run_in_background: true)` 返回的 job id 落 `ctx.jobs`，由已在的顶层 `tool-jobs` 行（`job_output` / `job_kill`）消费。该行与 `bash`（`dsh-tool-bash-persistent`）**零改动**。

  未加 `maxConsecutiveWakes` 护栏：`tool-jobs` 行仍无 `config`；该护栏影响跨全部预设的唤醒策略，不在本单范围（已记入主控遗留，单独一单裁决）。

- `presets/qingyu/prompt.mjs`：allowlist 新增常量 `PTY_SECTION_NAME = 'tool:pty'`（`@deepseek-ai/dsh-tool-terminal` 注册的终端使用引导；段名是 `tool:pty` 而非 `tool:terminal`）。白名单式过滤，不加则 6 个工具带引导段被丢弃；没有挂该行时是空转。

- `README.md`：工具面表格新增「交互式终端」行；「已知限制」新增能力边界条目——交互由模型分步 `terminal_send` / `terminal_read` 驱动（不依赖人喂 stdin，无人值守优先非交互参数）、**不支持 TUI / 按键序列**（上游 `terminalType` 为 dumb 形态：无方向键、功能键、BEL、resize、auto-start）、**不做 GUI / 桌面自动化**；prompt allowlist 说明与回归测试项数同步；历史实测表原样未动。

- `package.json` / `VERSION` 1.1.4 → 1.1.5（`engines.dsh` 与 peer 范围不变，`lib/` 与 persona 不动；无新增依赖、无新增 config 键、`paging` 折叠清单不动）。

- 回归：`node --test test/` → tests 106 / pass 106 / fail 0（新增 `test/terminal-realm.test.mjs` 4 项：realm 归位、`tool:pty` 保段、`tool-jobs` 行、版本与文档一致）。

## v1.1.4

**工具面新增 `tool-session-query`（dsh 0.4 会话全文搜索实验性只读工具），挂载前提是 profile bundles 含 `@deepseek-ai/dsh-experimental-session-search`。**

- `presets/qingyu/agent.cordis.yml`：`tool-skill` 之后新增 `tool-session-query` 行（`@deepseek-ai/dsh-tool-session-query`），附注释说明五个只读工具与 host 侧 `sessionSearch` 索引来源。
- `README.md`：工具面表格新增「会话搜索」行。
- `package.json` / `VERSION` 1.1.3 → 1.1.4（`engines.dsh` 与 peer 范围不变，`lib/` 与 persona 不动）。
- 回归：本包 `node --test test/`。

## v1.1.3

**补 npm 仓库元数据：`repository.directory` 指向本 monorepo 子目录，支持按包名 tag 查更新；无代码变动。**

- `package.json`：新增 `repository`（`https://github.com/ccwssy/dsh-plugins.git`，`directory: packages/agent-preset`）；版本号 1.1.2 → 1.1.3。
- `VERSION` → 1.1.3；`engines.dsh` / peer 范围不变，`lib/` 与 persona 不动。

## v1.1.2

**persona 补「No code sprawl」防屎山规则（英文 1 条 bullet），README 人格行同步；工具面零变动。**

防止模型堆平行实现、新增层 / 文件 / 开关、留死代码与魔数。只加这一条英文 bullet，
工具行、并行编排与 Goal 规则保持 1.1.1 原样。

### 改动

- `presets/qingyu/agent.cordis.yml`：persona `prefix` 8 条 bullet 之后追加 1 条英文 bullet
  （291 字符，persona 1,767 → 2,059）：先扩展现有代码再加 helper / 层 / 文件 / 开关；
  新机制必须在同一次改动里替换并删掉旧实现；不留死代码、注释掉的块、无用 import、调试残留；
  常量具名代替散落字面量。工具行**零增删**——不加 Team，不回流 workflow，
  `delegation` / `command-goal` / `tool-goal` 等行原样。
- `README.md`：表格「编程专家人格」行更新字符数 1,767 → 2,059 并加入「防屎山」效果描述；
  末尾回归测试项数与命令注释同步。
- `package.json` / `VERSION` → 1.1.2（`engines.dsh` 与 peer 范围不变，`lib/` 不动）。
- 回归：`test/workflow-realm.test.mjs` 增断言——persona 含防屎山关键片段（`No code sprawl` /
  `delete the old one` / `dead code` / `name constants`）、仍无 Team 与 workflow 行、
  goal / subagent 行仍在、persona 无中文字符。

### 验证

- `node --test test/` → tests 102 / pass 102 / fail 0。
- 本机 Linux 无 0.4.0-rc.1 桌面 profile，真机加载由主控合并后复核（本版只改 persona 与文档）。

## v1.1.1

**适配 0.4 后并行编排缺口修正：persona 补英文并行派工 / Goal 规则，README 写清替代路径；不加 Team，工具面零变动。**

dsh 0.4.0 移除 workflow 引擎后，本预设只剩单层委派，模型不知道「独立子任务可以同回合并发派工」，
也不知道「Goal 只给跨回合长期目标」。本版只补这一句规则与对应文档，不新增任何插件行。

### 改动

- `presets/qingyu/agent.cordis.yml`：persona `prefix` 末尾补 1 条英文 bullet（418 字符，persona
  1,348 → 1,767）：独立子任务同回合多个 `subagent` 并发发起、`wait_agent` 收口、`send_message`
  追加；`create_goal` / `update_goal` 只用于跨回合长期目标；不调用不存在的工具（折叠族走
  `tool_activate`）。工具行**零增删**——`delegation`（`tool-subagent` / `tool-subagent-fork` /
  `tool-subagent-control`）与 `command-goal` / `tool-goal` 原样保留，不加 `dsh-agent-team` /
  `dsh-tool-agent-team`，不回流 `workflow-ptc` / `tool-workflow`。
- `presets/qingyu/agent.cordis.yml`：清掉与 0.4 现状矛盾/重复的 workflow 旧注释（「deliberately
  NOT part of this group」「`workflow` 三个组」等），改为指向 README「并行编排」与替代路径。
- `README.md`：「并行编排」行改写为可操作替代指引（并发的 `subagent` + `wait_agent` 收口 /
  已内置 Goal / Team 非默认、可选 / Cordis `delivery: 'caller'` 确定性编排）；persona 字符数
  同步 1,348 → 1,767。
- `package.json` / `VERSION` → 1.1.1（`engines.dsh` 与 peer 范围不变）。
- 回归：`test/workflow-realm.test.mjs` 增断言——无 Team/workflow 行、goal 与 subagent 行仍在、
  persona 含新规则且不声称 workflow 可用、README 含 Team 非默认措辞。

### 验证

- `node --test test/` → 见交付回执（pass 总数不少于 96）。
- 本机 Linux 无 0.4.0-rc.1 桌面 profile，真机加载由主控合并后复核（本版不改工具面）。

## v1.1.0

**适配 dsh 0.4.0-rc.1：移除已被 dsh 0.4 移除的 workflow 引擎行，兼容范围抬到 0.4。**

### 改动

- `presets/qingyu/agent.cordis.yml`：删除 `workflow` 组（`@deepseek-ai/dsh-workflow-ptc`、
  `@deepseek-ai/dsh-tool-workflow`，两包在 npm 上没有 0.4.x 发布）；同时删掉 `delegation`
  组上不再有提供方的 `isolate.workflowEngine`。其余被引用的 `@deepseek-ai/*` 包在
  0.4.0-rc.1 均仍有发布，所用事件/API（`system-prompt/assemble`、`plan:policy`、
  `tools:ptc-only`、`tools:sdk`、`agent/pre-step`、`agent/created`、`tools/result` 等）
  在 0.4.0-rc.1 中仍然存在。
- `package.json` / `VERSION` → 1.1.0；`engines.dsh` 与 peer 改为 `>=0.4.0-rc.1 <0.5.0`。
- 回归：`test/workflow-realm.test.mjs` 改为断言 0.4 不可用的 workflow 行/隔离键不回流。

### 验证

- `node --test test/`（结果见交付回执）。
- 在 0.4.0-rc.1 desktop profile 实测加载（结果见交付回执）。

## v1.0.8

**子代理默认推理档位降到 low（`agentOptions.reasoningEffort: low`）。**

主代理默认 high；委派出去的子任务多为调研 / 验证 / 独立脚本，给子代理最低档 effort
既便宜又快，委派才有正收益。路由（provider / model）仍继承父级，不钉死。

### 改动

- `presets/qingyu/agent.cordis.yml`：`delegation` 组的 `tool-subagent` 与
  `tool-subagent-fork` 两行各加 `agentOptions: { reasoningEffort: low }`。
- `VERSION` / `package.json` → 1.0.8。

### 验证

- `node --test test/` → tests 96 / pass 96 / fail 0。
- 已同步本机 web / headless 与 240 desktop 的 `profiles/*/node_modules/dsh-agent-preset-qingyu/`
  运行时副本（sha256 与前缀一致）。

## v1.0.7

**补回被 prompt 白名单挡掉的 `timeline:planning` 段；任务清单纪律收紧更新时机。**

为什么：`prompt.mjs` 的过滤是 allowlist，`@deepseek-ai/dsh-timeline`（host 插件）注册的规划
指引是一段 **section**（`timeline:planning`）。青羽预设没列它，于是 web profile 的会话带着
`timeline_*` 工具、却没有那段「什么时候更新任务树 / 交付前 `timeline_pull`」的指引——
"meaningful checkpoints" 只剩工具描述里一句模糊的话，长 turn 里进度条常停着不动（那是用户
唯一能看到的进度口）。与 v1.0.1 的 `tool:lsp` 是同一类洞（allowlist 漏列实际存在的段）。

### 改动

- `presets/qingyu/prompt.mjs`：allowlist 加 `timeline:planning`（`TIMELINE_SECTION_NAME`）。
  没有 timeline 的 profile 上该段不存在，无副作用。timeline 的 `timeline:state` /
  `timeline:maintenance` 是 runtime **context**，本来就不经过这个过滤。
- `presets/qingyu/{local,pc240}/AGENTS.md`（gitignored 本地母版，不进 public 仓）：任务清单
  纪律写清更新时机——每个可检查子步骤一结束就写；长操作 / 委派前先置 `active` + `note`，
  拿到结果立即写回；只标 `active` 不写结果是 0 进度。
- 不动 timeline 的 `reportsEnabled`，不动任何 profile 配置。
- `VERSION` / `package.json` → 1.0.7；README 测试数 95 → 96。

### 验证

- `cd packages/agent-preset && node --test test/` → tests 96 / pass 96 / fail 0
  （新增 1 条 `narrowSections` 用例，锁定 `timeline:planning` 被保留、未知段被丢）。
- 无新增依赖。

@author 喵

## v1.0.6

**README 与现状对齐：撤掉两条过期告警（LSP 默认清单、「3 项既有失败」），并把回归测试数量改对。**

为什么：`docs/dsh-plugins-dsh-agent-preset-hygiene-requirement.md`（任务 `agent-preset-hygiene`）要求
本包两平台 `node --test test/` 全绿、README 不留与现状不符的描述。实测 240（Windows）95 项全绿，
`fail` / `skipped` / `todo` 均为 0 —— 两条告警自 v1.0.0 / v1.0.3 起就不成立，属于**文档分叉**，不是测试红；
本轮不改 `lib/**`、`presets/**`，也没有用 `skip` / 删断言换绿。

### 改动

- README「已知限制」LSP 条：默认清单由「只有 Go」更正为 v1.0.3 起的五种语言
  （go / python / typescript / bash / yaml），并写明 `resolveLspServers` 在**声明期**剔除本机缺失项并 warn、
  全被剔除时整组不挂；`lspServers` 是整体替换默认值的唯一通道；`.cmd` 裸名 ENOENT / 绝对路径 EINVAL 的坑保留。
- README「已知限制」末尾：`test/preset-instructions.test.mjs` 的「3 项既有失败」改为**已修复事实**
  （v1.0.0 起测试用 `resolve(tmpdir(), …)` / `join(root, …)` 按平台构造期望值，路径契约本身未变）。
- README「验证」节：回归测试说明 `13 项全绿` → `95 项全绿`（该数字停在旧的用例数上）。
- `VERSION` 与 `package.json` 的 `version` 同步升到 `1.0.6`。

### 验证

- 240：`cd packages/agent-preset && node --test test/` → `tests 95` / `pass 95` / `fail 0` /
  `skipped 0` / `todo 0`，退出码 0（Node `I:\dsh_ops\node\node\node.exe`，v26.13.1）。
- 无新增依赖；改动范围仅 `README.md`、`CHANGELOG.md`、`VERSION`、`package.json`。

@author 小鱼2

## v1.0.5

**兼容声明与实现对齐：`engines.dsh` 下界收到 `0.3.0-rc.1`，0.2.x 不再声明支持。**

v1.0.4 把 preset 行从 `tool-executor-*` 换成 `tool-registry-*`（`@deepseek-ai/dsh-tool-registry-native`
首个发布版本是 `0.2.3-alpha.3`，0.2.2 及更早已无该包可解析），但 `package.json` 的
`dsh.engines.dsh` / `peerDependencies` 仍写着 `>=0.2.2-rc.1` —— 结果是在 0.2.x 上 dsh 不做拦截、
装得上、挂载时才失败（行 `never started`），失败面比版本门更晚、更难查。

### 改动

- 范围声明改到**顶层 `engines.dsh`**：`dsh-app-boot` 的 `evaluatePluginCompatibility` 只读
  `manifest.engines.dsh`，此前写在 `dsh.engines.dsh` 一直不被读取（真正生效的只有 peerDependencies）。
- 顶层 `engines.dsh` 与 `peerDependencies.@deepseek-ai/dsh` 同步为 `>=0.3.0-rc.1 <0.4.0`（两处必须逐字相等）。
- `VERSION` 补齐 1.0.4 漏改（此前停在 1.0.3），现与 `package.json` 同步为 1.0.5。
- 新增 `test/compat-engines.test.mjs` 三条不变量：两处范围逐字相等、下界不低于 0.3.0-rc.1、
  preset 里 `tool-executor-*` 零命中且 `tool-registry-*` 至少一行。

@author 喵

## v1.0.4
**适配 dsh 0.3.0-rc.1：执行器行从 `tool-executor-*` 迁移到 `tool-registry-*`。**
dsh 0.3.0-rc.1 起 npm 不再发布 `@deepseek-ai/dsh-tool-executor-native` /
`@deepseek-ai/dsh-tool-executor-ptc`（两包停在 0.2.3-alpha.2），改由 dsh-base 统一挂
`@deepseek-ai/dsh-tool-registry-native` / `tool-registry-ptc`。预设若继续声明旧行，
SDK / headless 会话在 `session/working-directory/set` 时会拿到
`tool-executor-*: never started`，A2A 桥、CLI 派工整条链路失败（实测 2026-12-13 /
aio-servers，dsh-web 本身不受影响）。
### 改动
- `presets/qingyu/agent.cordis.yml`：the-wire 两行改为 `tool-registry-native`（默认启用）
  / `tool-registry-ptc`（默认禁用），行注释不变。
- `lib/index.js`：`PRESENTATION_ROWS` 同步为 registry 行 id，presentation 翻转逻辑不变。
- `test/instructions.test.mjs`：presentation 断言同步到新行 id（91 个断言全过）。

## v1.0.3

**LSP 从「只 go」扩到 py / ts / bash / yaml，且一份配置跨平台：`${npmRoot}` 占位符 + 部署期剔除。**

### 1. 默认清单从一项变五项

`presets/qingyu/agent.cordis.yml` 的 `servers` 现在是 `go` / `python` / `typescript` /
`bash` / `yaml`。除 `go`（Go 的单一二进制，裸名两端都能 spawn）外，其余四项不写裸命令名，写
`command: node` + `args: ['${npmRoot}/<pkg>/<entry>.js', ...]`：

| 语言 | 入口 | 参数 |
|---|---|---|
| python | `pyright/langserver.index.js` | `--stdio` |
| typescript | `typescript-language-server/lib/cli.mjs` | `--stdio` |
| bash | `bash-language-server/out/cli.js` | `start` |
| yaml | `yaml-language-server/bin/yaml-language-server` | `--stdio` |

bash / yaml 依赖各自 npm 全局包装没装就**不参与**（被部署期剔除，见 §3），不会影响会话。

原因是**实测**，不是偏好（2026-12-09 / PC106 / Node v26.13.1）：

| 形态 | 结果 |
|---|---|
| `pyright-langserver`（裸名，PATH 上是 `.cmd`） | `spawn ENOENT` |
| `I:\...\pyright-langserver.cmd`（绝对路径） | `spawn EINVAL` |
| `node`（裸名）+ 入口 js | 正常退出 0 |

`dsh-subprocess-local` 的 spawn 不带 shell（`spawn.ts` 里没有任何 `cmd.exe`/`shell` 处理），
所以 win32 上任何 `.cmd` 包装都点不着。注意 `resolveExecutable` 在 win32 会按 PATHEXT 把裸名
解析成 `.cmd` 绝对路径——**load 阶段不报错，首次查询才炸**，这一层最难发现。

### 2. `${npmRoot}` 占位符

`command` 与 `args` 里可写 `${npmRoot}`，声明期用 `npm root -g` 解析（win32 经 shell 调
npm.cmd，命令是常量，无调用方输入），结果按进程缓存。这样预设本身仍然**不含任何绝对路径**，
而 win32 与 linux 用同一份清单——差别只在 npm 全局根的取值。

### 3. 部署期剔除：没装的 server 不该炸挂载

新增 `resolveLspServers()`，在 `declare()` 里、注册前筛一遍：`command` 解析不到，或 `args[0]`
是绝对路径但文件不存在，就丢掉该项并 `warn`。

理由是量级问题：`dsh-lsp-stdio` 在 load 时解析**全部** command，**任一失败就一个 server 都不发布**，
异常落到整个预设挂载上——「没装 pyright」会变成「会话起不来」。全都解析不到时整组 LSP 不挂
（等价 `lsp: false`），不留「工具在但永远回 no provider」的中间态。

#### 3.1 fix：预设自带清单也必须走这个剔除

`applyPresetOverrides` 原先在 `values.lspServers === undefined` 时**直接 return 预设原行**，而
`resolveLspServers` 只在有覆盖时才被调用。于是最常见的部署形态（不写 `lspServers`）拿到的是
**未解析的字面量** `"${npmRoot}/pyright/langserver.index.js"`。

这类失败**按构造就是静默的**：provider 只解析 `command`（`node`，找得到），从不去看 `args[0]`，
既不会报错也不会触发剔除，只在第一次 `.py`/`.ts` 查询时冒 `Cannot find module`。它比 `.cmd`
那版更隐蔽 —— 连 `dropped` 都不会打。

⇒ 预设自带清单现在在同一处解析与剔除，`warn` 也接到 `apply()` 的 logger 上。

**钉住它的测试**（`test/lsp-packaged.test.mjs`，新增）：把上面那行改回 `return row`，三条立刻变红
（`without an override the packaged placeholders are still resolved` /
`without an override a missing entry module is still dropped` /
`the realm is enabled by default`）。`test/lsp-realm.test.mjs` 里原来那条断言期望的是**未解析**的
字面量，等于把 bug 写成了预期行为，本次一并改正。

### 4. 测试

`node --test test/` → **91 pass / 0 fail**（v1.0.2 是 81）。

- `test/lsp-realm.test.mjs` 的默认清单断言更新为五项，且断言的是**已替换**的绝对入口
- 新增 `test/lsp-servers.test.mjs`：占位符未解析只丢依赖它的那项、占位符在 command 与 args
  都被替换、command 不可解析被丢、入口模块缺失被丢、相对首参不当入口、存活项不别名调用方数组
- 新增 `test/lsp-packaged.test.mjs`：**不写覆盖时**预设自带清单同样解析占位符、同样剔除缺失项
  （并 `warn`）、覆盖仍是替换而非合并、`lsp: false` 仍然整组移除

### 5. 部署侧探活

`node scripts/lsp-probe.mjs`（本仓现成的强判据）在 PC106 实测：

```
PASS  py  pyright-langserver         goToDefinition -> 第 15 行
PASS  ts  typescript-language-server goToDefinition -> 第 9 行
PASS  go  gopls                      goToDefinition -> 第 14 行
3/3 通过
```

## v1.0.2

**处理 v1.0.1 §5 记录的遗留：`workflowEngine` 改用共享命名 realm。**

### 1. `workflowEngine` 改用共享命名 realm

`delegation` 与 `workflow` 两个组现在都写 `isolate: { workflowEngine: 'workflow-engine' }`。

官方 `ptc.patch.yml` 把 `workflow-ptc` / `tool-workflow` 放在 `delegation` 组**内**、用 `true`（LocalRealm）。
青羽把这两行拆到独立的 `workflow` 组，于是两处 `true` 会各建一个互不可见的 realm——将来把 provider
挪进 `delegation` 时 `ctx.workflowEngine` 会**静默断链**：工具注册不上，不报错。

字符串 label 由所有携带它的 entry 共享，组怎么拆都解析到同一个 engine。`delegation` 组内目前没有
`workflowEngine` 消费者，所以这层隔离现在是**惰性的**——它的价值正是让将来那次移动不踩坑。

`test/workflow-realm.test.mjs` 钉住三件事：两组 label 相同、任何组都不得用布尔 label、provider 与
consumer 同组。

`node --test test/` → **81 pass / 0 fail**（v1.0.1 是 78）。

## v1.0.1

**修 1.0.0 的一个「会话起不来」缺陷：LSP 三件套平铺在预设顶层，注册表拒绝挂载整棵预设树。**

### 1. 根因：`lsp` 服务泄漏到 root realm

`@deepseek-ai/dsh-lsp` 提供的是 cordis 服务 `lsp`。预设树在注册表里是**自己的 realm**，
顶层平铺的服务行会把实现发布进 ROOT store，于是 `ctx.agentPresets` 在挂载结束的审计里
直接失败：

```
Preset services require isolate realms: lsp
```

后果不是「LSP 不可用」，是**预设挂载失败、会话创建不出来**——浏览器里只看到「青羽预设
加载失败」。同文件里 `compaction`、`planning`、`workflow` 三个组早就是这个形状，
1.0.0 加 LSP 时漏了这层。本机 2026-12-08 升级当天撞上，A2A 桥的投递前检查先报
`service "lsp" has been registered at <Lsp>`，删掉 host 行后变成 isolate 拒绝。

### 2. 修复：`lsp-stack` 组 + `isolate.lsp`

`lsp` / `lsp-stdio` / `tool-lsp` 收进一个 `lsp-stack` 组：

```yaml
- id: lsp-stack
  name: cordis:group
  group: true
  isolate:
    lsp: true
  config:
    - id: 'lsp'
      name: '@deepseek-ai/dsh-lsp'
    - id: lsp-stdio
      name: '@deepseek-ai/dsh-lsp-stdio'
      ...
    - id: tool-lsp
      name: '@deepseek-ai/dsh-tool-lsp'
```

消费者必须留在**同一 realm 内**：`ctx.lsp` 按 realm 解析，组外的 `tool-lsp` 看不到组内
provider，会静默降级为「no provider for this file」——不报错，只是每次调用白跑。

### 3. 部署清单的通道换成 config（1.0.0 的文档写错了）

1.0.0 的 README / §11 说 py / ts 清单「在 profile patch 里按 `lsp-stdio` 行 id 覆盖」。
**这条是错的**：profile 层是 host 层，写同 id 行不会命中预设里的行，只会**再挂一份**
同服务的 host 行（`service "lsp" has been registered at <Lsp>`）；把 host 行删掉则退回
上面那条 isolate 拒绝。两条路本机都走过。新增两个配置键：

| 键 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `lsp` | boolean | `true` | 整组开关。`false` = 把 `lsp-stack` 这一行**从组合里移除**（group 的 `disabled` 被 loader 忽略，见 §5），会话里没有 `lsp` 工具（也不会留下悬空的激活工具） |
| `lspServers` | map | `{ go: { command: gopls, extensionToLanguage: { '.go': go } } }` | **整体替换** `lsp-stdio.config.servers`，不合并。每项必须含 `command` 与非空 `extensionToLanguage`（键以 `.` 开头），可选 `args` / `env` / 三个计时与三个字节预算字段（这些 provider 会在 apply 时拒，见 §5）。形状不对时在设置面报错，而不是让整个预设挂载失败 |

### 4. 测试

新增 `test/lsp-realm.test.mjs`：三行同组且 `isolate.lsp === true`、顶层没有裸 LSP 行、
`lspServers` 整体替换且不动其它行、不别名调用方对象、`lsp: false` 整行移除、
17 种畸形 `lspServers` 全部被拒、`tool:lsp` 段落穿过 prompt 白名单、行 id 在各自树内唯一。

测试 76 → **78 pass**。

### 5. 复核补充（喵 review 后）

三处「代码改了但实际不生效」的地方补掉：

| 问题 | 事实 | 修法 |
|---|---|---|
| `lsp: false` 静默无效 | `cordis-plugin-loader` 的 `entry.disabled` 对 group 行恒 `false`（`if (this.options.group) return false`），打标记不会关掉任何子行；`group: false` 又会让子行 fiber 为 nil、`auditRows` 报 never started，整棵预设照样挂不上——等于换回本次要修的症状 | `applyPresetOverrides` 改为**从 rows 里 filter 掉** `lsp-stack` 行；测试断言该 id 不再存在，而不是 `disabled === true` |
| `lspServers` 校验有缺口 | provider 在 apply 时对 `shutdownTimeoutMs` / `killGraceMs`（`assertTimer`，≤ 2147483647）和 `maxMessageBytes` / `maxStderrBytes` / `maxDocumentBytes`（`assertPositiveInteger`）会 throw，`env` 不是 string map 也会被 schema 拒 → 全部落到**预设挂载失败**，比「LSP 不可用」严重一个量级 | 这些字段与 `env` 一并纳入 `lspServersOption`，`env` 同样深拷贝 |
| `tool:lsp` 段落被 prompt 过滤器丢掉 | `prompt.mjs` 是 allowlist（persona / `plan:policy` / PTC 两段），而 `dsh-tool-lsp` 注册的段落名是 `tool:lsp`——v1.0.0 声称的「自带英文指引段落」从未进过系统提示，模型只看到工具 description | `LSP_SECTION_NAME = 'tool:lsp'` 无条件加入 keep 列表；`lsp: false` 时该段落根本不存在，加了无副作用 |

`node --test test/` → **78 pass / 0 fail**（新增「移除行」「数值字段 / env 校验」「prompt 段落保留」三组断言）。

遗留（记录在案，v1.0.2 处理）：`delegation` 组没有 `isolate`，而官方 `ptc.patch.yml` 给它写了
`isolate: { workflowEngine: true }`。当前 `workflow-ptc` 在独立的 `workflow` 组里，不冲突；将来若把
`workflow-ptc` 移进 `delegation`，两处 `true` 会各建一个 LocalRealm，`ctx.workflowEngine` 就断了。

## v1.0.0

**0.x 开发期结束，转入 1.0.0 稳定线。青羽从「省 token 的通用助手」定型为「高效编码的编程专家」，
persona 与全部面向模型的提示词中文化；被派工执行方的设定不变。**

> 说明：`0.5.0` 从未提交、从未打 tag，是开发期工作区里的过渡版本号。
> 本轮把它与中文化一起收敛为 `1.0.0`，因此历史里不存在一个假的 `0.5.0`。
> 0.1.0–0.4.4 的历史条目一律未改动。

### 1. 呈现改 `native`，依据是本机自己的对照实测

| 呈现 | system 字符 | tools 字符 | 合计 | 工具数 | 首轮 token |
|---|---|---|---|---|---|
| `ptc` | 14,356 | 2,534 | 16,890 | 1 | 6,834 |
| `native` | 1,204 | 16,098 | 17,302 | 17 | 6,995 |

**两者只差 2.3%。** PTC 的前提是「一张 schema 代替几十张」，但在本预设的工具面规模下
「几十张」根本不出现，省下的定义被它自己的生成式 SDK 文本抵掉了。它留下的是**必付成本**：
每次工具调用都要在 `run_code` 里包一层程序——多一次模型往返、多一份输出 token，**全在热路径上**。

PTC 仍是正确选择，但**只在工具面真的扇出时**（挂 MCP 服务器）。那种部署在 profile patch 里
设 `presentation: ptc` 即可，本包无需改一行。

> **这组数字的适用范围**：`system` 列量自 **1,348 字符的英文 persona**，本版恢复英文后
> persona 仍是 1,348 字符（已复核），所以 `system` 列与 `native` 的结论依然成立。
> `tools` 列量自 native 下的 17 个工具定义，本版新增了 `lsp` / `tool_workflow`
> 等行，**工具数与 `tools` 字符会更高**，那部分要重测后才可引用（见 §14）。

### 2. 执行器改成「成对」控制（修一个会让会话失去传输的缺陷）

旧实现只认识 `tool-executor-ptc` 一行：`presentation: 'native'` 的语义是**把 PTC 行禁用**。
但禁用不等于挂上 native —— composition 里压根没有 `tool-executor-native` 这一行。
在 host 层不携带执行器的部署（**Web bundle 就是**）上，`presentation: native` 会让会话
**一个传输都没有**。

现在 composition 同时声明两行（native 启用、ptc 禁用），`applyPresetOverrides` 的语义改为
「禁用所有不是选中项的执行器」。`test/instructions.test.mjs` 用三条断言钉住：
选中项唯一且正确、默认是 native、切回 ptc 只是改配置。

### 3. persona 重写为编码质量纪律

从「helpful software engineer assistant + 6 条通用工作纪律」换成**只写模型默认不会做对的事**：

| 纪律 | 防的是什么失败 |
|---|---|
| Read before you write | 没读就改，改出与周边风格/错误处理不一致的代码 |
| Verify before you claim | 「我改好了」但没跑过 —— 自述不是证据 |
| Smallest correct change | 投机抽象、为不存在的情况加防御层、注释复述代码 |
| Errors are data | 裸 `catch`、空 `else`、把错误吞掉 |
| Ground every claim in tool output | 猜 API 名字、猜行为，而不去查 |
| Converge | 反复重新检查已经理解的东西 |
| Keep large output out | 把大段输出灌进对话；长构建要转后台 |

**persona 保持英文，1,348 字符**，与改造前逐字符等长。中文化试过又撤回，
理由与实测数据见 §15——那是一次数错了的优化，不是审美选择。

### 4. 普通 shell → 持久化 shell 组

编码循环是替「每条命令一个全新进程」付账的那个：每次重新进工作目录、重新导环境变量、
丢掉上一条命令设置的 shell 函数或激活的工具链。改成 `minimal` 预设同款的组：

```
persistent-shell (cordis:group, isolate.terminals)
  ├─ pty                 @deepseek-ai/dsh-terminal
  ├─ terminal-bash       + persistent-bash     (!!js 非 win32)
  └─ terminal-pwsh       + persistent-pwsh     (!!js win32, shellDialect: pwsh)
```

`isolate.terminals` 是**强制**的，不是风格：`dsh-terminal` 就是 `terminals` 服务，
realm 外的 provider 会发布到 root store，preset registry 直接拒绝挂载。
`timeoutMs: 300000` 取自 `minimal`——持久 shell 正是「该等长构建」的地方。

两平台 `!!js` 分支已实测求值：win32 下 `pty`/`terminal-pwsh`/`persistent-pwsh` 生效，
linux 下 `terminal-bash`/`persistent-bash` 生效，各 3 行，无死挂载。

### 5. 为什么**不用** `complete: true`

`dsh-persona` 的 `complete: true` 能把 persona 变成**唯一**的 system prompt 段，
原本打算用它替掉 149 行的 `prompt.mjs`。**查文档后放弃**：complete 模式会抹掉**全部** section，
包括 `plan:policy`——而 plan 模式**只靠这段文本**约束（它没有任何工具限制兜底）。

代价对比：省 149 行自有代码 vs 让 plan 模式变成「有状态、无规则」。
后者是功能损坏，前者只是代码整洁。**保留 `prompt.mjs`。**

（工作区目录行不受任何一方影响：它是 `dsh-working-directory` 提供的 **required runtime context**，
不是 section，`complete` 和 allowlist 都不过滤它。）

### 6. 折叠按编码主路径重估：`agents` 全族放开

旧判据是「定义 ≥ 90 token **且** 调用它的会话 < 10%」——**这是个流行度测试**。
它分不清「一个冷门工具」和「一个在本预设所服务的任务里处于主路径上的工具」。

折叠 `agents` 族（`list_agents` / `send_message` / `wait_agent` /
`list_subagent_models`）省下 592 token 定义，代价是**每次派工多一次激活**；
而折叠是每会话从日志重建的状态，激活一次就付一次，恰好付在延迟本就是抱怨点的路径上。

**一个跨会话罕见、但在会话内是核心的工具，不是折叠候选，是常驻。**

剩下 5 项确属编码外围：`a2a_call`（对等通道）+ `sidebar_open` / `create_worktree` /
`read_image` / `working_directory`。

`DEFAULT_NEVER_FOLD_TOOL_PATTERNS`（`subagent` / `subagent_fork`）保持不变：
那是**入口**的代码层硬保护。编排工具只是罕见、不具结构特殊性，部署仍可自行折叠；入口不行。

### 7. 修掉三处既有缺陷

1. **`foldedToolPatterns` / `neverFoldToolPatterns` 是「配了不生效」的静默坑。**
   README 从 0.4.3 起把它们列为 profile 可配项，但 `resolveConfig` **一个都没解析**，
   `applyPresetOverrides` 也**一个都没写**。照文档写 `foldedToolPatterns: []` 想关折叠，
   实测**完全无效且无任何报错**。现已接通，并用三条断言钉住（含拷贝非别名）。
2. **README 的 `docs/design.md` 是断链** —— 包内没有 `docs/` 目录，引用全部指向不存在的文件。
   已改为指向本 CHANGELOG 与 `agent.cordis.yml` 的实测注释。
3. **`locale` 元数据与本预设现状不符**（旧的「极简通用人格」表述已不成立），中英双份已更新。

### 8. 取消的计划项：两个护栏**不声明**

原计划要自己挂 `dsh-repeat-tool-reminder` 与 `dsh-tool-call-timeout-policy`。
**核对 `dsh-base` 后取消**：两行分别在 base 的 458–462 / 418–419 行**已挂载**，
且 web-app 的禁用清单（514–611）**没有**它们。

一个关键的概念纠错，写在这里免得下次再踩：`Config.listConfigs` 报的
**`absent` 不是「没挂载」，而是「该包不导出 Config schema」**。
`include:tool-executor-native` 与 `include:timeout-policy` 都是 `absent`，但它们都**在运行**。
照旧理解会重复挂载 → 开新 scope、开新实例 → 重复注入提醒。

### 9. 实测

| 项 | 结果 |
|---|---|
| `node --check` 五个模块 | 全 OK |
| 全量 `node --test test/` | **66 项：66 pass / 0 fail** |
| `node --test test/yaml.test.mjs`（新增） | **15 pass / 0 fail** |
| `node --test test/paging-fold.test.mjs` | 18 pass / 0 fail |
| `node --test test/instructions.test.mjs` | 24 pass / 0 fail |
| `readPresetDefinition` 真实解析 yml | 25 个顶层 row 全部解析，3 个模块行正确绝对化 |
| 执行器配对（native / ptc 双向） | 各恰好 1 个 LIVE，且是选中项 |
| `!!js` 平台求值 | win32 与 linux 各 3 行生效，无死挂载 |
| **LSP 强判据（三语言）** | **3/3 PASS**（见 §12） |
| `dsh --dump-config --profile headless` | **exit=0，stderr 0 行** |
| `dsh --dump-config --profile web` | exit=0，stderr 1 行——`dsh-think-zh` 未安装，**与本包无关的既有告警** |
| `dsh --dump-config --profile desktop` | CLI 拒绝（"managed exclusively by the Electron application"），改用包加载冒烟 |

### 10. 修掉 3 项 Windows 路径失败（判据已落地）

这 3 项在 v0.5.0 阶段是红的。按主控口径「测试和实现都要改，不要只改测试」，
先回答他提的自查问题：

> 调用点的拼接，是 `join(workspace, file)`，还是先过 `isAbsolute(file)`？

**答：`instructionPath` 第 109 行本来就有 `isAbsolute` 判定**（`isAbsolute(settings.file) ? settings.file : join(...)`），
所以主控担心的「分支一」**不成立**——不存在「join 假装尊重绝对路径」的隐患。

那 3 项红是**另一个根因**，实测复现如下：

| 测试名 | 断言位置 | 实际值 | 期望值 |
|---|---|---|---|
| an absolute file path is used as given… | `:55` | `\\192.168.2.4\Projects\srv\harness\qingyu\AGENTS.md` | `/srv/harness/qingyu/AGENTS.md` |
| display path prefers ~/ over an absolute home path | `:116` | `~\\x.md` | `~/x.md` |
| display path renders an explicit DSH_HOME as $DSH_HOME | `:126` | `$DSH_HOME\\qingyu\\AGENTS.md` | `$DSH_HOME/qingyu/AGENTS.md` |

**根因**：测试用 POSIX 风格假路径（`/srv/harness`）。`path.isAbsolute('/srv/harness')` 在 win32
上返回 **true**，但 `path.resolve('/srv/harness')` 在 win32 上把它当**相对路径**，拼成
`<cwd>\srv\harness`。两个函数对同一条 POSIX 串的判断不一致，测试因此撞上
`dshHome()` 里的 `resolve(fromEnv)`。

**两侧都改了**（同一 commit）：

- **测试侧**：路径全部改为用 `resolve`/`join`/`homedir()` **构造**，不再手写字面量。
  另修掉一个我自己的用例设计错误——原先拿 `tmpdir()` 当「home 之外」的样本，
  而 Windows 的 `tmpdir()` 就在 `%USERPROFILE%` 下，会被正确地折叠成 `~/`，
  等于在测错误的那个分支。现改为 `resolve(homedir(), '..', ...)`。
- **实现侧**：`displayPath` 新增 `posixTail()`，把符号根之后的尾部统一成 `/`。
  理由：那串是**给模型看的标签**（loader 自己也打印 `/` 风格的 `~/.dsh/AGENTS.md`），
  不是文件系统路径；两个平台各教模型一种写法没有意义。

结果：**51 → 66 项，全绿**。

### 11. 二期：LSP + 并行工作流（A5 / A8）

**A5 —— 精确代码导航。** 三行三个角色，缺一不可：

| 行 | 包 | 角色 |
|---|---|---|
| `lsp` | `@deepseek-ai/dsh-lsp` | 能力接缝（`ctx.lsp`），不产生工具 |
| `lsp-stdio` | `@deepseek-ai/dsh-lsp-stdio` | provider，按扩展名映射到语言服务器进程 |
| `tool-lsp` | `@deepseek-ai/dsh-tool-lsp` | 模型侧 `lsp` 工具（def/refs/impl/hover） |

为什么值得挂：编码任务里「这个符号在哪定义、改它会影响谁」用 grep 猜不准——
同名、同前缀、字符串里的名字都会命中。LSP 给的是语言服务器认可的真位置。

**先装包，再挂行。** 本机 dsh 安装里**没有**这三个包（221 个注册条目全查过，全盘也搜不到），
npm 上 `latest` 标签还指向旧的 `0.0.1-rc.5`，而本机 dsh 是 `0.2.2-rc.5`。必须显式装精确版本：

```
dsh plugin --profile desktop add @deepseek-ai/dsh-lsp@0.2.2-rc.5
dsh plugin --profile desktop add @deepseek-ai/dsh-lsp-stdio@0.2.2-rc.5
dsh plugin --profile desktop add @deepseek-ai/dsh-tool-lsp@0.2.2-rc.5
```

三个包都报 "declares no dsh.bundle — installed as a plain dependency"，
所以它们**不会自动成为 profile 层**，必须由预设声明行。

**server 清单的归属。** 预设只给 `go`（`gopls`，单个 `.exe`，裸名可 spawn），
py / ts 的完整清单留给部署侧在 profile patch 里整体覆盖。这不是偷懒，是实测结论：

| server | 裸名 spawn（provider 不带 shell） |
|---|---|
| `gopls` | **OK**（`.exe`） |
| `pyright-langserver` | **FAIL ENOENT**（win32 是 `.cmd` 包装脚本） |
| `typescript-language-server` | **FAIL ENOENT**（同上） |

`dsh-lsp-stdio` 的 README 明写 "launched without a shell"，且 `command` 在
**load 时**解析 —— 一个坏条目会让**所有** provider 都不注册。所以把坏条目写进预设
等于让整个 LSP 能力失效。win32 的正确绕法是 `command: node` +
`args: ['<npm-global>/node_modules/pyright/index.js', '--stdio']`，
绝对路径出现在 **profile** 里是合理的（profile 本就是部署特有文件）。

**A8 —— 并行编排。** `workflow` 组（`isolate.workflowEngine`）+
`workflow-ptc`（`maxConcurrentAgents: 3` / `maxTotalAgents: 64`）+ `tool-workflow`。
3/64 取自本机 desktop profile 既有值（12 核 32GB）。与 `delegation` 组是两件事：
后者单层派工，前者脚本化多代理编排。这两个包本机同样缺失，已按精确版本装入。

### 12. LSP 强判据与三个踩坑（部署期探活）

按主控口径，验收用**强判据**：真跑一次 `goToDefinition`，断言返回行号 == fixture 里
写死的值。弱判据（`--version` 有输出）拦不住「进程能起但索引不工作」，那种 server
比不挂更差——模型每次调用吃一次失败往返。

`scripts/lsp-probe.mjs` + `test/fixtures/{py,ts,go}/` 实现，结果：

| 语言 | server | 结果 |
|---|---|---|
| Python | `pyright-langserver --stdio` 1.1.414 | **PASS** → 第 15 行 |
| TypeScript | `typescript-language-server --stdio` 6.1.0 | **PASS** → 第 9 行 |
| Go | `gopls` v0.24.0 | **PASS** → 第 14 行 |

三个真踩到的坑，全部写进 README「已知限制」：

1. **UNC 路径**。仓库在网络共享上，而 `cmd.exe` 拒绝 UNC 工作目录，静默回退到
   `C:\Windows`。server 于是报 `no package metadata`（gopls）/ `could not find a
   valid TypeScript installation`（tsserver），而探活本身没毛病。修法：把 fixture
   复制到本地临时目录再探（`stageFixture`），探活在网络仓与本地仓行为一致。
2. **URI 构造**。手拼 `file:///` + 反斜杠替换，在 UNC 上产出 `file:////server/...`，
   server 直接拒绝："path cannot begin with two slash characters"。改用 `pathToFileURL`。
3. **TypeScript 7.x 删了 `tsserver`**。它已改成原生实现，`lib/` 里只剩
   `tsc.js`；`typescript-language-server` 需要 5.x 的 `tsserver.js`，
   装 7 会报 "Could not find a valid TypeScript installation"。已降至 5.9.3。

### 13. 修掉 `yaml.mjs` 的引号键缺陷

自己写的最小 YAML 读取器在 `splitKey` 里**扫描时处理了引号、返回时却没去掉**：
`'.go': go` 解析出的键是 `'.go'`（5 个字符，带引号）而不是 `.go`（3 个）。

**这为什么是致命而不是瑕疵**：`dsh-lsp-stdio` 按扩展名**精确匹配**键。
键里多两个引号 → 所有扩展名查找落空 → 每一次 LSP 查询都回 "no provider for this file"，
而**没有任何报错**。功能凭空消失，正好是主控最在意的那类静默失效。

修法：`splitKey` 末尾过 `unquoteKey()`，只剥**成对**的外层引号（`it's` 保持原样）。
新增 `test/yaml.test.mjs`（15 项）钉住：单引号键、双引号键、含冒号的引号键、
裸撇号键必须**抛错而不是瞎猜**、`!!js` 节点、块标量缩进、group 嵌套、flow 序列。

### 14. 未做的事

- **未部署到运行态**。包已装进 `profiles/desktop/node_modules`，但
  `dsh-agent-preset-qingyu` 本身是 `github:` 装下来的**拷贝**，预设改动要同步副本
  并重启 dsh-web 才生效。
- **预设的 LSP 行未在真实会话验证**。包与 server 都已就位、强判据 3/3 通过，
  但「预设挂上后模型真能调 `lsp`」需要新会话实测。
- **`tools` 段的真实成本未重测**。本版新增了 `lsp` / `tool_workflow` 等行，
  §1 表里 17 个工具 / 16,098 字符的 `tools` 列已不适用，需新会话重取。

### 15. 中文化试过，已撤回（附实测数据）

1.0.0 开发中途按需求把**全部面向模型的提示词**中文化过一轮：persona、plan 策略段、
工作区目录行、指令引导语与 header、`tool_activate` 的四个文案位。**现已全部恢复英文。**

**撤回的实测依据**：

| 项 | 英文 | 中文 | 差异 |
|---|---|---|---|
| persona 字符数 | 1,348 | 458 | 中文短 66% |
| persona token（`/4` 口径） | 337 | 115 | 中文「便宜 66%」 |
| persona token（按中文约 1 字 1 token 校正） | 337 | **≈367** | **中文反而贵约 9%** |

关键在第三行：`/4` 那条经验法则来自英文（英文约 4 字符/token），**中文一字≈一 token**，
用 `/4` 量中文会系统性低估约 **4 倍**。换算下来，中文化不但没省，反而略贵——
因为中文把「字符数」压下去了，但 token 数与英文持平略高。

`plan-mode.section` 同理：英文 2,358 字符，中文版 894 字符，`/4` 口径看着省了 60%，
按真实密度算则是持平的。

**连带发现（重要）**：`scripts/tool-cost-audit.py` 的 token 估算本身就是
`ceil(len(blob)/4)`（第 191、337 行），**它量中文同样低估 4 倍**。
所以「用这个脚本重测中文成本」这条路本身不成立——脚本要先改口径。

**以后若要重新评估语言选择**，正确做法不是用任何本地估算，而是取会话档案里
平台回传的 `usage.prompt_tokens`（tokenizer 自己算的，无口径问题）。

### 16. 仍未做的两件事

- `scripts/tool-cost-audit.py` 的 `/4` 口径**未修**：它对中文失真约 4 倍。
  本轮因为提示词恢复英文而不再是阻塞项，但脚本本身仍是个坑，
  谁拿它量中文内容都会得到错的数。
- **§1 的 `tools` 列未重测**：本版新增了 `lsp` / `tool_workflow` 等行，
  工具数与定义字符都已上升，那一列在重测前不可引用。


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
