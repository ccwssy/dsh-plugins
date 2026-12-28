# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，版本号形如 `x.y.z`（不带 `v` 前缀）。
「升级后维护」见 `README.md`。

## [0.4.3] - 2026-12-28

**文档同步：README 的 peerDependencies 说明更新到当前范围。**

- `README.md` §7「升级后维护」：peer 范围从 `0.2.2-rc.5` 改为 `>=0.4.0-rc.1 <0.5.0`。
- `package.json` / `VERSION` 0.4.2 → 0.4.3；无代码/配置改动。

## [0.4.2] - 2026-12-27

**补 npm 仓库元数据：`repository.directory` 指向本 monorepo 子目录，支持按包名 tag 查更新；无代码变动。**

- `package.json`：新增 `repository`（`https://github.com/ccwssy/dsh-plugins.git`，`directory: packages/plugin-turn-guard`）；版本号 0.4.1 → 0.4.2。
- `VERSION` → 0.4.2；`engines.dsh` / peer 范围与 `lib/` 不动。

## [0.4.1] - 2026-12-27

**适配 dsh 0.4.0-rc.1：放宽版本门，代码不需要改动。**

- `engines.dsh` / `peerDependencies.@deepseek-ai/dsh`：`>=0.2.2-rc.5 <0.4.0` →
  `>=0.4.0-rc.1 <0.5.0`；`VERSION` / `package.json` → 0.4.1。
- 对照 0.4.0-rc.1 源码核对：`agent/turn-stopping`（`{ turn, signal }` 且由
  `agentEvents()` 融合 `agent`）、`session/event`（`(session, event)`）、
  `agent.inject(UserMessage)` 均仍存在；`assistant/message.data` 仍带
  `turn` / `step` / `message.content` / `stream` / `interrupted`，判据与文案不变。
- `node --test test/`（结果见交付回执）。

## [0.4.0] - 2026-12-16

**reasoning-only stop 不再静默放行：末步只有 reasoning、无对外文本、无 tool call 时注入续跑。**

现场样本 `session-6047aacf`（provider `commandcode`、model `deepseek/deepseek-v4.1-flash`）：
seq 119 / 189 / 719 / 1004 的末步是 `{type:'reasoning', text}`，既无 `text` 块也无
`tool-call` 块，finish 为 `stop`。`llm-retry` 只覆盖失败码，合法 stop 不触发重试；
旧护栏在 `empty-text` 这一步早退放行，内核记 `completed`，任务中断且没有任何任务级恢复，
只能靠用户手打「继续」。本版把这种**结构性空转**识别出来。

判据（只看形状，与 reasoning 里写了什么无关）：

| 事实 | 来源 |
|---|---|
| 无对外文本 | 既有 `hasText`（`readAssistantText` 只收 `text` 块，reasoning 不计入）|
| 无 tool call | 既有 `hasToolCall` |
| 有非空 reasoning 块 | 新增事实 `hasReasoning`（v0.4.0，只判断存在性）|
| finish 为 `stop` / `tool-calls` | 既有 C1 |

以上同时成立 → 在既有 `maxResume` 额度内注入一次续跑（`why=reasoning-only`）；
达上限 → 放行，并沿用既有耗尽告警留痕。

- **不把 reasoning 并入对外文本词表**：reasoning 是内部独白（实测混多语言、自我对话、
  被截断的工具意图），喂进 promise/done/negated/partial 正则会制造大量误判；触发只靠结构。
- 既有真值表（有对外 `text` 的收尾）结论不变；空 / 空白 reasoning 仍按 `empty-text` 放行；
  有 tool-call、非可恢复 finish、`aborted`、`disabled` 均不注入（与旧一致）。
- 既有两行续跑日志逐字不变；新形态沿用同一行文案与耗尽告警。
- `maxResume` 默认值与合法区间、`config.js` 范围校验、运行时依赖均未动。
- 单测 34 → 39 项，全绿。

## [0.3.0] - 2026-12-13

**续跑耗尽不再静默：四种「不续跑」原因在日志层可区分。**

现场断点：护栏已装、日志看着正常、turn 照样 `completed`，而运维无法判断是
「护栏本不该拦」还是「续跑到上限、模型确实在空转」。旧实现里
`if (!decision.resume) return;` 一句话把四种原因一起吞掉。

| 原因 | 新增日志（前缀不变，仍可 grep `dsh: turn-guard:`） |
|---|---|
| `max-resume-reached` | `续跑额度已耗尽（why=max-resume-reached, maxResume=1, resumeCount=1, turn=1, step=25）` |
| `no-promise` | `未续跑（why=no-promise, turn=1, step=25）` |
| `aborted` | `未续跑（why=aborted, turn=1, step=25）` |
| `disabled` | `未续跑（why=disabled, turn=1, step=25）` |

