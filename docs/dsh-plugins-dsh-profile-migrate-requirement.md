# dsh-plugins-dsh-profile-migrate 需求书：profile 迁移工具 `migrate-profile.mjs`（web-submit/approval-rt → dsh-dispatch-hub）

> 版本：`dsh-dispatch-hub` 1.0.0 的配套脚本（本单不改插件版本号；若脚本随包发布，记在 CHANGELOG 的 Unreleased/1.0.0 节）
> 落款：主控 喵 编写，执行方 **小鱼2**（240 端 dsh，`--host 240`）
> 仓：`/mnt/data/project/infra-ops/dsh-plugins`（240 上映射 `P:\infra-ops\dsh-plugins`）
> 任务号：`profile-migrate`（派工 `--task profile-migrate`，交付物文件名一律用此任务号）
> 上游：`docs/dsh-tools-dispatch-chain-plan-v1.md` §3.4（改名波及面）、`docs/dsh-plugins-dsh-dispatch-hub-requirement.md`（1.0.0 交付）、`dsh-tools:docs/dsh-tools-dsh-hub-compat-requirement.md`

---

## 1. 背景与目标

本机 web profile 与 240 desktop profile 的迁移（deps / `dsh.profile.bundles` / `cordis.patch.yml` 三处 + approval/eventPush 配置）本次由主控手工完成；两处都是同一套步骤。为避免以后每台机器都手工重做，并让「漏改 bundles 导致插件不加载」这类坑可重复复现，本单写一个**幂等的 profile 迁移脚本**并配套 fixture 测试。脚本只改 profile 的 3 个文件，不跑 pnpm、不重启宿主；默认哨兵 `--dry-run`。

## 2. 现状

- `packages/dispatch-hub/`（1.0.0）：`package.json` 名字 `dsh-dispatch-hub`；合并了旧 `dsh-web-submit` + `dsh-approval-rt`；配置段 `approval.{enabled,serviceName,timeoutMs,retentionMs,notifyUrl,notifyToken}`、`eventPush.{enabled,url,token}`。
- 旧 profile 形态（本机 web 与 240 desktop 两份实例）：`package.json` 的 `dependencies` 仍有 `dsh-web-submit`/`dsh-approval-rt`（`github:ccwssy/dsh-plugins#path:/packages/…`）；`dsh.profile.bundles` 列旧名；`cordis.patch.yml` 有 `- id: dsh-web-submit` 行、`- insert:` 里的 `dsh-approval-rt` 块，以及（web 还有）独立的 `- id: dsh-approval-rt` 配置块。
- 仓内已有 `packages/dispatch-hub/test/*`（node --test 114 通过）与 `packages/dispatch-hub/README.md`（含迁移提示）。

## 3. 期望行为

### E1 入口与参数
- 新增 Node ESM 脚本（建议 `packages/dispatch-hub/scripts/migrate-profile.mjs`，零第三方依赖，shebang 可选）；命令行：
  `node packages/dispatch-hub/scripts/migrate-profile.mjs --profile <dir> [--dry-run|--apply] [--hub-ref <ref>] [--event-url <url>] [--event-token <tok> | --event-token-file <file>] [--json]`
  - 默认 `--dry-run`（不写任何文件）；`--apply` 才写。
  - `--hub-ref` 默认 `github:ccwssy/dsh-plugins#dsh-dispatch-hub@1.0.0&path:/packages/dispatch-hub`（可用 `--hub-version` 或整个 `--hub-ref` 覆盖）。
  - `--profile <dir>` 必须有 `package.json`；缺 `cordis.patch.yml` 时仍迁移 package.json，并在 warnings 注记。
  - 缺少 `event-token`/`event-token-file` 且未给 `--event-url` 时：`eventPush.enabled: false` + warning（不猜 token）；给了 url 没 token 同此。
- 退出码：成功 0；usage/文件非法 1；`--json` 时 stdout 单行 `{ok, changed:[...], warnings:[...], backupDir?, error?}`；非 `--json` 打印可读计划摘要。

### E2 迁移变换（幂等）
1. `package.json`：`dependencies` 删 `dsh-web-submit`/`dsh-approval-rt`，加 `dsh-dispatch-hub = <hub-ref>`；`dsh.profile.bundles` 把 `dsh-web-submit` 替换为 `dsh-dispatch-hub`、删 `dsh-approval-rt`，若缺 `dsh-dispatch-hub` 则补一次（不重复补）。JSON 缩进 2、UTF-8、保留其他字段。
2. `cordis.patch.yml`（**文本级**编辑，保留注释与结构）：
   - 找到 `- id: dsh-web-submit` 块：改 `id`/`name` 为 `dsh-dispatch-hub`；在块内 `config:` 合并加入 `approval:`（值：若旧 approval 配置块存在则取旧 `enabled/serviceName/timeoutMs/retentionMs/notifyUrl/notifyToken`，否则默认 `enabled:true, serviceName:webSubmitApprovals, timeoutMs:120000, retentionMs:600000, notifyUrl:''`）；加入/更新 `eventPush:`（`enabled`、`url`（默认 `http://127.0.0.1:9902/internal/event`）、`token`）。
   - 删除 `- insert:` 下的 `dsh-approval-rt` 条目（若该 insert 列表删空、只剩 `- insert:` 顶层行则整块删除）；删除独立的 `- id: dsh-approval-rt` 配置块（若存在）。
   - 若文件已是 `dsh-dispatch-hub` 且无旧块：**no-op**（`changed:[]`，退出 0）。
