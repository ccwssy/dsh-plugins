# dsh-plugins-dsh-profile-migrate 交付报告（profile 迁移工具 `migrate-profile.mjs`）

> 执行方：**小鱼2**（240 端 dsh，`--host 240`）
> 仓：`P:\infra-ops\dsh-plugins`（对应主控 `/mnt/data/project/infra-ops/dsh-plugins`）
> 任务号：`profile-migrate`

## 结论

- 交付 `packages/dispatch-hub/scripts/migrate-profile.mjs`：幂等的 dsh profile 迁移脚本，把旧
  `dsh-web-submit` + `dsh-approval-rt` 形态迁到 `dsh-dispatch-hub`，只改 profile 的 `package.json`、`cordis.patch.yml`，
  默认 `--dry-run`，`--apply` 才写盘并备份；不调 pnpm、不重启宿主。
- 新增 `packages/dispatch-hub/test/migrate-profile.test.mjs`：8 个 node:test 用例全部通过（真实临时目录 + 真起 CLI）。
- README 增「profile 迁移脚本」小节；CHANGELOG 增 Unreleased 条目；`package.json` 的 `files` 增列 `scripts`。
- 5 条变异真注真跑 red→green、还原 sha256 一致。

## 交付物（sha256）

| 文件 | sha256 |
|---|---|
| `packages/dispatch-hub/scripts/migrate-profile.mjs` | `bd840aacafafa61a40e8d1e9f959d83bcbce08b1ce6cf1f838fb3aa0805df0ca` |
| `packages/dispatch-hub/test/migrate-profile.test.mjs` | `1b4b0b435b008cf1b6fb25ae517d5caf022036635b0b3473a870a1e071dec6f5` |
| `packages/dispatch-hub/README.md` | `fc29803a47bc53b4d0901afae1fb0cab77b7487f210b0ca2b3dbd6291b36a5d0` |
| `packages/dispatch-hub/CHANGELOG.md` | `058548f7288df3fdba290ceb1d43898a8fc8d655578a65f02f7b2fb880a605c1` |
| `packages/dispatch-hub/package.json` | `e4694aa7b87f058a243b646e6286b5043a9512ddc584967a1d3df9058447b8c0` |

git 状态（未 commit，留工作区；无删除/移动文件）：

```
 M packages/dispatch-hub/CHANGELOG.md
 M packages/dispatch-hub/README.md
 M packages/dispatch-hub/package.json
?? packages/dispatch-hub/scripts/
?? packages/dispatch-hub/test/migrate-profile.test.mjs
```

（evidence/ 与 report/ 是 gitignored 产物，不入 git。）

## 脚本行为（对照施工书 §3）

- 入口：`node packages/dispatch-hub/scripts/migrate-profile.mjs --profile <dir> [--dry-run|--apply] [--hub-ref <ref>] [--hub-version <x.y.z>] [--event-url <url>] [--event-token <tok>|--event-token-file <file>] [--json]`。
- 默认 `--dry-run`（零写盘）；`--apply` 才写；`--dry-run` 与 `--apply` 互斥、`--hub-ref` 与 `--hub-version` 互斥。
- `--hub-ref` 默认 `github:ccwssy/dsh-plugins#dsh-dispatch-hub@1.0.0&path:/packages/dispatch-hub`；`--hub-version` 只换版本段。
- 退出码：成功 0；usage / 文件非法 1；`--json` stdout 单行 `{ok, changed, warnings, backupDir?, error?}`；非 `--json` 打印可读摘要。
- `package.json`：`dependencies` 删旧名、加 `dsh-dispatch-hub = <hub-ref>`；`dsh.profile.bundles` 把 `dsh-web-submit` 就地换成 `dsh-dispatch-hub`、删 `dsh-approval-rt`、缺则补一次（不重复补）；JSON 2 空格缩进、UTF-8、保留其他字段。
- `cordis.patch.yml`（文本级编辑，保留注释与结构）：
  - `- id: dsh-web-submit` 块改 `id`/`name` 为 `dsh-dispatch-hub`（保留原引号风格）；块内 `config:` 合并 `approval:`（旧 approval-rt 块有就取旧 `enabled/serviceName/timeoutMs/retentionMs/notifyUrl/(notifyToken)`，没有走默认 `enabled:true, serviceName:webSubmitApprovals, timeoutMs:120000, retentionMs:600000, notifyUrl:''`）与 `eventPush:`（`enabled`/`url` 默认 `http://127.0.0.1:9902/internal/event`/`token`）。
  - 删 `- insert:` 下 `dsh-approval-rt` 条目（若 insert 列表删空 → 整块删除，连上方提到旧名的注释块一起）；删独立 `- id: dsh-approval-rt` 配置块。
  - 已是 `dsh-dispatch-hub` 且无旧块 → no-op（`changed:[]`，源文本原样返回）。