- 既有两行（`第 N 次续跑（…）` / `[dry-run] 本应第 N 次续跑（…）`）**逐字不变**，只做追加。
- 其余不续跑原因（`has-tool-call` / `done-claimed` / `finish=…` / `stale-turn` …）保持静默：
  它们是多数 turn 的正常结局，逐条打日志只会把真正的信号淹没。
- `dryRun: true` 下不消耗额度，新增独立 dry 计数：超过上限那一次打
  `[dry-run] 本应已耗尽续跑额度（…）`，让「本应耗尽」在观测模式下也能看见。
- `enabled: false` 不再在钩子开头提前 return，改为交给 `decideResume()` 的 `disabled` 分支，
  判定结果不变（仍零注入），只为让该原因有日志可循。
- 判定逻辑（`decideResume()`）、`maxResume` 默认值 1 与合法区间 0..10 未动；无新增运行时依赖。
- 单测 30 → 34 项，全绿。

## [0.2.2] - 2026-12-13

**兼容声明对齐 0.3.x：`engines.dsh` / peer 上界由 `<0.3.0` 放宽到 `<0.4.0`。**

插件在本机与 240 的 dsh 0.3.0-rc.1 上均已加载（启动日志无 skipping / disabling），
旧声明会让升级门禁误判。下界保持 `>=0.2.2-rc.5`，回滚 0.2.2 仍可装。

## [0.2.1] - 2026-12-03

**Windows 桌面版上「装了却从未生效」的根因修复 + 判定精度重做。**

### 1. `dryRun` 默认值改为 `false`（P0）

旧默认 `true` 意味着「只打 `[dry-run]` 日志、不注入」。2026-12-03 在 PC106 桌面版实测到后果：

| 机器 | guard 配置来源 | `dryRun` | 同一段「接下来我将列出…」 |
|---|---|---|---|
| Linux 本机 | profile 手写了 `dryRun: false` | `false` | ✅ 注入续跑 |
| PC106 桌面版 | bundle 自动插入，无覆盖 | `true` | ❌ 完全不注入，直接 `completed` |

叠加 Electron GUI 没有控制台，那行日志无人可见 —— 属于最坏的失败形态。

**为什么不能只改 `cordis.patch.yml`**：Loader 的覆盖语义是「a matching override
replaces the complete config」（dsh 官方 host-plugin 文档）。profile 的 patch 只要写了
本插件的 `config:` 块（哪怕只有 enabled/maxResume），就会**整体替换** bundle 的 config，
`dryRun` 随之丢回默认值。实测 `--dump-config` 里确实看不到 `dryRun`。
所以默认值必须站在「真实生效」一侧；想观察命中率请显式写 `dryRun: true`。

### 2. `peerDependencies` 精确钉死 → 改为 `engines.dsh` 范围（P0）

旧值 `"@deepseek-ai/dsh": "0.2.2-rc.5"` 是精确版本，而 `peerDependenciesMeta.optional`
**被 dsh 完全忽略**（`dsh-app-boot` 里 `peerDependenciesMeta` 零命中）。用 dsh 自己的
`evaluatePluginCompatibility` 实测：0.2.2 / 0.2.3 / 0.3.0 全部不通过 ⇒ bundle 进
`skippedBundles`、profile 行进 `disabled`，**表现是「什么都没发生」**。

改为 `engines.dsh: ">=0.2.2-rc.5 <0.3.0"`（有 `engines.dsh` 时 peerDeps 被忽略）。
实测 0.2.2 / 0.2.3 通过，0.2.4 之前的 rc.4 与 0.3.0 仍被拦。README §7 的「只影响 pnpm 告警，
不影响加载」是错的，已更正。

### 3. 判定精度：消掉实测的 4 处误判 / 3 处漏判

| 场景 | 旧结果 | 新结果 | 判据 |
|---|---|---|---|
| `Everything checks out. Let me know if you need more.` | 误注入 | 不注入 | 否定/客套语境排除 |
| 代码块注释里写 `// 下一步我将重试` | 误注入 | 不注入 | **剥离围栏代码块与行内 code** |
| `我不会再去修改这个文件了，它已经正确。` | 误注入 | 不注入 | 否定前缀排除 |
| `服务马上就会重启完成，日志在 run.log。` | 误注入 | 不注入 | 描述他物的施动者排除 |
| `I finished reading X. Now I need to update it, so I will do that next.` | 漏判 | 注入 | 子动作完成识别 |
| `已完成前三个文件的重构，第 4 个文件接下来我会处理。` | 漏判 | 注入 | 部分完成 + 剩余标记 |
| `これから設定を修正します。`（日语） | 漏判 | 默认仍不命中，**可用 `extraPromisePattern` 增补** | 词表三档语义 |

