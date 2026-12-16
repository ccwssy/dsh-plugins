# dsh-plugins-dsh-dispatch-hub 交付报告

- 任务号：`dispatch-hub`
- 执行方：小鱼
- 仓：`/mnt/data/project/infra-ops/dsh-plugins`
- 需求书：`docs/dsh-plugins-dsh-dispatch-hub-requirement.md`
- 版本：`dsh-web-submit` 0.9.7 + `dsh-approval-rt` 0.3.4 → **`dsh-dispatch-hub` 1.0.0**
- 边界遵守：未 commit / push / tag；未部署；未动 `~/.dsh/profiles`、未改 dsh-tools / 桥、未碰其他 3 个插件包。

---

## 1. 交付概要

| 需求 | 结果 |
|---|---|
| E1 包改名与版本 | `packages/web-submit` → `packages/dispatch-hub`；`name=dsh-dispatch-hub`、`version=1.0.0`、`VERSION=1.0.0`；`exports`（`.` / `./client` / `./a2a-server` / `./approvals` / `./package.json` / `./locale/*.json` / `./icon`）保留；顶层 `engines` 改为 `dsh: ">=0.2.2-rc.5 <0.4.0"` + `node: ">=22.19"`，`peerDependencies` 同步，`dsh.engines` 不再写；`lib/compare.js` 的 `SUPPORTED_DSH_RANGE` 同步为同一串；**`packages/approval-rt/**` 已删除** |
| E2 审批回传并入 | hub 的 `apply()` 经 `mountA2ASurfaces` 注册 `webSubmitApprovals`（可被 `approval.serviceName` 覆盖），新增 `lib/approval/{pending,registry,bridge,config,mount}.js` 挂 `/approvals`；`approval.enabled / serviceName / timeoutMs / retentionMs / notifyUrl / notifyToken / notifyTimeoutMs` 默认值与 0.3.4 一致；行为（pending/decide/retained/409/timeout/notify/不接管）逐条保留 |
| E3 事件外推 | 新增 `lib/event-push.js`；`ctx.on('session/event')` 订阅，覆盖 `turn/end`、`session/end-seed`、`approval/asked`、`approval/decided`、`step/end`；payload `{event,sessionId,contextId,seq,at,data}` + `Authorization: Bearer`；`eventPush.enabled/url/token`，token 可走 `DSH_EVENT_PUSH_TOKEN`；本地 `sessionId:seq:event` 有界去重、有界队列（`MAX_EVENT_QUEUE=128`）、指数退避重试、队列满丢最旧并记摘要日志、断网恢复补发；队列不持久化（写明边界） |
| E4 身份字面量 | `/x/headless/health` 的 `plugin` = `dsh-dispatch-hub`；实例目录 `dispatch-hub-instances`；凭据 cookie `$DSH_HOME/storages/dsh-dispatch-hub/cookie`；`/x/headless/*`、`/a2a`、`/approvals` 路径不变、`a2a_call` 留 hub、cancel 与权限预设校验不变；`/a2a/health`、`/approvals/health` 报新名与 `version=1.0.0` |
| E5 文档与本地化 | `README.md` / `README.en.md` 更新改名、合并说明、1.0.0 breaking、approval/eventPush 配置段、迁移提示（`path:/packages/web-submit` → `path:/packages/dispatch-hub`、移除 `dsh-approval-rt`）；`CHANGELOG.md` / `CHANGELOG.en.md` 顶部 1.0.0；`locale/{zh,en}.json` 改为新显示名「派工枢纽 / Dispatch Hub」与新描述；根 `README.md` 包一览/兼容表/安装命令/测试命令、根 `AGENTS.md` 包表与端口发现提示、`ARCHITECTURE.md` 同步更新；`cordis.patch.yml` 补 approval/eventPush 注释示例 |

新增/改写代码行数（>300 行的正当理由：E3 新功能 + 验收判据 1–3 要求的新增测试）：

```
319 packages/dispatch-hub/lib/event-push.js
140 packages/dispatch-hub/lib/approval/mount.js
188 packages/dispatch-hub/test/identity.test.mjs
267 packages/dispatch-hub/test/event-push.test.js
240 packages/dispatch-hub/test/approval-wiring.test.mjs
1154 total
```

其余改动主要是整包迁移（旧目录删除、新目录落盘）与文档。

## 2. 测试与验收判据（真实输出）

自测命令（仓根可复跑）：

```bash
node --test packages/dispatch-hub/test/
```

实际输出尾部：

```
18 passed, 0 failed
✔ packages/dispatch-hub/test/transport.test.mjs (99.86918ms)
ℹ tests 114
ℹ suites 0
ℹ pass 114
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 10169.071935
exit=0
```

`packages/dispatch-hub && make test` 同样通过（`tests 114, pass 114, fail 0`）。无 skip、未删断言。

新增/迁移测试覆盖：

