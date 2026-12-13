# CHANGELOG — dsh-approval-rt

## 0.3.4 (2026-12-13)

**notify 失败日志里的 URL 脱敏**：按 `docs/dsh-plugins-dsh-notify-url-redact-requirement.md`
修正 0.3.3 自陈的漏洞。

0.3.3 的失败分支把 `fetch` 的错误消息原样写进 `warn`，而那条消息会把 URL **整条**
拼进去 —— `notifyUrl` 配成 `http://user:pass@host/path` 时密码明文进日志；
URL 填错时非法原串也照样进日志。0.3.3 的 token 脱敏断言对此**无感**：URL 里的
密码与 `notifyToken` 是两个不同字符串。

### 修正

- 新增 `redactUrl()`（`lib/bridge.js` 导出）：把 URL 降级成
  `http://***@host:port/path` —— userinfo 整段换成 `***`，其余照留；
  解析不了时只给 `<无法解析>`，绝不回显原串。
- `notify` 失败分支的 `warn` 改为 `notify failed: <脱敏地址> — <脱敏后的错误消息>`：
  目标地址一律以脱敏形态出现，错误消息先按原串替换、再用 `scheme://…@` 宽匹配兜底。
- 挂载日志（`mounted: … notify=<url>`）沿用同一函数 —— 那一行会进 profile
  加载日志，`notifyUrl` 带凭据时同样是泄露面。

发送行为、超时语义、`notifyUrl` 的校验（仍只收 http/https）**零变化**。

### 测试

`test/bridge.test.js` 新增两条（先在 0.3.3 上跑红再修）：带凭据 URL 失败后
`warn` 不含密码与用户名、含 `***@`；非法 URL 失败后 `warn` 不含原串、含
`<无法解析>`。`test/mount.test.js` 新增一条锁挂载日志。0.3.3 的 token
脱敏断言逐字保留，未替换。

## 0.3.3 (2026-12-13)

**主动通知可带凭据**：按 `docs/dsh-plugins-dsh-notify-token-requirement.md` 实现。
接收端（`a2a.py notify-sink`，Bearer 鉴权）已就绪，而 `createNotifier()` 此前
只发 `content-type`，于是「插件 → 接收端」这一跳必然 401 —— 通知一直送不到。

### 新增

- 配置项 `notifyToken`（默认 `''`）。非空时 `notify` 请求带
  `Authorization: Bearer <token>`；**空或未配时不加这个头**，请求与 0.3.2
  逐字一致，未配接收端凭据的部署零影响。
- 接线上由 `lib/index.js` 把 `options.notifyToken` 传给 `createNotifier()`。

### 校验（B4：选「抛清晰错误」，不静默回落）

| 输入 | 结果 |
|---|---|
| 未配 / `null` / 空白串 | `''`（不带头） |
| 非字符串 | 抛 `notifyToken 必须是字符串` |
| 含空白或换行（如整行 `Bearer xxx` 粘进来、header 注入形状） | 抛 `notifyToken 不能包含空白字符或换行` |
| 超 `MAX_NOTIFY_TOKEN_LENGTH`（**512** 字符） | 抛 `notifyToken 长度不能超过 512 个字符` |

选抛错而非回落默认，与 `notifyUrl` 同一口径：静默回落等于「配了但没生效」。
**错误消息只描述问题、不回显 token 值** —— 这些 issue 会进 profile 加载日志。

### 脱敏

`notifyToken` 只进请求头，不进日志：非 2xx 与超时两条失败分支的 `warn`
文本经断言核对不含 token 明文（`test/bridge.test.js`）。

## 0.3.2 (2026-12-13)

**兼容声明对齐 0.3.x：`engines.dsh` / peer 上界由 `<0.3.0` 放宽到 `<0.4.0`。**

0.3.1 的声明上界写死 `<0.3.0`，而本机与 240 已同时运行 dsh 0.3.0-rc.1，
插件实际挂载正常（`/approvals` 前缀就绪、timeout/retention 按 profile 覆盖生效）。
声明与实际运行脱节会让安装/升级门禁给出假信号。

- `engines.dsh`: `>=0.2.2-rc.5 <0.3.0` → `>=0.2.2-rc.5 <0.4.0`
- `peerDependencies['@deepseek-ai/dsh']` 同步放宽
- 下界不动：240 若回滚 0.2.2-rc.5 仍可装

## 0.3.1 (2026-12-09)

**已收尾的审批可查归属**：按 `docs/dsh-plugins-dsh-approval-attrib-requirement.md`
实现。0.3.0 的 `retained[i]` 只有结局五字段，审批一收尾就回答不了「这条审批
属于哪个会话、哪次工具调用」——`sessionId` 与 `callId` 在 `listSettled()`
里被丢掉，而下一单「审批按派工分流回发起方」的唯一关联键正是 `sessionId`。

### 新增

- `PendingApprovals.listSettled()` 的每条记录补出 `sessionId` 与 `callId`，
  值直接取自**同一个记录对象**（`open()` 时已归一，收尾不重新推导），因此与
  它在 `pending` 阶段给出的完全一致。
- `GET /approvals` 的 `retained[i]` 随之带出这两个键（明细走 `stats()` 展开，
  宿主不需要改）。

### 取值约定（刻意的不对称，不是笔误）

| 字段 | 缺值 | 理由 |
|---|---|---|
| `callId` | `null`，字段保留 | `pending` 侧本来就是 `null`（`record.callId ?? null`） |
| `sessionId` | `""`，字段保留 | `pending` 侧本来就是空串（`typeof session?.id === 'string' ? session.id : ''`） |

两者都**不省略字段、不编造占位值**：消费方要能区分「没有这个值」与
「字段不存在」。`record.callId || ''` / `record.sessionId || 'unknown'`
这类写法都是缺陷。

