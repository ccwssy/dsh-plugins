# Changelog

版本号跟随 `package.json` / `VERSION`。用法与安装见 [README.md](README.md)。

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