1. **身份字面量**（`test/identity.test.mjs`）：真起假宿主 HTTP 请求 `/x/headless/health` 断言 `plugin=dsh-dispatch-hub`（并断言 apply 注册了 `session/event` 监听）；临时 `$DSH_HOME` 下真写/真读 `dispatch-hub-instances`（条目内容 `version=1.0.0`）；真走 `/connect` 302 `Set-Cookie` 落盘断言 `storages` 下只有 `dsh-dispatch-hub` 且 cookie 文件内容正确；`VERSION` / `package.json.version` / `pluginVersion()` 三处同值 `1.0.0`。
2. **审批**（迁移 `test/approval-*.test.js` + 新增 `test/approval-wiring.test.mjs`）：pending → decide → retained 全链路（真独立监听 + 真 HTTP），校验 `sessionId/callId/toolName` 归属、`decidedBy=master`、已收尾再回填 `409 approval-settled`；超时判拒与 `decidedBy=timeout`、notify 收到 `Bearer <token>` 且失败不阻塞（并断言日志不含 token）、`enabled=false` / 监听未开时不接管 `approval/request`、`approval.serviceName` 可覆盖、apply 注册 `webSubmitApprovals`。
3. **事件外推**（`test/event-push.test.js`）：假 HTTP server 捕获 payload 字段齐（`event/sessionId/contextId/seq/at/data` + `Authorization: Bearer`）；同键重复不重发；失败进队列并按退避重试恢复补发；队列有界（`maxQueue=2` 时 queued≤2、dropped≥3、日志含 `dropped oldest`）；`enabled=false` / 缺 token 一条不发且只 warn 一次不泄露 token；未知事件不崩；token 取 `DSH_EVENT_PUSH_TOKEN`。
4. **既有 web-submit 回归**：`a2a-listen`、`a2a`、`approvals-host`、`cancel-endpoint`、`platform`、`registry`、`security`、`transport` 全部随包迁到 `test/` 并全绿（`transport` 的版本区间断言同步为合并后的 `>=0.2.2-rc.5 <0.4.0`）。

补充检查（真实输出）：

```
packcheck OK —— 包内 40 个文件，platform/ 4 个：  （npm_config_cache=/tmp/npm-cache node packcheck.mjs）
smoke: PASS 转发导出的符号在本地都有真绑定
```

> 沙箱内 `~/.npm` 只读，直接 `npm pack --dry-run` 会报 `EROFS`（环境限制）；改用可写 `npm_config_cache=/tmp/npm-cache` 后 `packcheck` 通过。

## 3. 变异测试（6 条，逐条真注真跑 red→green、还原 sha256 一致）

每条都注入源码 → 跑完整 `node --test packages/dispatch-hub/test/` → 记录失败用例（red）→ 还原原文件并校验 sha256 → 再跑全量（green）。测试期望未做任何修改。

| id | what | expect | observed（red） | red | green | restored sha256 |
|---|---|---|---|---|---|---|
| m1-notify-bearer-header | 去掉 notify 的 `Authorization: Bearer` 头 | 通知用例失败 | `✖ 带 token：桩收到的 Authorization 恰好是 Bearer <token>`（exit=1） | true | true | `c768d99ca14a...` |
| m2-approval-drop-session-attribution | approvals 忽略 `sessionId` 归属 | 归属断言失败 | `✖ attrib：批准收尾后 sessionId / callId 与 pending 时完全一致` 等 6 条（exit=1） | true | true | `39d817b8cd18...` |
| m3-event-payload-missing-session-id | 事件 payload 缺 `sessionId` | 字段断言失败 | `✖ ①+② payload 字段齐、Bearer 头正确、重复键不重发`（exit=1） | true | true | `eabea1399903...` |
| m4-plugin-name-back-to-dsh-web-submit | plugin 名写回 `dsh-web-submit` | 身份用例失败 | `✖ ① /x/headless/health 的 plugin 是 dsh-dispatch-hub`（exit=1） | true | true | `115209bf0b19...` |
| m5-event-queue-unbounded | 取消队列容量上限 | 队列有界断言失败 | `✖ ③ 队列有界：满了丢最旧并记摘要日志`（exit=1） | true | true | `eabea1399903...` |
| m6-event-failure-no-retry | 失败后不再退避重试 | 重试用例失败 | `✖ ③ 失败进队列并按退避重试，恢复后自动补发`（exit=1） | true | true | `eabea1399903...` |

完整字段（含红/绿退出码与所有失败用例）见 `evidence/dsh-plugins-dsh-dispatch-hub-evidence.json` 的 `mutations[]`。

## 4. 通用化与资源自查（真实输出）

**通用化 grep**（需求书要求）：

```bash
grep -rn 'zgk\|/mnt/data\|/home/\|192\.168\.\|commandcode\|deepseek-v4' \
  --include='*.js' --include='*.mjs' --include='*.yml' --include='*.json' \
  packages/*/lib packages/*/presets packages/*/index.js packages/*/cordis.patch.yml 2>/dev/null
```