### 不变（逐字核对过）

- `retained[i]` 既有五字段（`id` / `toolName` / `outcome` / `decidedBy` /
  `settledAt`）一个都不改名、不删除、不改类型。
- `pending[i]` 字段集合一位不变（`describeRequest` 未动）。
- `outcome` 取值集合（`allowed-once` / `rejected`）与 `decidedBy` 取值集合
  （`master` / `timeout` / `downstream` / `abort` / `shutdown`）不变；
  超时仍以 `outcome=rejected` + `decidedBy=timeout` 收尾，只是现在**带归属**。
- `#prune()` 保留期与 `retainedCount` 口径不变，排序仍是 `settledAt` 倒序。
- `/approvals/health`、`/approvals/decide` 应答体不变；`/approvals` 的路由、
  鉴权、伪造闸归宿主，本包不动。
- 事件流（`approval/asked` / `approval/decided`）的出现时机与内容不变。

@author 小鱼

## 0.3.0 (2026-12-09)

**已收尾的结局可读**：按 `docs/dsh-plugins-dsh-approval-settled-requirement.md`
实现。`authority=timeout` 一直存在（`settle(id, 'rejected', 'timeout')`），但
`registry` 只暴露 `list` / `stats` / `decide`，消费方只能看到
`pendingCount 1→0`、`retainedCount +1` —— 拿不到 `outcome`，也拿不到
`decidedBy`，`scripts/gates/a2a.py` 的 `authority_of()` 因此永远没有素材。

### 新增

- `PendingApprovals.listSettled()`：已收尾明细，按 `settledAt` **倒序**
  （最新在前，消费方取第一条即最近一次结局）。每条只含五个字段：
  `id` / `toolName` / `outcome` / `decidedBy` / `settledAt` —— 请求快照
  （`reason` / `sessionId` / `callId`）刻意不出这个门，消费方要的是归因，
  不是审批正文。
- `createApprovalRegistry` 的 `settled()`：上述明细的对外出口。
- `GET /approvals` 应答体新增 `retained`（数组）。**明细必须走
  `stats()` 展开**：宿主（`web-submit` 的 `approvals-host.js`）只把
  `list()` 与 `stats()` 展开进应答体，新开的方法带不出去。

### 不变（刻意）

- `DECISION_OUTCOMES` 仍是 `allowed-once` / `rejected`。超时**不**改成
  `timeout`：内核只认这两个值，改了会让审批无法结算、turn 挂死 —— 那正是
  本插件要修的病。来源信息本来就该走 `decidedBy`。
- `timeoutMs` / `retentionMs` 默认值与超时行为（`settle(id, 'rejected',
  'timeout')`）完全不变。
- 状态码口径（200 / 400 / 404 / 409）不变；不新增端口。
- `stats()` 仍**不含** `pending` 键（同名键会静默把列表覆盖成数字）。
- 老消费方只读 `ok` / `pending` / `pendingCount` / `retainedCount` 时行为
  逐字不变，把 `retained` 当不存在即可。
- 明细与 `retainedCount` 同源同一个 `#prune()`：过 `retentionMs` 一起消失，
  不额外延长保留。

@author 小鱼

## 0.2.0 (2026-12-05)

**零新增端口**：审批面从「自开一个监听」改为挂在 `dsh-web-submit` 的独立
监听（默认 19912）上，作为它的第二个路由前缀 `/approvals`。按
`docs/dsh-plugins-approval-rt2-requirement.md` 实现（R1–R5）。

### 破坏性变更

| 动作 | 内容 |
|---|---|
| 删除配置 | `listenHost` / `listenPort` / `token` / `tokenEnv`。端口与 token 现在归 web-submit 所有，本插件不再持有 |
| 删除实现 | `lib/server.js` 里的 `createServer` / `startApprovalServer` / `authorizeRequest` / `rejectForgedRequest` / `constantTimeEqual` / `readBody` / `sendJson` / `bearerToken` / `normalizePrefix` / `snapshotPending`。该文件退化为只再导出 `statusForError` 的退役 shim |
| 新增依赖 | 运行期需要 web-submit 暴露的 cordis 服务 `webSubmitApprovals`（`inject`）。服务不在 → 本插件整个不激活 |
| 端点基址 | 从 `http://<host>:19913/approvals` 改为 `http://<host>:19912/approvals`（端口 = web-submit 的 `a2aListenPort`） |
| token | 用 web-submit 的 `a2aToken` / `DSH_A2A_TOKEN`，不再有独立的 `DSH_APPROVAL_RT_TOKEN` |

### 新增

- `lib/registry.js`：把登记表包装成宿主可挂载的 `{ list, stats, decide }`，
  并把回填结果翻译成 `{status, body}`。404/409/400 口径与 0.1.0 逐条一致。
- `test/mount.test.js`：锁死「没有回填通道就不接管」（R4）与卸载顺序。

### 保留（0.1.0 已验收的行为，未改动）

- `approval/request` 最外层接管（`prepend`），一边放链下去一边推快照。
- `unavailable` 不算决定。
- `id` 优先取官方 `approval/asked` 的 id，取不到才自造 `local-…`。
- 超时兜底判 `rejected`；`retentionMs` 内过期回填回 409，与未知 id 的 404 可区分。
- 请求方 signal 中止时同步收尾为 `cancelled`。

### 为什么不做独立端口

桥（`dsh-a2a`）是独立 Go 进程，与宿主无共享内存，接不了宿主内的
`approval/request` waterfall；宿主的 `ctx.webServer` 只绑回环、端口每次启动
都变，跨机主控打不进来。唯一「已绑 0.0.0.0 且跨机可达」的落点就是
web-submit 的 19912，所以审批回传挂它。

@author 小鱼2