- token：缺 token（`--event-token`/`--event-token-file` 与既有 `eventPush.token` 都空，含「只给 url 没给 token」）→ `eventPush.enabled: false` + warning；token 明文不出现在 stdout / warnings / changed。
- 备份：`--apply` 写盘前把 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`（存在才备）各备成 `<原文件名>.bak-dispatch-hub-<yyyyMMddTHHmmss>`（同目录）；同名已存在追加 `-1`/`-2`；无改动不备也不写；`--dry-run` 不建任何文件。
- 缺 `cordis.patch.yml`：仍迁移 `package.json` 并在 `warnings` 注记；`cordis.patch.yml` 里找不到 hub 条目：跳过 config 合并并在 `warnings` 注记。

## 测试与验证（真实输出）

### 新增测试 8/8 —— `node --test packages/dispatch-hub/test/migrate-profile.test.mjs` → exit 0

| 用例 | 覆盖 |
|---|---|
| ① `--dry-run` | changed 非空、backupDir 不出现，快照（内容 + mtime）逐字节不变、目录无新文件 |
| ② `--apply` | package.json deps/bundles 断言（顺序、去重）+ YAML 文本断言（`- id: dsh-dispatch-hub`、`approval:`/`eventPush:` 给定值、非注释行无旧名、无 `- insert:`、a2aPeers/a2aListenPort 原样保留）+ 三份 `.bak` 与原文逐字节相等 |
| ③ 幂等 | 同一 args 再 `--apply` → `changed:[]`、字节与文件清单不变（不新增备份） |
| ④ token | `--event-token-file` 读取（trim）；缺 token 与只给 url 都 `eventPush.enabled: false` + warning；stdout 无 token 明文；desktop fixture 的 `a2aListenHost` 保留、不凭空加 `a2aListenPort` |
| ⑤ 非法 profile | 无 package.json → exit 1、`ok:false`、目录仍空 |
| ⑤b usage | 未知参数 → exit 1、`--json` 仍单行、无文件改动 |
| ⑥ 缺 cordis.patch.yml | 仍迁移 package.json + warning，只备 package.json |
| ⑦ hub-ref 覆盖 | `--hub-version 1.0.1` 与 `--hub-ref <自定义>` 都写进 dependencies |

### 全量（原有 + 新增）

```
$ cd P:\infra-ops\dsh-plugins
$ node --test packages/dispatch-hub/test/
✖ packages\dispatch-hub\test\registry.test.mjs (447.6186ms)
ℹ tests 122 / ℹ pass 121 / ℹ fail 1
```

唯一 fail 是既有 `registry.test.mjs`：断言期望 POSIX 分隔符 `/data/.dsh/...`，Windows 上 `path.join` 产出反斜杠。
**改动前基线就是 113 pass / 1 fail**（同一条 fail）；本单按施工书 §6 未改既有断言，记 leftovers。

### packcheck / 包内清单

- `node packcheck.mjs` → `packcheck FAIL: npm pack 执行失败：spawnSync npm ENOENT`（本机 PATH 只有 `npm.ps1`/`npm.cmd`）。
- 改用 `& I:\dsh_ops\node\node\npm.cmd pack --dry-run --json` → `files.path` 含 `scripts/migrate-profile.mjs`（`files` 已增列 `scripts`）。

### 自查 grep

- 通用化 grep（`zgk|/mnt/data|/home/|192\.168\.|commandcode|deepseek-v4`）：`lib` 0 / `presets` 0 / `index.js` 0 / `cordis.patch.yml` 0。
  全仓（含 CHANGELOG/test）剩 4 条既有文字命中（3 条 CHANGELOG 叙述 + `a2a.test.mjs:52` 的 `/mnt/data` 样本 cwd），不是本单引入；本单新文件里的测试 fixture 已改成 `peer-host.example` / `demo-provider` / `demo/model` 中性占位。
- 资源自查（新文件）：`new Map()|new Set()|= []` 命中 11 处**全部是函数内一次性局部数组**（`blocks/entries/body/additions/changed/next/commit/warnings/cordisChanges/out`），一次性 CLI 进程退出即释放，无常驻集合、无缓存；`setInterval|setTimeout|addListener|\.on\(` 0 命中。
- 改动规模：`git diff --stat`（tracked）= 3 files / +39；新增脚本 522 行 + 新测试 290 行。理由：施工书 §3/§5 明确要求新增迁移脚本与 fixture 测试，且零第三方依赖、无新抽象层（单文件 CLI）。

## 变异（5 条，≥4）逐条真注真跑

注入点都在 `migrate-profile.mjs`；每轮：注入 → 跑 `node --test packages/dispatch-hub/test/` 看红 → 还原原文件 → sha256 与注入前一致 → 复跑。

| id | 注入 | 红的用例 | 还原 |
|---|---|---|---|
| `m1-bundles-forget-replace` | bundles 分支忘把 `dsh-web-submit` 换成 `dsh-dispatch-hub` | ✖ ②、✖ ⑥（全量 fail 3，含既有 registry） | sha 一致，全量回 121 pass/1 fail，新测试 exit 0 |
| `m2-dry-run-also-writes` | `run()` 去掉 `opts.mode === "apply"` 条件 → dry-run 也写 | ✖ ①（全量 fail 2） | 同上 |
| `m3-idempotent-check-inverted` | `upsertSubBlock` 等值判断恒真 → 第二次仍报 changed | ✖ ③（全量 fail 2） | 同上 |
| `m4-token-leaks-to-stdout` | `commit.push("…eventPush" + token)` 把 token 拼进 changed → 漏到 stdout | ✖ ②、✖ ④（全量 fail 3） | 同上 |
| `m5-empty-insert-block-kept` | 提前 return 跳过删空 insert 清理 → 留光秃 `- insert:` 顶层行（坏 YAML） | ✖ ②、✖ ④（全量 fail 3） | 同上 |

每一条：新测试文件单跑 red exit=1 → 还原 → green exit=0；`restored_sha256` = `bd840aacafafa61a40e8d1e9f959d83bcbce08b1ce6cf1f838fb3aa0805df0ca`（与提交态一致）。

## 实机 profile 只读核对（未 `--apply`，只读 `--dry-run`）

```
$ node packages/dispatch-hub/scripts/migrate-profile.mjs --profile 'I:\dsh-data\.dsh\profiles\desktop' --dry-run --json
{"ok":true,"changed":[],"warnings":[]}
$ node packages/dispatch-hub/scripts/migrate-profile.mjs --profile 'I:\dsh-data\.dsh\profiles\web' --dry-run --json
{"ok":true,"changed":["package.json:dependencies.dsh-dispatch-hub","package.json:dsh.profile.bundles","cordis.patch.yml:id","cordis.patch.yml:config.approval","cordis.patch.yml:config.eventPush"],"warnings":["eventPush: 未提供 token（--event-token/--event-token-file 与既有 eventPush.token 都为空）→ enabled:false"]}
```

- desktop：主控已手工迁完（`- id: dsh-dispatch-hub`，config 含 approval / eventPush / a2aPeers；有 `.bak-dispatch-hub-20261216T194800`）→ 脚本判为已迁移，`changed:[]`（no-op）。
- **形态差异（按 §6 上报，未擅改需求）**：240 侧 `profiles/web/cordis.patch.yml` 是「只有 `- id: dsh-web-submit` 块」的旧态——**没有**施工书 §2 说的 `- insert:` 的 `dsh-approval-rt` 块，也**没有**独立 `- id: dsh-approval-rt` 块；其 `package.json` 的 `dependencies` 里也没有 `dsh-web-submit`/`dsh-approval-rt`（只有 `bundles` 列了 `dsh-web-submit`）。web 的 `--dry-run` 计划 = dependencies 加 `dsh-dispatch-hub` + bundles 替换 + YAML 改名/合并（approval 走默认值；eventPush 因无 token 走 `enabled:false` + warning）。
- 脱敏：上述输出无 token 值；未打印实机 token。

## 遗留 / 待主控

1. **`registry.test.mjs` 在 Windows 上既有的 1 条 fail**（blocking=true）：断言写死 POSIX 路径分隔符；施工书 §6 不许改既有断言。请主控裁定是否把该测试期望改为平台无关，好让 Windows 端全量 `node --test` 也能绿。
2. 真实 profile 的 `--apply` + `pnpm install` + 重启面板：未做（红线，主控部署窗口做）。
3. 240 `web` 的旧态形态与需求描述（有 insert + 独立 approval-rt 块）不一致：已上报，脚本对两类形态都能幂等处理（fixture a/b 覆盖）。
4. `node packcheck.mjs` 因本机 PATH 无 `npm.exe` 得 ENOENT；已用 `npm.cmd pack --dry-run --json` 验证 `scripts/migrate-profile.mjs` 在打包清单里。
5. commit / push / tag 由主控做；本单未 bump 版本号，CHANGELOG 记在 `## Unreleased`。

—— 小鱼2