配套改动：

- **只看末段**：先按空行取最后一段，再用 `TAIL_CHARS=600` 兜底。实测按字符数硬切会被
  「同一短句重复 200 遍」灌满，末句的完成报告被淹没。
- **词表三档**：`promisePattern`（整体替换）> `extraPromisePattern`（在默认之上增补）> 默认。
  旧实现只有整体替换，加一个日语词要复述整个中英表，漏词就退化那种语言。

### 4. 其他

- `lib/index.js` 之前没把 `extraPromisePattern`/`extraDonePattern` 传给判定函数（接线遗漏），已补。
- 测试 17 → 30 项，全绿。

## [0.2.0] - 2026-11-30

- **判定特征词改为可配置，默认覆盖中英文**（通用性修复）。
  此前 `PROMISE_PATTERN` / `DONE_PATTERN` 是纯中文正则硬编码在源码里，
  英文或日文用户永远匹配不到，插件对他们完全失效。现在：
  - 新增 config 项 `promisePattern` / `donePattern`，接受正则源码字符串；
  - 默认值扩到中英双语（`let me|i will|next i…` / `all done|completed|finished…`）；
  - 非法正则由 `Config` 拒收并报错，不再静默吞掉；
  - 修复用户自填 `/g`、`/y` 标志时 `lastIndex` 记忆导致连续调用漏判的隐藏 bug。
  测试 14 → 17 项。

## [0.1.1] - 2026-11-30

- **插件管理器卡片显示中文名称与中文说明**（「完工守卫」/ Turn Guard）。
  dsh 的插件元数据只认包内导出的 `locale/<lang>.json`（字段 `meta.title` / `meta.description`），
  读不到就回退 `package.json` 的 `name` 与 `description`，所以此前卡片标题是一串包名。
  本版新增 `locale/en.json` + `locale/zh.json`，并在 `package.json` 的 `exports` 放行
  `"./locale/*.json"`、`files` 加上 `locale`——`exports` 这一条最常被漏，
  漏了会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` 被静默吞掉，表现为「建了 locale 目录却还是英文」。

## [0.1.0] - 2026-11-30

首个版本。堵住 dsh 内核「最后一步只输出文字计划、没有任何 tool call 却被判 `completed`」的假完成缺口。

### 新增

- `agent/turn-stopping` 钩子接入：在 `agent-loop` 的二次退出判据之前触发
  （`dsh-agent-loop/lib/index.js` 第 803-810 行），于钩子内 `agent.inject()`
  写入 `inbox.next-step`，使 `nextStep.length === 0` 不成立，turn 继续下一步。
- 五项判定条件 C1–C5：
  - C1 本轮将记为 `completed`（`error`/`aborted`/`max-tokens` 不干预）
  - C2 最后一步无 `tool/call`
  - C3 该步文本含「未兑现承诺」特征词
  - C4 该步文本不含「完成宣告」特征词
  - C5 已续跑次数 < `maxResume`
- 护栏：`maxResume`（默认 1）、`enabled`（默认 true）、`dryRun`（默认 true）
- 固定前缀日志 `dsh: turn-guard:` 便于验收
- 单元测试 14 项，覆盖 C1–C5 各分支与 V2/V3/V4/V5 场景

### 修正（三次判据调整，均来自实测撞出）

- **v1.0.1** — C2 单独使用必然误伤：正常任务的收尾报告本来就不需要调工具。
  改为 C2 ∧ C3 ∧ C4 联合判定。判据设计缺陷在规则本身，不在实现方。
- **v1.0.2** — C4 原词表含裸词「通过 / 验收 / done」，会命中正常计划用语
  （「验收标准」「通过 run_code 验证」），属漏报。
  收紧为必须有主语的完成短语：`全部通过` / `验收通过` / `已完成验收` / `任务完成` 等。

### 说明

- 插件实体独立存放，不进 dsh 安装目录；仅通过 profile 挂载，故 `dsh` 升级不覆盖。
- `pnpm` 对 `file:` 依赖是**拷贝副本而非软链**，改代码后须
  `rm -rf node_modules/dsh-guard-turn-complete && pnpm install --force` 才生效。
