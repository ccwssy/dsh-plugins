# Changelog

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)，版本号形如 `x.y.z`（不带 `v` 前缀）。
「升级后维护」见 `README.md`。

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