结果：**0 命中**（exit=1）。

**旧名字面量 grep**（代码/测试/配置，排除 README/CHANGELOG 迁移说明）：

```bash
grep -rn 'dsh-web-submit\|web-submit' --include='*.js' --include='*.mjs' --include='*.yml' --include='*.json' \
  packages/dispatch-hub | grep -v node_modules | grep -v '/CHANGELOG' | grep -v '/README'
```

结果：**0 命中**（exit=1）。豁免清单：`packages/dispatch-hub/docs/` 内旧历史报告（`packages/*/docs/*` 被根 `.gitignore` 忽略，非代码/测试/配置）保留旧名；README/CHANGELOG 中的旧名只出现在迁移说明段。

**资源自查**：

```bash
grep -rn 'new Map()\|new Set()\|= \[\]' --include='*.js' packages/dispatch-hub/lib
```

命中项说明：`event-push.js:151 const queue = []` 由 `maxQueue`（`MAX_EVENT_QUEUE=128`）封顶、满了丢最旧；`event-push.js:153 const seen = new Map()` 由 `maxDedup`（`MAX_DEDUP_KEYS=1024`）封顶、按插入序淘汰最旧；`approval/pending.js` 的 `records`/`timers` 原有保留期清理 + `close()` 清空（未新增无界结构）；`rpc.js`/`session-ops.js` 的 Map 为既有实现（键域受方法/工作区路径约束，本次未新增增长源）；其余 `= []` 均为短生命周期局部数组。

```bash
grep -rn 'setInterval\|setTimeout\|addListener\|\.on(' --include='*.js' packages/dispatch-hub/lib packages/dispatch-hub/index.js packages/dispatch-hub/approvals-host.js packages/dispatch-hub/a2a-server.js | grep -v node_modules
```

本次新增的定时器/监听：`lib/event-push.js:181` 的退避 `retryTimer` 在 `close()` / `clearRetry()` 中清除，in-flight `AbortController` 在 `close()` 中 abort；`index.js:702` 的 `session/event` 监听与 `eventPush.close()` 在 `ctx.effect` teardown 成对释放；`index.js:751` 心跳 `setInterval` 与 `withdrawInstance` 成对（既有）。既有 `warmCredential` 的 `setTimeout`（1.5s + 重试）沿用 web-submit 既有实现未改。`a2a-server.js:396` 的 `server.on('error')` 随监听句柄 close 释放。

**依赖**：未新增任何依赖；`package.json` 依赖仍只有 `@deepseek-ai/schemastery`（`git diff HEAD~1 --stat -- '*/package.json'` 只显示旧包 manifest 删除，未新增依赖条目）。

## 5. 版本三件套与删除说明

- `packages/dispatch-hub/VERSION` = `1.0.0`，`package.json.version` = `1.0.0`，`CHANGELOG.md` 顶部 `## 1.0.0`（`CHANGELOG.en.md` 顶部 `## 1.0.0`）。
- `engines`：顶层 `{ "node": ">=22.19", "dsh": ">=0.2.2-rc.5 <0.4.0" }`，`peerDependencies.@deepseek-ai/dsh` 同串，`dsh.engines` 已删。
- **删除的包**：`packages/approval-rt/`（原 `dsh-approval-rt` 0.3.4）整包删除；其 README/CHANGELOG 内容与迁移说明已写入 `packages/dispatch-hub/CHANGELOG.md`（及 `.en.md`）1.0.0 节，历史留在 git 历史。
- 本单未打 tag；由主控验收后按 `dsh-dispatch-hub@1.0.0` 打。

## 6. 遗留与边界（主控侧事项）

非阻塞（均为需求书明确划给主控的部署/迁移/提交动作，已写入 `done.json` 的 `checks[].pass=false` 与 `leftovers[]`）：

| id | 未做原因 | 建议动作 |
|---|---|---|
| `profile-migration` | 需求书禁止改 `~/.dsh/profiles`、禁部署 | 主控把 profile 依赖 `path:/packages/web-submit` 改为 `path:/packages/dispatch-hub`，移除 `dsh-approval-rt`，重启 dsh-web |
| `deploy-e2e` | 未部署、未重启宿主、未真打桥/飞书（红线） | 两侧交付后统一窗口部署，验证 `/x/headless/health` `plugin=dsh-dispatch-hub`、`dispatch-hub-instances`、`/internal/event` 外推 |
| `commit-push-tag` | 禁 commit/push/tag | 主控验收后 commit/push 并打 `dsh-dispatch-hub@1.0.0` |

已知边界（需求书写明，不是漏测）：事件外推队列不持久化，进程重启后未送出事件可丢但不会崩；本地去重窗口默认 1024 键，窗口外同键可能重发，桥侧同键去重兜底。

---

— 小鱼