3. 备份：`--apply` 写文件前把改动涉及的 `package.json`（及 `cordis.patch.yml`、`pnpm-lock.yaml` 若存在）各备一份 `<原文件名>.bak-dispatch-hub-<yyyyMMddTHHmmss>`（同目录）；`--dry-run` 不建任何文件；备份前检查同名已存在则追加序号避免覆盖。
4. 不变量：不动 `node_modules/`、不动 `.plugin-manager/`、不动别的插件条目、不调用 pnpm、不打印 token（输出与 warnings 里以 `***` 替代）、不改文件权限以外的元数据。

### E3 测试（fixture profile）
- 在 `packages/dispatch-hub/test/` 新增 `migrate-profile.test.mjs`，用临时目录构造两类 fixture：
  a) web 形态（含注释、含 `- insert:` approval-rt 块、含独立 `- id: dsh-approval-rt` 块、`a2aPeers`）；
  b) desktop 形态（只有注释块的 approval-rt insert；无独立块；有 `a2aListenHost` 无 `a2aListenPort`）。
- 覆盖：
  1. `--dry-run`：输出计划（changed 项非空 / JSON ok），但目录内文件 mtime/内容不变、无备份文件。
  2. `--apply`：JSON 变换断言（deps 键、bundles 顺序）；YAML 文本断言：含 `- id: dsh-dispatch-hub`、含 `approval:`/`eventPush:` 键与给定值、不再含 `dsh-web-submit`/`dsh-approval-rt`（注释里的迁移说明文本允许，但配置块不得有）；备份文件存在且内容 == 迁移前原文件。
  3. 幂等：对已迁移结果再跑 `--apply` → `changed:[]`、文件字节不变。
  4. token 行为：`--event-token-file` 读取；缺 token 时 `eventPush.enabled:false` + warning；stdout/JSON 里不出现 token 明文。
  5. 非法 profile（无 package.json）→ 退出 1 且不写文件。

### E4 文档
- `packages/dispatch-hub/README.md` 增加「profile 迁移脚本」小节（两种典型用法，先 `--dry-run` 后 `--apply`，以及需自行 `pnpm install` 与重启面板的提示）；
- `packages/dispatch-hub/CHANGELOG.md` 记一条（脚本/迁移工具；如版本未变放 Unreleased，或随下一个 patch 版本，版本号改动只到 1.0.1 由主控裁定——本单若未获明确要求则不 bump 版本）。

## 4. 验收判据

- `node --test packages/dispatch-hub/test/`：全绿（原有 114 + 新增）。
- 新增测试覆盖 §3 E3 五条；断言都针对真实临时目录产物（不 mock fs）。
- 变异 ≥4 真注真跑 red→green、还原 sha 一致。候选：bundles 忘记替 `dsh-web-submit`；`--dry-run` 也写文件；幂等判断写反（第二次仍改）；token 打到 stdout；删 insert 块时连 `- insert:` 顶层一起留坏 YAML。
- 证据块 `evidence/dsh-plugins-dsh-profile-migrate-evidence.json` + done + report；`commands.selftest` 为对象：`cmd: "node --test packages/dispatch-hub/test/"`, `cwd: "."`；`mutations[]`；非空 `self_check`；done `checks[]{id,name,pass:bool}`，false 仅限主控侧 leftovers（如真实 profile 迁移、commit-push-tag）。

mutations_min: 4

## 5. 交付物

- `packages/dispatch-hub/scripts/migrate-profile.mjs`（及必要的轻 helper）
- `packages/dispatch-hub/test/migrate-profile.test.mjs`
- `packages/dispatch-hub/README.md`、`CHANGELOG.md`（迁移工具小节/条目）
- `evidence/dsh-plugins-dsh-profile-migrate-{evidence,done}.json`、`report/dsh-plugins-dsh-profile-migrate-report.md`

## 6. 平台、禁改红线与边界

- 平台：Windows/240（Node ≥22，`node --test` 可直接跑）；脚本用 `path`/`pathToFileURL` 跨平台，不写死 `/` 分隔符与盘符；测试不依赖 shell/PowerShell。
- **不得**对真实 profile 跑 `--apply`（`I:\dsh-data\.dsh\profiles\desktop` 与 `I:\dsh-data\.dsh\profiles\web` 只读不动）；不得 `pnpm install`；不得重启桌面版/桥；不得 `git commit/push/tag`；禁 `git checkout/restore/stash` 未提交改动。
- 不改 `packages/dispatch-hub` 既有 lib/行为与既有测试断言（只增）；不改 `dsh-tools` 仓、不改 `~/.dsh`、不改 240 的桥/profiles。删除/移动仓库文件需在报告说明。
- 若发现某实机 profile 的 cordis.patch.yml 形态与 fixture 差异过大（如 `- insert:` 结构与假设不同）→ 在报告里列出差异样本（脱敏 token），不擅自改需求。

—— 主控 喵 编写；执行方 小鱼2 实现并自测
