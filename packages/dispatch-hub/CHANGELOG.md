## 1.1.4

**Host 闸：接受 dsh 部署已接纳的可信 authority（回环 / 监听绑定地址 / `--trusted-host` 的 trustedHosts）；非可信 Host 仍 403。修 dsh 0.4 远程连接（nginx 保留原始 Host）下 `/x` 面全 403、Web UI 误报「dsh 离线」。**

- `security-gates.js`：新增 `createHostGate()` / `hostGateFromContext()` —— Host 围栏与 dsh 0.4 `dsh-client-connection` 的 `isTrustedApiRequest` 同口径（loopback hostname、`trustedHosts` 条目按 host / 精确 host:port 匹配、`webServer.host` 绑定地址）；`guardStateChangingRequest(headers, method, isTrustedHost)` 的 `Origin` 判定改用同一围栏（跨站 `Origin` / `Sec-Fetch-Site` 仍 403、POST/PUT/PATCH 非 JSON 仍 415）。
- `index.js`：`/x` 前缀 handler 的 Host 闸从只认 `isLoopbackHost` 改为 `hostGateFromContext(ctx)`（读 `ctx.get("connection").trustedHosts` 与 `webServer.host/protocol`；无 `connection` 服务时回落只认回环）；`rejectForeignRequest(req, isTrustedHost)` 透传同一判据。
- `lib/a2a-mount.js` / `a2a.js`：`/a2a` host 面的 Host 闸改为 `deps.isTrustedHost`（同一份 `hostGateFromContext`）；独立 19912 监听仍传 `() => true`（行为不变）。
- 测试：新增 `test/xhost.test.mjs`（X1–X6：可信 Host 200、非可信 403、loopback 回归、跨站仍拒、非 JSON 415、`/x` 与 `/a2a` host 面同判、独立监听不变）；`helpers.mjs` 抽出 `mountPlugin()` 假宿主供 `cancel-endpoint` 与本套复用；`test/identity.test.mjs` 版本断言同步 1.1.4。
- 文档：`README.md` / `README.en.md` Host 闸说明改为可信 authority 口径；`package.json` / `VERSION` 1.1.3 → 1.1.4。

## 1.1.3

**文档同步：概述页与 README 的兼容范围从 `>=0.2.2-rc.5 <0.4.0` 改为 `>=0.4.0-rc.1 <0.5.0`。**

- `docs/overview.md` / `overview.en.md`、`README.md` / `README.en.md`：兼容范围改 `>=0.4.0-rc.1 <0.5.0`；版本表补 `0.4.0-rc.1` 行（历史读取走 `session/events`）。
- `package.json` / `VERSION` 1.1.2 → 1.1.3；`test/identity.test.mjs` 版本断言同步；无代码/配置改动。

## 1.1.2

**补 npm 仓库元数据：`repository.directory` 指向本 monorepo 子目录，支持按包名 tag 查更新；无代码变动。**

- `package.json`：新增 `repository`（`https://github.com/ccwssy/dsh-plugins.git`，`directory: packages/dispatch-hub`）；版本号 1.1.1 → 1.1.2。
- `VERSION` → 1.1.2；`test/identity.test.mjs` 版本断言同步 1.1.2；`engines.dsh` / peer 范围与 `lib/` 不动。

## 1.1.1

**适配 dsh 0.4.0-rc.1：历史分页改走 0.4.0 仍提供的 `session/events`，并更新兼容范围。**

### 改动

- `lib/session-ops.js`：`readHistory()` 的 RPC 从已移除的 `session.page` / `session.history`
  切换到 `session.events`（`session/events`）。请求体不变：`address` + `throughSeq: MAX_SEQ`
  + `maxMessages`；0.4.0 的 `session/events` 在超游标时仍返回 `session history cut N exceeds M`，
  原有「按回报游标重试一次」和 `{ records, hasMore }` 读取路径保持不变。
  0.3.0-rc.5 同时提供 `session/events`，所以回退旧版也能读。
- `lib/compare.js` 与 `package.json` / `VERSION`：支持范围统一为 `>=0.4.0-rc.1 <0.5.0`，
  包版本 1.1.1。0.4.0-rc.1 仍有的 `session/create|list|prompt|cancel|selectModel` 与
  `workspace/create`、`workspace/insertSessionBefore` 均经源码核对未变，`/x` 与 A2A 路由不变。
- 回归：`test/session-history.test.mjs` 锁定 `session.events` 调用与超游标重试；
  `test/transport.test.mjs` / `test/identity.test.mjs` 同步新范围与新版本号。

### 验证

- `node --test test/`（结果见交付回执）。
- 在 0.4.0-rc.1 desktop profile 实测加载、历史读取与投递（结果见交付回执）。

## Unreleased

### Added · `turn/end` 事件附带本轮结果正文（1.1.0，evtext）

- `lib/event-push.js`：内部记录每个会话最近一条 `assistant/message` 的纯 text 块（**排除 reasoning**），按 `(turn, step)` 取最大（同 turn 取 step 最大、跨 turn 取 turn 最大）；`assistant/message` 本身不外推
- `turn/end` 的 payload `data` 保留原字段（`turn`/`reason`）并新增 `resultText`（字符串）与 `resultTurn`（整数）；没有可用正文时不加这两个字段（旧桥忽略新字段，新桥缺 `resultText` 回退 pollOnce）；其余事件 payload 形状不变
- 截断：`eventPush.maxResultChars`（默认 32768）超限按字符截断（不切碎 UTF-16 代理对），末尾标注「（已截断，原 N 字符）」
- 有界：`eventPush.maxResultSessions`（默认 256）限制会话正文缓冲，超限淘汰最旧；`turn/end` 发完 / 淘汰 / `close()` 释放；`stats()` 增 `buffered` 读数
- 配置：`index.js` schema 与 `resolveEventPushConfig` 读 `maxResultChars` / `maxResultSessions`（含默认值；旧配置默认开启，url/token 缺失仍 disable 的语义不变）
- 测试：`test/event-push.test.js` 新增 E1–E5（混合块排除 reasoning、多 step / 多 turn 取最大、无文本不带 key、截断+标记+代理对边界+config 覆盖、会话缓冲有界与 close 释放）；`test/identity.test.mjs` 版本期望随 1.1.0 同步

### Fixed · cookie 凭据换取失败后永不重试（Windows 桌面版桥恒 headless）

- `lib/rpc.js`：`exchangeCredential()` 失败（无 launch token 返回 false / 抛错）后不再缓存该 promise（重置 `credentialExchange`，后续调用会重试）
- `index.js`：`warmCredential()` 对 false 结果也重试（退避，总窗口 ≥60s）；`apply()` 不再无条件 `clearCredentialFile()`（避免删掉上一进程刚写的有效 cookie）
- 失败留一行诊断日志（no connection / no launch token / HTTP status）
- 测试：`test/credential-retry.test.mjs`（首轮 false 不缓存、token 就绪后成功并写 cookie、authenticatedUrl 旧路径不变）

### 文档 · 1.0.0 改名后的旧名引用收口（无实现/行为变化）

- 现役描述改新名：`packages/agent-preset/presets/qingyu/pc240/AGENTS.md` 的「宿主插件
  `dsh-web-submit` 自带的 `a2a_call`」与 `dsh-web-submit.a2aPeers` → `dsh-dispatch-hub`；
  根 `AGENTS.md` / `ARCHITECTURE.md` 的 `dsh-web-submit` 安装态漂移旧段标注「已随 1.0.0
  合并改名退役」（`report/dsh-plugins-web-submit-deploy-drift-report.md` 引用路径保留）。
- 保留不动：`README.md` / 本包 `README.md` / `README.en.md` 的旧名引用（全部在迁移提示或
  历史说明语境）、`scripts/migrate-profile.mjs` 与 `test/migrate-profile.test.mjs` 对旧名/旧路径的
  识别、CHANGELOG 与 evidence/report/docs 历史条目。

### 测试 · registry 断言平台无关（Windows 端 `node --test` 全绿，无实现/行为变化）

- `test/registry.test.mjs`：`registryDir` 期望值改由 `join(...)` 构造；假 fs 的文件键、目录前缀改用
  `join(...)` / `sep` 拼接（原写死 POSIX `/`，Windows 上 `path.join` 产出反斜杠 → 15 条断言红、
  `node --test packages/dispatch-hub/test/` 报 fail 1）。240（Windows）与 linux 两端同命令均为 122 pass / 0 fail。

### 新增 · profile 迁移脚本（`dsh-web-submit` + `dsh-approval-rt` → `dsh-dispatch-hub`）

- `scripts/migrate-profile.mjs`：幂等的 profile 迁移工具。文本级改 `cordis.patch.yml`（保留注释与结构）并改 `package.json`：
  `- id: dsh-web-submit` 改名 `dsh-dispatch-hub` 并合并 `approval:` / `eventPush:` 配置；删 `- insert:` 下的 `dsh-approval-rt` 条目
  （删空则整块删）；删独立的 `- id: dsh-approval-rt` 配置块；`dependencies` 换 `dsh-dispatch-hub` ref；`dsh.profile.bundles` 换新名且不重复。
- 默认 `--dry-run`（不写任何文件）；`--apply` 写前在同目录备 `.bak-dispatch-hub-<yyyyMMddTHHmmss>`（`package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`，存在才备，同名追加序号）。
- 幂等：已迁移的 profile 再跑一次 → `changed:[]`、文件字节不变。缺 token（`--event-token` / `--event-token-file` 与既有配置都没有）→ `eventPush.enabled:false` + warning；
  输出与 warnings 不打印 token 明文。退出码 0/1；`--json` 时 stdout 单行 `{ok, changed, warnings, backupDir, error}`。
- 新增 `test/migrate-profile.test.mjs`（web 形态 / desktop 形态两类 fixture）；README 新增「profile 迁移脚本」小节；`files` 增列 `scripts`。

## 1.0.0

**合并改名（breaking）：原 `dsh-web-submit` 0.9.7 + `dsh-approval-rt` 0.3.4 合并为 `dsh-dispatch-hub` 1.0.0。**
包目录 `packages/web-submit` → `packages/dispatch-hub`，包名 `dsh-web-submit` → `dsh-dispatch-hub`；
独立包 `packages/approval-rt` 删除（其 README/CHANGELOG 内容留存在本仓 git 历史与本节迁移说明）。
合并后本包是 dsh 宿主侧派工链的唯一服务插件：入站派工面、实例登记、A2A/审批面、出站 `a2a_call`、
会话事件外推、cancel+凭据。

### 迁移（从 0.9.7 + approval-rt 0.3.4 升级）

- profile 依赖从 `path:/packages/web-submit` 改为 `path:/packages/dispatch-hub`；
  移除 `dsh-approval-rt` 依赖。旧包名 `dsh-web-submit` 不再发布（桥 2.30.0 的兼容窗口只承担过渡）。
- 三个身份字面量同时变化：实例登记目录 `$DSH_HOME/web-submit-instances/` →
  `$DSH_HOME/dispatch-hub-instances/`；凭据 cookie `$DSH_HOME/storages/dsh-web-submit/cookie` →
  `$DSH_HOME/storages/dsh-dispatch-hub/cookie`；`/x/headless/health` 的 `plugin` 特征变为
  `dsh-dispatch-hub`，`/a2a/health` 与 `/approvals/health` 的 `plugin`/`version` 同样报新名与 `1.0.0`。
- 对外路径不变：`/x/headless/*`、`/a2a`、`/approvals` 全部保留；`a2a_call` 留在 hub。
- `engines` 取交集：`dsh: ">=0.2.2-rc.5 <0.4.0"`、`node: ">=22.19"`（写在顶层 `engines`；
  `dsh.engines` 不再维护，dsh 不读取该处）。

### 审批回传并入 hub

- hub 自身注册 cordis 服务 `webSubmitApprovals`（配置 `approval.serviceName` 可覆盖）并把待决登记表
  挂到独立监听的 `/approvals` 前缀；对外行为与 `dsh-approval-rt` 0.3.4 逐条一致：
  `GET /approvals`（`pending[]` / `retained[]` 带 `sessionId/callId/decidedBy` / `stats`）、
  `POST /approvals/decide`（只准 `allowed-once|rejected`；超时 `decidedBy=timeout`；已收尾再回填 409）、
  超时判拒、`retentionMs` 清理、notify（Bearer 来自 `notifyToken`，只推不批，失败不阻塞，日志不打印 token）。
- 配置段：`approval.enabled / serviceName / timeoutMs / retentionMs / notifyUrl / notifyToken / notifyTimeoutMs`，
  默认值与原 approval-rt 一致。独立监听没起来（`a2aListenPort=0` 或 token 为空）时不接管 `approval/request`。

### 事件外推（新增）

- hub 订阅宿主 `session/event` 总线，覆盖 `turn/end`、`session/end-seed`、`approval/asked`、
  `approval/decided`、`step/end`，每条向 `eventPush.url`（默认
  `http://127.0.0.1:9902/internal/event`）POST JSON：
  `{event, sessionId, contextId, seq, at, data}`，带 `Authorization: Bearer <token>`。
- token 来自 `eventPush.token` 或约定环境变量 `DSH_EVENT_PUSH_TOKEN`（代码里不写死）。
- 幂等：本地按 `sessionId:seq:event` 有界去重（默认 1024 键）；重复键只发一次。
- 可靠性：异步非阻塞；失败进有界队列（默认 128，上限可配/集中常量）指数退避重试，队列满丢最旧并记
  摘要日志；断网恢复后自动补发；队列不持久化（进程重启后未送出事件可丢，不崩）。
- 开关 `eventPush.enabled`：默认在配置了 url+token 时开；缺 url/token 时静默关闭并 warn 一次（不报错）；
  关闭后行为与未加该功能前一致。不解析会话正文、不做业务判定、不改宿主事件流、不写桥任务账。

---
## 0.9.7

**启动即预热凭据：桌面版没有哪天被手动投递过，桥就永远等不到 cookie。**

0.9.5/0.9.6 之后凭据只在「第一次有人投递」时才换、才落盘。Windows 桌面版上
这是个死循环：桥要先读到 cookie 才认 web 可用，而 cookie 要等桥投递才会生成。

- `apply()` 起来 1.5s 后主动 `credentialReady()`，失败按 2s 间隔重试 4 次
  （web 服务就绪晚于插件 apply 时仍能成功）。
- 预热只补「没人投递」这个空档；正常投递路径不变。

验证：本机删掉 cookie 文件后重启 dsh-web、不做任何投递，8 秒内文件重新出现
（284B / `-rw-------`），桥探活随即恢复 `uiMode=bridge`。

## 0.9.6

**凭据文件的生命周期修两处：启动即清、桥侧先验后信。**

0.9.5 把换到的 cookie 落盘给同机桥，但两个边界没堵：
1. dsh-web 重启后，旧文件里的 cookie 已随上一进程失效，插件却只在「首次需要
   `/api`」时才换新的 —— 桥在中间窗口读到旧 cookie，吃 401 就回落 SDK；
2. 桥侧把文件 cookie 直接写进 10 分钟缓存，不验证。

- `apply()` 启动即 `clearCredentialFile()`：新进程的凭据与旧文件无关，先抹掉。
- 桥侧（a2a-bridge 2.25.4）读文件 cookie 后先拿它打一次 health，验过才缓存；
  验不过就落到 journalctl 现换。

验证（本机 0.3.0-rc.1）：重启 dsh-web 后文件确实不存在，桥读到新文件后
`uiMode=bridge`，派工 `engine=bridge`、`visibleInUi=true`。

## 0.9.5

**适配 dsh 0.3.x：`/api` 凭据改从启动令牌现换。**

dsh 0.3.0 把登录令牌从 connection 服务挪进了 `dsh-host-authentication-token` 的
BrowserAuth 实例，插件拿不到 `connection.authenticatedUrl`，于是 0.9.4 直接判定
「不需要凭据」返回 false —— 之后每次 `/api` 调用都 401，`health.credential`
永远停在 `pending`，投递接口 `POST /x/headless` 回 500
`/api/session.create returned HTTP 401`。

- 取令牌改走 harness 自己那条路：`webserver/entry-url` 事件里认证插件会 push
  带 `?token=` 的根 URL，本插件复用同一事件取出令牌（不落盘、不加配置项）。
- 换凭据仍用同一个 `/connect?interactions=answer`：0.3.x 回 302 + version-2
  cookie，0.2.x 由 `connection.authenticatedUrl` 拼 URL，两条路并存。
- `peerDependencies.@deepseek-ai/dsh` 上限放到 `<0.4.0`：已在 0.3.0-rc.1 实测
  派工链路（投递→会话→turn/end）通过。
- 换到的 cookie 落盘到 `$DSH_HOME/storages/dsh-web-submit/cookie`（0600）：同机桥
  `a2a-bridge` 是独立进程、拿不到进程内令牌，0.3.0 起 `/x/headless` 全组端点又都要
  凭据；桥按同一 `DSH_HOME` 读这个文件即可探活与投递。桌面版没有 journalctl，
  这是 Windows 上唯一成立的凭据来源。落盘失败不影响本进程投递。

验证（本机 0.3.0-rc.1）：`POST /x/headless` 200 且返回 sessionId；桥派工
`engine=bridge`、`visibleInUi=true`。

# Changelog

本仓库是 `deepseek-ai/dsh-web-submit` 的 fork（维护者维护）。版本号跟随插件自身 `package.json`。
用法与安装见 [README.md](README.md)。

## v0.9.4

**纯内部复杂度治理：五个超阈值函数圈复杂度降到 ≤15，行为零变化、不拆文件。**

### 为什么

审计判据从「文件行数」改成函数级三档（`func_hot` / `func_size` / `complexity`）之后，本包还剩 5 条
`complexity`：`pruneDeadInstances` 20、`SidebarRestartButton` 17、`readInstances` 17、
`mountA2A` 16、`resolvePeer` 16。它们都不长（25–85 行），问题是分支挤在一处 —— 走一条正常路径
要同时在脑子里挂着三四个 `??`、三元和 `try`，改错一行看不出来。

### 改法

只用手法：提前返回、抽纯判据函数、查表。**没有删任何错误处理分支**，抛错类型与文案逐字不变。

- `mountA2A` 16 → **9**（85 → 84 行）：九个必需能力的校验改成 `find` 取第一个缺失项（报的仍是
  第一个缺失的名字，检查顺序不变）；三个数值配置（轮询间隔 / 请求体上限 / 最长等待）落到同一个
  `positiveNumber(value, fallback)`，`??` + `||` 的语义只定义一处。
- `SidebarRestartButton` 17 → **7**（48 → 32 行）：相位文案、探活文案、状态点修饰类改成
  `PHASE_LABEL` / `HEALTH_TEXT` / `HEALTH_DOT` 查表；两处三元链提成 `phaseLabel` / `phaseTitle`；
  「武装态」判据改 `ARMED_PHASES.has(phase)`。渲染分支、`wide === true` 的严格比较一个没动。
- `pruneDeadInstances` 20 → **8**（37 → 10 行）：目录扫描与读盘抽成 `scanEntries`（与
  `readInstances` 共用同一份，之前是两份），「pid 正向消失才删」「自己的条目永不删」两条安全判据
  收进 `removeDead`。
- `readInstances` 17 → **7**（35 → 10 行）：同上共用 `scanEntries`，逐条标注落 `annotateEntry`。
- `resolvePeer` 16 → **6**（25 → 9 行）：`a2aPeers` 兜底、未知对端错误、字段取值、token 取值
  各提一个纯函数。

### 结果

- 新增 10 个辅助函数，最大的 `scanEntries` 20 行 / CCN 8，全部远在阈值内；
- 未拆文件、未新增模块、未改 `exports` / `files`、未升依赖、未碰 `security-gates.js` 与测试；
- `node --test`：Linux 侧 8 套件全绿 0 fail；Windows 侧逐套件用例数与 v0.9.3 完全一致
  （7 通过 / `platform/registry.test.mjs` 的既有 15 条 fake-fs 红不变）；
- `node packcheck.mjs` rc=0（36 个文件，`platform/` 6 个）；
- `drift-audit.py --only complex` 对 `packages/web-submit` 归零。
## v0.9.3

**纯内部拆分：`index.js` / `a2a.js` / `a2a-tool.js` 三个巨型文件按职责拆到 `lib/`，行为零变化。**

### 为什么

`index.js` 1648 行、`a2a.js` 1138 行；`handler` 圈复杂度 132（阈值 15）、`a2a-tool.js` 的
`callPeer` 49、`a2a.js` 的 `handleRpc` 30。改一条路由要先读完四百行 handler，
每次 Windows 侧的修复都得先绕过 systemd 代码。这不是功能缺陷，是维护成本的复利。

### 改法

- 新增 `lib/`（12 个模块，全部相对路径 import，`exports` / `main` 一字未改）：
  `compare.js`（版本解析与兼容区间）、`status.js`（宿主 dsh 版本探测）、
  `rpc.js`（本进程的 /api 通道）、`apply-config.js`（路由表与运维逃生开关）、
  `session-ops.js`（工作区解析 / 会话探活 / 历史分页）、`routes.js`（/x 各端点处理体）、
  `a2a-mount.js`（A2A 三个面的装配）、`a2a-records.js`（记录解析与 JSON-RPC 信封）、
  `a2a-context.js`（contextId 表）、`a2a-card.js`（Agent Card 与任务快照）、
  `a2a-session.js`（续轮判定与新建）、`a2a-poll.js`（轮询与推送通知）。
- `index.js` 1648 → 628 行，`a2a.js` 1138 → 728 行。`handler` 退化为
  「两道门 → health → 分派 → 404」。
- 超大函数按分支族提为具名函数：`callPeer` 49 → 8、`handleRpc` 30 → 7、`dispatch` 21 → 9、
  `taskSnapshot` 17 → 8、`detectDshVersion` 17 → 8、`resolveTurn` 21 → 7、
  `normalizeRecord` 16 → 8、`assistantText` 17 → 6、`rpcOnce` 20 → 8、
  `compareVersions` 21 → 6。分支顺序、状态码、响应体字段一个都没动。
- `package.json` 的 `files` 追加 `lib`：`files` 是白名单，不追加就是「源码能跑、装完就崩」
  —— 与 v0.6.5 缺 `platform/` 同型的事故。`exports` 没有新增入口，外部导入面不变。
- `health` 的响应字面量仍留在 `index.js`：`transport.test.mjs` 按源码形状（键名 + 缩进）
  锁定它，搬走会让那条回归网失去靶子。

### 验证

- `node --test`：8 个套件，每个套件内部的通过/失败计数与 0.9.2 逐项相同
  （`platform/registry.test.mjs` 在 Windows 上因假 fs 按 `/` 匹配、`join()` 产出 `\\` 而失败，
  是 0.9.2 就有的平台问题，本次一行未碰该文件）。
- `node packcheck.mjs` 通过：包内 36 个文件（基线 24 + `lib/` 12），`platform/` 仍 6 个。
- 拆分后无文件超过 800 行，新增/搬出的函数圈复杂度均不超过 15；`a2a-server.js` /
  `platform/registry.js` / `client.js` 不在本次允许改动范围内，其超阈函数原样保留。

> 拆分落笔：小鱼2。

## v0.9.2

**安全修复：`/x` 面的 content-type 判据改回读 media-type essence（与 A2A 监听同口径）；三个同名守卫函数收敛为一份实现。**

### 为什么

`POST /x/headless` 的伪造请求闸原先用
`String(...).toLowerCase().includes("application/json")` 判类型 —— 读的是**原始头**。
浏览器判「这是不是 CORS 简单请求」只看第一个分号之前的 essence，于是
`content-type: text/plain; x="application/json"` 在浏览器眼里仍是 `text/plain`：
免预检，跨站页面直接发得出去；而旧代码因为头里含 JSON 字样就放行。
`POST /x/headless` 配 `permission: danger-full-access` 就是本机代码执行。
A2A 监听侧在 0.6.10 就已改成读 essence，`/x` 侧没跟上，两侧从此漂移 ——
`security.test.mjs` 当时只能用一条「已知差异」断言把漂移钉住，而不是消掉它。

根因是复制：`isLoopbackHost`、`content-type` 判据、`normalizePrefix`、CSRF 守卫本体
在 `index.js` / `a2a-server.js` / `a2a.js` 里各有一份，`drift-audit` 报的
12 条 duplication 中有 3 条正是这些副本。

### 改法

- 新增 `security-gates.js`（叶子模块，不 import 任何东西，因此两个消费方都不成环）：
  `isLoopbackHost`、`contentTypeEssence`、`isJsonContentType`、`normalizePrefix`、
  `guardStateChangingRequest(headers, method)`。`index.js` / `a2a-server.js` / `a2a.js`
  改为 import；原有导出名保留 —— `isLoopbackHost` 仍从 `./index.js` 取，
  `./a2a-server` 仍导出 `isLoopbackHost` / `contentTypeEssence` / `isJsonContentType`，
  `rejectForeignRequest` / `rejectForgedRequest` 变成薄委托（调用点一个没改）。
  不选「`a2a-server.js` 反向 import `index.js`」的理由：那是环，`index.js` 已经 import 了它。
- `/x` 侧的 content-type 判定改走 `isJsonContentType`（essence 口径），
  于是 `content-type: text/plain; x="application/json"` 现在回 **415**，
  与 A2A 监听一字不差。
- 测试公共骨架抽到包根 `helpers.mjs`：记分器、假 A2A deps、HTTP 往返、监听绑定等待。
  8 个套件的断言一条未删，`N passed` 与改动前逐个相同（`security.test.mjs` 除外，见下）；
  假 deps 里抄的那份 `readBody` 改成直接复用 `index.js` 的真实现。
- `security.test.mjs` 新增一条回归用例（三种伪装类型 × 两条守卫路径都判 415），
  并把原来的「已知差异：a2a 更严、/x 仍放行」收紧成「两处同判」。
- `packages/agent-preset/scripts/tool-cost-audit.py` 删掉未使用的 `import sys`（ruff F401）。

`drift-audit --only dup` 的 duplication 由 12 条降到 **0** 条。

### 未变

对外契约除上面那条 415 判定外零改动：路由、响应体、状态码、鉴权顺序（401 先判）、
GET 不要求 content-type、跨机无 Origin 调用方、`application/json; charset=utf-8` 的放行，
以及 `/approvals` 的挂载/摘下语义，全部照旧。`dsh-web.service` 未被重启。

## v0.9.1

**修复 Windows 桌面版重启的三个连带现象：可见 CMD 窗口、该窗口不消失、关掉它连桌面壳一起关闭。**

### 为什么

0.9.0 的重启助手有两个宿主问题，叠在一起就是用户看到的那一幕：

1. 计划任务的 action 指向一个临时 `.cmd` 包装。任务是注册给**交互账户**的，交互会话下执行控制台程序
   必然分配控制台窗口；Windows 11 的默认终端还会为它开一个终端窗口。
2. 助手用 `Start-Process` 起桌面壳 —— 壳成了助手的子进程，挂在同一个控制台上。于是那个窗口
   被壳持有、一直不消失；关掉窗口时系统向控制台上的进程发关闭事件，壳跟着退出。

第三条（计划任务没带 `-Settings`）只是让任务本身在任务列表里可见，不是窗口的来源。

### 改法

- 任务动作改为 `wscript.exe` 跑一个一次性启动器（`.vbs`）；启动器用
  `conhost.exe --headless` 起 PowerShell 助手（控制台存在，但**没有窗口**）；助手再经
  `rundll32.exe` 的 `ShellExec_RunDLL` 拉起桌面壳。
  两级宿主都是 GUI 子系统进程、自己不带控制台，因此整条链上不出现任何控制台窗口，壳也不挂在助手的控制台上。
  只给 powershell 加 `-WindowStyle Hidden` 不够：它是控制台程序，控制台窗口会先创建再隐藏，
  冷启动时仍会闪一下（实测 3 次里 1 次）。
- 计划任务补上 `-Settings`（`-Hidden`、电源条件、10 分钟执行上限），执行上限顺带兜住卡死的助手。
- 助手用完自删脚本与任务；启动器起完助手后自删。启动器起不来助手时，先往助手日志写一行
  `launcher-fail <code> <描述>` 再自删 —— 否则「重启没启动」和「重启还在启动」在日志上分不出来。
- 助手日志补齐每一步：杀进程（`found=` / `stop` / `left=`）、拉起壳（`launch-host` / `relaunched` / `relaunch-fail`）、
  清理（`script-removed` / `task-removed`）；端点应答的 `detail` 区分「注册失败」与「启动任务失败」。
- `spawnDesktopRestart` 的 dry-run 额外返回 `command`（将要执行的注册命令）与 `launcherPath`，
  便于在不注册任务的前提下核对形态。

端点契约、202/409/`none` 语义、`ExecutablePath` 精确匹配规则、`DSH_WEB_SUBMIT_RESTART_DRYRUN=1` 的「只写不跑」语义均未变，
Linux `systemd` 路径未动。
## v0.9.0

**新增 `POST /x/headless/cancel` —— 中止会话不再需要外部调用方持有 web 凭据。**

### 为什么

A2A 桥的 `mode=interrupt` 要「立刻停 + 换方向」，第一步得中止当前 turn。
而 `session/cancel` 走 dsh web 的 `/api` 面（`Connection.admit()` 把关，需要签名
cookie），桥在进程外只能自己想办法：Linux 读 `journalctl` 的启动行换 cookie，
Windows 读 `.credentials.yaml` 的持久化密钥自铸 v1 cookie。于是**每多一个平台
就多一套「密钥在哪、cookie 过期没、签名对不上」的失败模式**，而目的只是停一条会话。

插件本来就活在 dsh 进程里，启动时已用 `connection.authenticatedUrl()` 换过一份
`/api` cookie 存在内存（`credentialReady()` / `apiFetch()`，401 自动重铸）。
桥再持有一份同样的东西没有理由。

### 改法

1. 新增 `POST /x/headless/cancel`，请求体 `{"sessionId":"..."}`。挂在与
   `/x/headless/status` **同一个** host webServer 上（回环面），不新增端口、
   不新增鉴权机制 —— 仍走既有的 Host 校验与 `rejectForeignRequest` 两道门。
2. 内部**只复用** `rpc()` 与 `credentialReady()`：不新增凭据获取通道、不自己拼
   `/api` 请求、不把 cookie / token 写到任何位置。
3. 响应分两层（桥靠这个区分「通道断了」与「下游说不」）：

   | 情形 | HTTP | body |
   |---|---|---|
   | 成功 | `200` | `{ok:true,sessionId}` |
   | 缺 / 空 `sessionId` | `400` | `{ok:false,code:"bad-request",message}` |
   | 本进程换不到 `/api` 凭据 | `503` | `{ok:false,code:"credential-unavailable",message}` |
   | 本套 dsh 没有该 RPC | `503` | `{ok:false,code:"endpoint-unavailable",message}` |
   | 宿主业务拒绝 | `200` | `{ok:false,code,message}`（如 `session/not-found`） |

4. `rpc()` 失败时把宿主的 `error.code` 原样挂到 `Error.code` 上；「端点不存在 /
   信封不接受」这类也标成 `endpoint-unavailable`。此前这些都只能靠读文案区分。

### 验证

`node --test` 全绿（含新增 `cancel-endpoint.test.mjs`）。新用例用假宿主跑一遍
`apply()`、把注册出来的 prefix handler 挂到真 HTTP 服务上发真请求，因此
`readBody` / 两道门 / `rpc` 的端点拼写协商全走真代码 —— 覆盖「函数写对了、
分支没接进路由」这一形态。

## v0.8.1

**a2a_call 改走 `message/stream` + 空闲超时 —— 长任务不再被「10 分钟硬砍」。**

### 为什么

`AbortSignal.timeout(timeoutMs)` 是**绝对 deadline**，不看数据是否还在流动。
对端正常处理 20 分钟也会在第 10 分钟被砍断，报 `fetch failed`，而真相是任务
好好跑着。

实测（2026-12-08，对端 192.168.2.4:9901）：
- 对端 1415.6s 完成，写了 6385 字答复
- 连接早被我们自己掐了 → 答复写进一个关闭的 socket
- 期间还有 5 分钟耗在审批超时上（已另行修复）

### 改法

1. `message/send` → `message/stream`（SSE）。9901 每 5 秒发一行 `: keepalive`。
2. 固定超时 → **空闲超时**：只有「10 分钟没有任何字节」才算失联。
   收到心跳就重置计时器。配置项 `a2aPeerTimeoutMs` 语义随之变成空闲窗口，
   数值不用改。
3. SSE 事件按真实序列解析（实测 9901 的输出）：
   `task.status=SUBMITTED` → `statusUpdate=WORKING` → `: keepalive` →
   `artifactUpdate.parts[].text` → `statusUpdate=COMPLETED` → `: done`。
   终态判据是「状态进 COMPLETED/FAILED/CANCELED」，**不是**「有 result 字段」
   —— 后者会让调用方在 SUBMITTED 就返回空答复。
4. 对端不支持 SSE 时自动退回同步 JSON（老桥/老 Hermes 兼容）。

### 验证（都是实跑）

| 场景 | 结果 |
|---|---|
| 假 SSE 对端：4s 任务 / 3s 空闲超时，每 1s 心跳 | ✅ 成功 3.1s，正文完整 |
| 假对端：全程静默 4s / 3s 空闲超时 | ✅ 准时 3.0s 报 `idle for 3000 ms` |
| 老对端：只回 application/json | ✅ 兼容，退回同步路径 |
| **真实 9901 端到端** | ✅ `state=TASK_STATE_COMPLETED` `text="OK"` 5.3s |

—— 喵

## v0.8.0

**新增 `/approvals` 前缀 —— 独立监听上的第二个路由前缀，端口没变。**

### 为什么

`dsh-approval-rt` 要把无人值守会话里的沙箱升权审批送到另一台机器上的主控手里。
它 0.1.0 的做法是自己再开一个监听（`listenPort`，示例 19913），用户否决了：
「为什么要开那么多端口」。而本进程里**唯一**跨机可达的监听就是本插件的独立
A2A 监听（默认 `0.0.0.0:19912`），所以审批面挂它。

本插件的另一条路——把路由表暴露给别的插件自己 push——也走不通：`routes`
是 `startA2AServer()` 的闭包局部变量，外部拿不到。于是反过来：本插件用
`ctx.provide("webSubmitApprovals", ...)` 暴露一个**挂载点**，`dsh-approval-rt`
`inject` 它并 `mount()` 自己的登记表。

### 改动

| 动作 | 内容 |
|---|---|
| 新增 | `approvals-host.js`：`createApprovalsHost()` 建挂载点，`isApprovalsPath()` / `isApprovalsHealthPath()` 判前缀，`host.dispatch()` 跑 `GET /approvals` 与 `POST /approvals/decide` |
| 新增 | `index.js` 在独立监听起来之前 `ctx.provide(APPROVALS_SERVICE_NAME, host)`，并把 host 交给 `startA2AServer({ approvals })` |
| 新增 | `a2a-server.js` 识别第二个前缀：`/approvals/health` 在鉴权前应答，其余 `/approvals/*` 走**同一段** token 校验 + `rejectForgedRequest`，之后交给 `host.dispatch()` |
| 新增 | `approvals-host.test.mjs`：18 条真监听端到端判据（B3/B4/B6/B7） |
| 版本 | `0.7.0` → `0.8.0`（新增功能，非破坏） |
| `files` | 补 `approvals-host.js` |
| `exports` | 补 `./a2a-server` 与 `./approvals`（给测试与诊断脚本用） |

### 调用方要改什么

**不用改。** `/a2a` 的行为、字段、鉴权、伪造闸逐字不变；`health` 字段一个没少。
没装 `dsh-approval-rt` 时 `/approvals/*` 一律 404 —— 这个前缀在有人挂载之前
根本不存在。

### 端口上没有第三个东西

`/`、`/x/*`、`/foo` 仍然 404，与 0.7.0 一致。前缀集合从「1 个」变成「最多 2 个」，
且第二个只有在审批插件挂载后才存在。

## v0.7.0

**破坏性变更：删掉 gateway 通道，只保留 api；`health` 去掉两个字段。**

### 为什么

`pickTransport()` 原本在首次调用时择一：进程内 `typertGateway.invoke()`（gateway）或
本进程 `/api` + 签名 Cookie（api），之后固定。gateway 那条路**失败不切换**——peer 一失效整条
通道就死，且从进程外无法复现、无法自测，出问题时只能重启宿主。api 通道 401 能自愈、
从外部完全可复现（实测：拿启动令牌换 cookie 后 `POST /api/session/cancel` 可中止跑飞的会话）。

这是无人值守的派工链路，**确定性与可观测性优先于一次 loopback 往返的延迟**，所以删 gateway。

### 改动

| 动作 | 内容 |
|---|---|
| 删除 | `index.js` 的 `gatewayCall()`、`gatewayService()`、`connectionService()`、`gatewayReady()`、`pickTransport()`、`splitRemote()`，以及 `transport` 的选择分支。`rpc()` 的端点拼写 / `args` 信封 / 参数名逐层自适配**原样保留** |
| 废弃 | `Config.transport` 字段**保留但被忽略**：接受任意字符串（不校验取值），行为恒为 api。读到非 `api` 的非空值时打一条 warn `transport "<value>" is ignored — this plugin only speaks api since 0.7.0`，**同一进程只打一次**。`DSH_WEB_SUBMIT_TRANSPORT` 环境变量同样接受但忽略，触发同一条 warn |
| 保留字段的理由 | 已有部署的 profile 里可能写着 `transport: gateway` / `auto`，直接删字段有让老配置在 schemastery 校验期报错的风险 |
| `health` | `transport` 恒为 `"api"`；**删除** `transportPreference` 与 `gatewayReady` 两个字段；其余字段不变 |
| 修 bug | `health.credential` 之前报的是「当前是否持有 cookie」——401 重换时会被清空、旧版 `/api` 开放时永远没有 cookie，于是**刚成功提交过任务的进程仍报 `pending`**。改为按「本进程是否**曾经**换取成功」的latch 判定：换到即翻 `session-cookie` 并保持到进程结束，只有从未成功过才是 `pending` |
| Client | **删除**「设置 → 通用设置 → headless 通道」整行（`settings.general.item` 的 `headless-transport`）。只剩一档还能点的选择器点了也不会改变行为，比没有更糟。侧边栏「重启 DSH」按钮保留 |

### 调用方要改什么

- 读 `health` 判断通道的代码：`transport` 现在恒为 `"api"`，`transportPreference` /
  `gatewayReady` 已不存在——读它们会拿到 `undefined`。
- 配了 `transport: gateway` 的 profile：**不用改也能启动**，但会看到一条 warn，且实际走 api。
  建议从 profile 里删掉该键，warn 即消失。
- 设置页的「headless 通道」行没了，重启入口只剩侧边栏底部。

## v0.6.11

**退役自研 shim（P4 收尾）—— 插件本身能力零变化。**

自研 shim（`examples/` 下 `.sh` 987/341 行、`.py` 987 行、`.go` 745 行 + 两个平台文件
+ 契约探针 802 行）是在重实现官方已有的能力，且**没有 cancel**（停不掉派工，只能干等烧额度）。
官方 `dsh --profile headless --json` 已覆盖同等语义（6 秒返回、退出码可靠），
`preset-mount.mjs` 也从 `~/.dsh` 摘除，官方 `--session-id` 续轮恢复。

| 动作 | 内容 |
|---|---|
| 删除 | `examples/headless-shim.{sh,py,go}`、`headless-shim_{unix,windows}.go`、`shim-contract-probe.py` |
| 归档 | `examples/SHIM-CONTRACT.md` → `examples/ARCHIVE-shim-contract.md`（条款作废，仅存证据） |
| 删除 | `Makefile` 的 Go 交叉编译目标（`build` / `all` / `windows` / `linux` / `darwin` / `clean`），只留 `packcheck` / `test` |
| 打包 | `package.json` 的 `files` 去掉 5 个 shim 条目，补 `examples/usage.mjs` |
| 文档 | 中英 README 删掉「装 shim」「Go/Python 版」「完工信封协议」三节及排障表中 2 行；安装节改为「只需装插件」 |

**调用方怎么改**：不再有「`dsh headless "任务"` 一句话进 web 进程」这条路。
要进 web 进程就调 `POST /x/headless`（README「实际使用」A/B 两节有现成脚本），
要命令行就直用官方 `dsh --profile headless --json`。旧 shim 的归档副本连同本机部署版
（`~/.local/bin/dsh`）一并存在 `.internal/web-submit/shim-archive-20261204/`，
需要时可直接取回，但不随包发布。

## v0.6.10

**独立 A2A 监听补上 CSRF 闸 —— 0.6.8 那条修复漏了这半个面。**

0.6.8 的 `rejectForeignRequest` 只落在 `index.js` 的 `/x` 路由上，
插件自己开的 `0.0.0.0:19912` 监听**一行校验都没有**。主控在本机实测：

| # | 请求 | 期望 | 修复前 |
|---|---|---|---|
| 1 | `POST /a2a/` + `application/json` + 合法 Bearer | 200 | 200 ✅ |
| 2 | `POST /a2a/` + `text/plain` + 合法 Bearer | 415 | **200** ❌ |
| 3 | `POST /a2a/` + 无 `Content-Type` + 合法 Bearer | 415 | **200** ❌ |
| 4 | `POST /a2a/` + `Origin: https://evil.example` + 合法 Bearer | 403 | **200** ❌ |
| 5 | `POST /a2a/` + 无 token | 401 | 401 ✅ |
新增 `rejectForgedRequest`，接在 `a2a-server.js` 的请求链上。两条独立闸：

- 写请求（POST/PUT/PATCH）必须 `application/json`，否则 **415**；
- `Origin` 必须回环（字面量 `null` 拒绝），`Sec-Fetch-Site` 非 `same-origin`/`none` 拒绝，否则 **403**。

### 子串判据的一个真缺口（本轮实测后收紧）

初稿照抄了 `/x` 的 `type.includes("application/json")`。实测发现它可被绕过：

| `Content-Type` | 旧判据 | 浏览器怎么判 |
|---|---|---|
| `text/plain; charset="application/json"` | 放行 ❌ | **简单请求**，不预检 |
| `text/plain; name="application/json"` | 放行 ❌ | **简单请求**，不预检 |
| `application/x-www-form-urlencoded; x="application/json"` | 放行 ❌ | **简单请求**，不预检 |

CORS 按第一个分号之前的 **media type essence** 判「简单请求」，参数值里写什么都不参与判定 —— 
所以参数值里塞一个 `application/json` 就能让子串判据满意，而攻击页仍然免预检抵达。

改成读 essence：`contentTypeEssence()` 取第一个 `;` 之前、trim + 小写，
`isJsonContentType()` 要求它**恰好等于** `application/json`。
`; charset=utf-8` 这类参数照旧放行（参数在第一个分号之后）。

刻意**不**接受 RFC 6839 的 `+json` 后缀（`application/json-patch+json` 等）：
需求 A-1 的字面是「不是 `application/json` → 415」，仓内所有出站调用
（`a2a.js:742`、`a2a-tool.js:111`、`ask-peer.sh`、`examples/usage.mjs`）发的都是纯
`application/json`，多认一种拼法就多一处与 `/x` 漂移的机会。

这条收紧**只落在 A2A 监听**上。`/x` 侧本轮按需求单 §2 不动，因此两边在
「参数里塞 json」这一族上刻意不同 —— `security.test.mjs` 有一条「已知差异」
断言把这个差异钉住：将来谁改了 `/x`，那里立刻红。

### 为什么是复制而不是复用 `index.js` 的 `rejectForeignRequest`

`index.js` 已经 `import { startA2AServer } from "./a2a-server.js"`。
反向 import 会成环，而为一个判据函数引入循环依赖，代价远大于收益。
所以规则是**复制**的 —— 但复制会漂，因此 `security.test.mjs` 新增一条
「两份实现同判」的断言：17 组请求逐例比对两边的判决，任一侧单独退化都红。

### 校验为何排在鉴权之后

```
health（免鉴权）→ 前缀判定（404）→ Bearer（401）→ CSRF（415/403）→ 路由
```

授权是更强的闸，先回 415/403 等于告诉一个**没凭据**的调用方「哪种头形能过」。
持 token 的调用方已经掌握密钥，多这一条信息不泄漏任何东西。
接受/拒绝的净结果不变：每个请求都要过两关。

`/a2a/health` 仍免鉴权、仍只回 `{ok, plugin, listen, prefix, version}`（无会话数据），
监控探活不受影响 —— 这是刻意的既有设计，不是本次放松的。

### `turn` 字段与插件侧对齐

同批修的还有 Go 桥（`a2a-bridge` 2.5.5）的 `turn` 字段。本包侧的
`taskSnapshot` 早已是「有值才出现」，这次未改；改动只是为了验证两侧语义一致。

### 测试

| 文件 | 条数 | 说明 |
|---|---|---|
| `security.test.mjs` | 28（原 11） | 判据单测 + 两份实现同判 |
| `a2a-listen.test.mjs` | 18（新文件） | **起真监听、发真请求**，覆盖 A-1~A-6 |
| `a2a.test.mjs` | 13（未改动） | 仍全绿 |
| `platform/registry.test.mjs` | 28（未改动） | 仍全绿 |

`a2a-listen.test.mjs` 与 `security.test.mjs` 分工明确：后者测**判据函数**，
前者测**接线**（那道闸有没有真的插进请求链）。只测前者的话，
「函数写对但忘了调用」会让两边都全绿 —— 变异测试里这是第一个被抓到的缺口。

端口用 0（OS 分配）而不是 19912：本机 19912 被真实实例占着，
测试抢它会把线上 A2A 打掉。

### content-type 判据读 **essence**，不是原始头

初版用 `type.includes("application/json")`，与 `/x` 那份保持一致。但这有洞：
`text/plain; x="application/json"` 的 essence 是 `text/plain` —— 浏览器按
**简单请求**发它，不预检，而子串判据却满意。现已改为
`contentTypeEssence(value) === "application/json"`：

| 头 | 判决 | 理由 |
|---|---|---|
| `application/json` | 放行 | 正常调用方的唯一形态 |
| `application/json; charset=utf-8` | 放行 | 参数在第一个 `;` 之后，essence 仍是 JSON |
| `APPLICATION/JSON` | 放行 | 大小写不敏感（RFC 7231） |
| `text/plain; x="application/json"` | **415** | essence 是简单类型 → 免预检 |
| `application/json-patch+json` | **415** | §A-1 字面是「不是 application/json → 415」，多认一种拼法就多一处会漂 |

`/x` 那份 `rejectForeignRequest` 仍是子串判据（本轮非目标，不动），
因此两侧在这一条上**有意的**不同 —— `security.test.mjs` 里有一条
「已知差异」断言把这个不同钉成显式事实，而不是让它在漂移里悄悄发生。

## v0.6.9

**实例登记表清理：死条目只增不减。**

主控验收时指出「登记表没有 `live` 字段，判活靠 pid 存活或 `updatedAt` 最新」——
这条本身是对的（`live`/`pidAlive`/`ageMs` 是 `GET /x/headless/instances` 派生的，文件里没有）。
顺着查下去发现了真问题：被杀掉的进程没机会删自己的文件，条目会一直堆积。
PC106 实测 3 个文件里 2 个是死进程残留。

读者侧本就会标 `pidAlive:false`，所以功能上无害；但**同机读者**（人工 `cat`、
另一个 agent、诊断脚本）看到陈旧条目会误判「这插件还活着」。重装与崩溃会让这种残留累积。

新增 `pruneDeadInstances()`，在 `apply()` 发布自己之前清一次。三条安全约束：

| 约束 | 理由 |
|---|---|
| 只有 `pid` 是数字且**确证已死**才删 | 没记 pid 的条目不能猜 |
| **绝不动自己那条**，哪怕探活说它死了 | 一次误判不能让实例从自己的登记表里消失 |
| 损坏文件跳过不删 | 留给人看，不替人下结论 |

双端实测：本机造 `pid=999999` 假条目 → 重启后自动清掉；PC106 原有 3 个（2 死）→
重启后只剩 1 个活。新增 5 条断言（含三条边界），`platform/registry.test.mjs` 23 → 28 项。

### ⚠️ 一条必须记住的架构事实

主控复核时指出，我实测确认：**`/x` 面与 A2A 面是同一个 node 进程的两个 listener**
（同一个 pid 同时持有 `127.0.0.1` 与 `0.0.0.0` 两个 socket）。

所以「`/x` 只绑回环」不是进程隔离，而是**同一进程内两个 listener 的配置差**。
将来要开跨机 web-submit，最省事的近路就是给这个进程再加一个 `0.0.0.0` listener ——
那会连带把 `/x` 推到网络，而代码改动看起来完全不像「暴露 Web UI」。
这比 socat 转发危险得多。已在 `platform/registry.js` 的 docblock 里写下反向警告：
**扩 A2A 监听范围前，必须确认新 listener 不会落到 web-submit 的 `/x` router 上。**

## v0.6.8

**三条已实证的安全/资源缺陷 + 桌面版版本探测 + `a2a_call` 字段透出。**

全部为本机 Linux 与 PC106 Windows 桌面版双端真机复现后修复，并各带回归断言。

| # | 缺陷 | 现象（实测） | 修法 |
|---|---|---|---|
| 1 | **A2A 请求期 fail-open** | `resolveToken` 每请求现读 env，运行期被清空返回 `""`；旧代码 `constantTimeEqual("", "")` 因两个空 Buffer 相等而返回 `true` ⇒ `0.0.0.0:19912` 无鉴权可达，而该端点的 `message/send` 等价本机 RCE。实测：清空 token 后不带凭据请求 **200** | 新增 `authorizeRequest(headers, expected)`：expected 为空直接 <code>false</code>，绝不进入比较。启动期本已 fail-closed，现在请求期也 fail-closed |
| 2 | **SSE 断连后轮询不退出** | 循环只判 `res.writableEnded`，而客户端 abort 后该值恒 `false`（真实信号是 `res.destroyed`）。实测：15 次「连 2 秒就断」后 CPU ticks 持续上涨不回落，每个 Ctrl-C 泄漏一个永久轮询 + 只增不减的 `seen` 集 | `req/res` 的 `close` 置 `clientGone`；循环条件加 `!res.destroyed`；等待也改成可被 close 打断。实测修复后同样 15 次断连，静置 25s 的 ticks 增量 **121**，低于基线换算值 283 |
| 3 | **无 `content-type` / `Origin` 校验（CSRF）** | `readBody` 不看类型、全仓无 Origin 校验。实测 `content-type: text/plain` + `Origin: https://evil.example` 的任务**到达业务逻辑**。浏览器简单请求不触发 preflight ⇒ 任意网页可向 `127.0.0.1:3080` 提交 `danger-full-access` 任务 | 新增 `rejectForeignRequest`：写请求强制 `application/json`（否则 415）；`Origin` 必须是回环（字面量 `null` 拒绝）；`Sec-Fetch-Site` 非 `same-origin`/`none` 拒绝 |
| 4 | **桌面版版本保险丝永久跳过** | 桌面版 asar 里没有 `@deepseek-ai/dsh`，向上 6 层只找到 `dsh-desktop-host` / `dsh-desktop-runtime` / `dsh-desktop`。实测 PC106：`health.dshVersion=null`、`compatible=null`，`>=0.2.1-alpha.4 <0.3.0` 的门**从未生效**，而 README 教调用方看 `compatible` | 新增 `DSH_ALIAS_PACKAGES` + `isDshManifest()`，把三个桌面包名认作同一发行版；上溯深度 6→8。修复后 PC106 实测 `dshVersion="0.2.2-rc.5"`、`compatible:true` |
| 5 | **`a2a_call` 吞掉服务端补的字段** | v0.6.6 在 `a2a.js:405-417` 补了 `sessionId`/`cwd`/`turn`，但 `callPeer` 只回 4 个键、`output.schema` 也没有它们 ⇒ 那个修复对唯一的消费方（agent 工具）不可达 | `callPeer` 按"有值才出现"透出三者（不造空串），schema 同步；日志加 `sess=` |
| 6 | **IPv6 回环被自己挡掉** | `new URL("http://[::1]:3080").hostname` 是 `"[::1]"`（带方括号），与 `"::1"` 永不相等 ⇒ IPv6 访问 403 | `isLoopbackHost` 去方括号，并补 `::ffff:7f00:1`（URL 归一化形式） |

新增 `security.test.mjs`（11 条断言）与 `a2a.test.mjs` 的 5 条鉴权断言，锁死上述行为。

## v0.6.7

**实例登记表：宿主端口由 OS 分配、每次重启都变，现在由插件自己公布，外部不再扫端口猜。**

问题（2026-12-02，PC106 实测）：桌面版宿主端口是 `--port 0` 拿的，每次启动
都是新的（实测 54903 → 下次另一个）。外部调用方无从得知，只能：

- 扫端口段（`49152-49500` / `62400-62700` / `30000-30200`）—— 猜不中就漏；
- 每端口一次 HTTP 探测 —— 机器忙时扫几百口好几秒；
- 拿到结果也分不清是哪个实例。

而且**失效表现与「插件坏了」完全同形**：404 一出现，排查方向立刻跑偏。

修复：插件在 `apply()` 时把自己的端口/版本/托管方式/`$DSH_HOME` 写进
`$DSH_HOME/web-submit-instances/instance-<pid>-<port>.json`，每 30s 心跳；
新增 `GET /x/headless/instances` 供同机/远程读取。

| 设计点 | 为什么 | 不加会怎样 |
|---|---|---|
| 一实例一文件 | 两个实例重写同一 JSON 在 Windows 上 rename-over-open-file 会失败 | 并发启动时随机丢条目 |
| 心跳 + `updatedAt` | 进程被 kill 没机会清理，条目必然残留 | 死条目被当成活实例反复投递 |
| `pid` 也记 | 心跳过期但 pid 还在 = 挂起（SIGSTOP/睡眠），端口其实通 | 把可用实例当死实例跳过 |
| 写失败返回 `false` 不抛 | 发现机制是优化，不是前置依赖 | 一个写盘失败就把 `/x` 一起拖死 |
| 定时器 `unref()` | 心跳不能钉住宿主进程退出 | dsh web 卡着不退出 |
| 无 `DSH_HOME` 且无 home → 返回 `undefined` | 猜一个路径写进去，外部永远读不到 | 静默失效，最难查 |

平台无关：路径由 `$DSH_HOME` 推导（POSIX `~/.dsh`；Windows 由 dsh 设置，
实测 `I:\dsh-data\.dsh`），写入是纯 JSON，无进程/注册表/信号依赖。

**实测证据**（2026-12-03，本机）：停掉 3080，只在 **47821** 起一个实例 —— 该端口
既不在 `3080/3081/3099`，也不在扫描枚举段内。桥 `/env/refresh` 后
`webUrl: http://127.0.0.1:47821`，派工成功、会话入 UI `workspace.json`。
**这个测试设计是必需的**：只验证 3080 无法排除「是扫出来的」。

新增 `platform/registry.test.mjs`（23 条断言）。变异验证三处，全部变红：

| 变异 | 变红条数 |
|---|---|
| 心跳过期也算 live | 2 |
| 拿不到 DSH_HOME 时猜路径 | 2 |
| 写失败改为抛出 | 3 |

一处自我修正：初版 `registry.go` 里写了 `if age < 0 { age = 0 }` 的「时钟回拨
保护」，变异测试**没变红** —— 因为负数本就满足 `<=` 阈值，那段是死代码。
已删除并在注释里记下原因（连同「时间戳在未来要当作新鲜」这条契约一起保留，
由 `TestRegistryToleratesClockSkew` 守着）。

## v0.6.6

**修 A2A 响应不带 `sessionId`：调用方无法定位会话、无法续轮、「进了 UI」无法证明。**

`taskSnapshot()` 只回 A2A 协议字段，`task.sessionId` 明明已经存在也不透出。
实测表现（2026-12-02，240）：桥对每个完成任务都记 `sess=-`，三层后果全部静默：

| 后果 | 表现 |
|---|---|
| 续轮无锚 | 调用方拿不到 sessionId，第二轮回不到同一会话 |
| UI 定位不到 | 不知道这次派工落在哪个会话，侧栏里无从查找 |
| 与「桥接失败」同形 | 日志 `sess=-` 与传输故障难分辨，排查成本极高 |

修复：`taskSnapshot()` 顶层补三个字段，**有值才出、空串不伪造**
（空串会让调用方误以为拿到了，续轮时带着空值去请求）。

| 字段 | 含义 |
|---|---|
| `sessionId` | 该任务实际所在的 dsh 会话 |
| `cwd` | 该轮实际运行目录（sticky-cwd 下后续请求可省略 `cwd`） |
| `turn` | 答案所属轮次，区分「本轮」与「上一轮尾巴」 |

新增 `a2a.test.mjs`（8 条断言）。**含变异验证**：删掉 sessionId 透出后
1 条变红，恢复后 8/8 绿 —— 断言确实咬住了这个缺陷，而不是只测「字段存在」。

实测（本机 + 240 各两轮）：

| 项 | 修复前 | 修复后 |
|---|---|---|
| 响应 sessionId | 无 | `session-fd4bdecb-…` |
| 续轮（第 2 轮答第 1 轮暗号） | 断链 | 「银杏九十八」正确 |
| workspace.json 成员 | 未入册 | `IN_UI ✓`（本机 + 240 共 5 个会话） |

## v0.6.5

**修 0.6.3/0.6.4 的打包漏项：`files` 清单缺 `platform/`，装到别的机器就导入失败。**

`index.js:245` 硬依赖 `./platform/index.js`，但 `package.json` 的 `files`
清单里只列了 index/a2a/client/locale/examples 等，**没有 `platform`**。
后果按安装方式分裂：

| 安装方式 | 结果 |
|---|---|
| 源码目录直接用 / 手工复制 | 正常（`platform/` 一直在磁盘上） |
| `npm pack` / `dsh plugin` / pnpm 按 files 打包 | **包里没有 platform/，import 当场失败** |

复现命令（修复前 18 个文件、零个 platform 条目）：

```bash
npm pack --dry-run --json | jq -r '.[0].files[].path' | grep platform
# 修复前：无输出
# 修复后：platform/index.js  platform/platform.test.mjs  platform/systemd.js  platform/windows.js
```

`plugin_manager` 侧表现为「dsh-web-submit 导入失败，缺
`node_modules/dsh-web-submit/platform/index.js`」。

**为什么单测没拦住**：`platform.test.mjs` 直连 `platform/index.js` 测函数，
根本不走打包产物；`node --check` 只查语法不查模块解析。16/16 全绿与
"包能不能装"是两个正交问题。守这类缺陷只能靠 `npm pack --dry-run`
断言清单，不能靠单测。

## v0.6.4

**修 0.6.3 引入的致命 bug：`/x` 面 health 与 restart 两个端点全部 400。**

`export { x } from "./m.js"` 是**转发导出**，只把 x 挂到本模块的导出表上，
**不创建本模块作用域的绑定**。0.6.3 把平台函数搬进 `platform/` 后用转发导出
重新暴露，外部 import 正常，但 `index.js` 内部调用 `restartSupervision()`
抛 `ReferenceError: restartSupervision is not defined`。

为什么 0.6.3 没被发现：

| 检查 | 为什么漏掉 |
|---|---|
| 单元测试 16/16 | 直连 `platform/index.js` 测函数，绕过了 `index.js` 的作用域 |
| `node --check` | 只查语法，不查标识符是否可解析 |
| 等价性矩阵 | 同样从 `platform/` 直接 import，没走 `index.js` |

后果：`/x/headless/health`（探活）和 `/x/headless/restart`（重启）双双 400，
shim 的 C3 判定退化为「插件不可用」，所有派工回退到真 CLI。
`status` / `events` 不调用这些函数，因此照常工作 —— 故障表现具有欺骗性。

修复：

- `index.js` 改为 **先 `import` 再 `export`**：import 创建本地绑定供内部调用，
  export 保持对外导入路径不变。
- 新增 `smoke-import.mjs` 门禁：静态分析 `index.js`，找出「只做转发导出、
  本模块无绑定、却被内部调用」的符号。两个假绿陷阱都写在文件头：
  ① 用 `import * as m` 从外部调用验不出来（外部视角能看到转发导出）；
  ② 正则直接扫原文会匹配到**注释里**的示例文本，必须先剥注释与字符串。

实测：

| 项 | 结果 |
|---|---|
| 门禁 vs 修复版 | PASS |
| 门禁 vs 变异版（改回转发导出） | FAIL ×3（restartSupervision / restartSpawnOptions / spawnDesktopRestart） |
| health 端点 | HTTP 200，`restartMode: systemd` |
| shim 真链路 | 输出「链路正常」退出 0 |

## v0.6.3

**平台探测拆出 `platform/` 三文件，`index.js` 1462 → 1254 行。**

systemd 与 Desktop shell 是两条完全不同的判定路径，混在一个文件里意味着每次
Windows 修复都得先绕过 systemd 代码。

| 文件 | 职责 |
|---|---|
| `platform/systemd.js` | `serviceUnit` —— 哪个 unit 会把我拉回来 |
| `platform/windows.js` | `desktopShellExe` / `spawnDesktopRestart` / `restartSpawnOptions` |
| `platform/index.js` | `restartSupervision` —— 合并两条路径；外部仍从 `index.js` 导入 |

拆分过程中修掉一个原有真 bug：`restartSupervision` 只把 `options.platform` 字符串
传给 `serviceUnit`，把 `options.cgroup` / `options.env` 全丢了，导致它的 `@param`
文档在撒谎、测试也无法在不碰真 `/proc` 的前提下验证 systemd 判定。

等价性验证（HEAD 版 vs 拆分版，45 个用例矩阵，实跑 node）：

| 函数 | 用例数 | 结果 |
|---|---|---|
| `serviceUnit` | 15 | 15 一致 |
| `desktopShellExe` | 12 | 12 一致 |
| `restartSpawnOptions` | 9 | 9 一致 |
| `spawnDesktopRestart` | 3 | 3 一致 |
| `restartSupervision` | 5 | 4 一致 + 1 修好的 bug |
| `WINDOWS_RESTART_SCRIPT` | 1 | 逐字节相同（1367 chars） |

唯一的 DIFF 是注入 cgroup 时 HEAD 返回 `mode=none`（丢了注入），拆分版正确返回
`mode=systemd` / `unit=dsh-web.service`。单测 16/16 PASS。

本机 `/proc/self/cgroup` 是 `hermes-gateway.service`、不含 dsh unit，所以线上
`restartMode` 仍是 `none`，本轮不改变本机运行时行为。

## v0.6.2

**按契约实测三个 shim，找出并修掉 4 个缺陷；探针从 44 项扩到 67 项。**

上一版把契约写成唯一判据、三个实现「对齐」，但探针只覆盖 44 个场景，C1 参数校验、
C5 透传、信封超时、输出重复这几条根本没被验过。这次补上用例后，缺陷立刻现形：

| # | 缺陷 | 判据 | 后果 |
|---|---|---|---|
| 1 | `.sh` 的 `--wait-done` 贪婪取值 | C1 | `--wait-done "帮我改代码"` 把任务首 token 当秒数吃掉 → `empty task` |
| 2 | `.sh` 的信封等待没有独立截止时间 | C6 | `--wait-done 1` 实际挂到 `--timeout` 默认 3600 秒才退出 |
| 3 | `.sh` 每轮重放 `turn/end` 都打印 | C7 | 最终答案被重复输出 N 遍 |
| 4 | `.py` / `.go` 信封超时时丢掉已拿到的文本 | C7 | stdout 为空、退出 2；`.sh` 有输出，三个实现结论不一致 |

第 4 条是这轮最有价值的一条：`-wait-done` 是**交付判据**，该由**退出码**表达
「有没有交卷」，不能连 agent 说了什么一起吞掉。调用方据此判断的是「活干完没」，
不是「它是不是瞎子」。

改动：

- **契约**：C1 补 `--wait-done` 可选值语义（判据 = 下一 token 是否纯十进制整数）；
  C6 明确「信封上限是 `-wait-done` 的值，不是 `-timeout`」；C7 补「只有这个」的两层
  含义（不重复 / 与信封是否命中无关）；C8 改成版本权威表。
- **`.sh` 1.1.0 → 1.2.0**：三处修复。
- **`.py` / `.go` 0.2.0 → 0.3.0**：加 `emitted` 标志，`turn/end completed` 且带
  `-wait-done` 时先输出一次答案，收尾处 `not emitted` 才补。
- **探针 44 → 67 项**（go 22 / py 22 / sh 23）：新增 C1 模型三元组校验、
  `-cwd` 不存在、`-prompt-file` 优先级、C3 插件在但拒收不回退、C5 五种透传形态 +
  非 headless 子命令、C6 信封超时不挂、C7 单份输出。

实测：`.sh` 装到 `~/.local/bin/dsh` 后真链路跑通（普通任务退出 0；`--wait-done 5`
输出答案后 5 秒退出 2，不再挂满 3600 秒）。

## v0.6.1

**三个 headless shim 的行为分叉已消除：`examples/SHIM-CONTRACT.md` 成为唯一判据。**

此前的实际状态是「Linux 有降级能力、Windows 没有」：

| 场景 | `.sh` | `.py` | `.go` |
|---|---|---|---|
| 插件不可用时 | 回退真 CLI | 直接失败 | 直接失败 |
| health 404（旧版插件） | 仍提交 | 当作不可用 | 当作不可用 |
| 关闭自动探测 | 不探测（天然满足） | 无开关 | 无开关 |

而 Windows 恰恰是最需要降级的一侧（桌面版宿主不常驻），`.py` / `.go` 却两条都没有。

改动：

- 新增 `examples/SHIM-CONTRACT.md` —— 条款化契约（C1 参数集 / C2 任务来源 /
  C3 可用性三态 / C4 回退规则 / C5 透传 / C6 退出码 / C7 输出 / C8 版本）。
  先把「两个形态」分清：`.sh` 冒充 `dsh`，`.py`/`.go` 是独立工具 —— 跨形态
  强行一致会逼实现互相污染。
- `.py` 0.1.0 → **0.2.0**、`.go` 0.1.0 → **0.2.0**：补回退真实 CLI、health 三态、
  `DSH_HEADLESS_NO_DISCOVER` 开关。回退时把已读走的任务作为**位置参数**补回
  （与 `.sh` 1.0.1 修的是同一个坑：读空的 stdin 会让真 CLI 只报
  `a task is required`，整条降级路径静默失效）。
- `.sh` 1.0.1 → **1.1.0**：代码行为无变化，仅随契约对齐同步版本号。
- 新增 `examples/shim-contract-probe.py` —— 驱动三个实现跑同一组场景，
  44 项全通过（go 15 / py 15 / sh 14）。

「插件在但拒收这次提交」不算不可用，**不**回退：那是参数错或版本不匹配，回退只会
把真实错误掩盖成真 CLI 的「未知参数」。

## v0.6.0

**A2A 面支持按请求指定 agent preset，可在青羽与其他预设之间自由切换。**

此前 A2A 只能创建「harness 默认 preset」的会话：`session.create` 拿不到
`agentPreset`，所以对端派来的活永远跑在 registry 默认那一个预设上。青羽要
在 Windows 那台上生效，只能靠每台机器手写一个 `preset-mount.mjs` 桥接——那正
是要避免的「改已安装的部分」。

新增三处：

- `a2aAgentPreset`（config）—— 部署级默认预设。空 = 沿用旧行为（不带字段，
  交给 harness 自己的 registry 默认）。
- `params.agentPreset` / `message.metadata.agentPreset` —— 按请求覆盖，前者优先。
  显式传 `""` 表示「这一条用 harness 默认」，可清掉部署默认。
- 任务状态新增 `status.agentPreset`（实际生效的）与 `status.requestedAgentPreset`
  （仅在与实际不同时出现）。复用会话沿用原预设——harness 不允许给已经开过
  turn 的会话重新 compose，如实报告比假装成功有用。

非法 preset id 在创建会话之前就返回 `-32602`，不会留下一个永远跑不起来的
WORKING 任务。探针 `a2a-preset-probe.mjs` 11 项全通过（部署默认开/关两种配置）。

## v0.5.2

- **修 shim 回退丢 stdin（`examples/headless-shim.sh` 1.0.1）。** 走 `-` 或
  管道形态时，任务已被 shim 自己 `cat` 读走；插件不可用回退到真实 CLI 时它
  仍原样传 `-`，真 CLI 看到一个**已读空**的 stdin，只报
  `dsh: a task is required`。后果是「宿主进程停掉后，`dsh headless -` 这条
  降级路径完全不工作」——Go 桥的 headless 回落全程踩在这一条上。

  修法：回退时把已读到的 task 作为**位置参数**补回（真 CLI 支持多行位置参数，
  实测通过），工作目录用 `cd` 表达；插件专属选项（`-C`/`--preset`/
  `--permission`/`--provider`/`--model`/`--effort`/`--timeout`/`--wait-done`）
  不转发——那些是插件契约，真 CLI 不认。

- **README 补一行说明**：回退路径会补回任务，而不是把空 stdin 交给 CLI。

## v0.5.1

- **`GET /a2a/health` 改为免鉴权。** 它是存活探针，只回 `{ok, plugin,
  listen, prefix, version}`——不含 sessionId、任务数、消息正文，因此不经
  token 即可应答，监控不必先拿到密钥。`/a2a` 这个 JSON-RPC 端点仍然要
  token；前缀外的路径（`/`、`/x/...`）与鉴权无关地一律 `404`，因为它们
  根本不在路由表里。

- **鉴权检查挪到路径判定之后。** 原顺序是「先验 token、再判路径」，导致
  未带 token 的探针连 `/a2a/health` 都拿不到；现在先判路径（前缀外直接
  404、health 直接应答），再对 JSON-RPC 端点验 token。

- **源码注释里的执行体代号改为「维护者」。** 公开仓不出现 agent 昵称。

## v0.5.0

让 web-submit 成为**唯一的 A2A 实现**：跨机监听 + agent 侧工具，替掉
Go 桥与 `ask-peer.*` / `ask-to-hermes.*` 那一层外壳脚本。

- **新增独立 A2A 监听（`a2a-server.js`）。** 宿主的 `ctx.webServer` 只绑
  loopback，而 `dsh web --host` 只接受单个具体地址，跨机 A2A 无法借道。
  插件改为自己开 `node:http` 监听（默认 `0.0.0.0:19912`），并且**只**暴露
  A2A 前缀：同端口访问 `/` 或 `/x/headless/health` 一律 404，Web UI 不
  随之外泄。协议层一行未复制，全部由 `a2a.js` 的 `mountA2A()` 提供。

- **鉴权改为 Bearer token。** `a2aToken`（空则读 `DSH_A2A_TOKEN`）用
  `crypto.timingSafeEqual` 恒时比较。**都为空则不启动监听**（fail closed）——
  端口对 LAN 可达，接受任意请求比不监听更糟。跨机访问不再按 `Host` 头
  判 403（鉴权已由 token 承担），`a2a.js` 因此收到一个恒真的
  `isLoopbackHost`，源文件未改动。

- **新增 `a2a_call` agent 工具（`a2a-tool.js`）。** 会话内可直接给对端
  发消息，返回 `{text, state, taskId, contextId}`。对端表由配置驱动
  （`a2aPeers`，支持 `token` 或 `tokenFile`），不再有脚本里的硬编码 token，
  也不再 `require('child_process')` 去 shell 出去。工具从 `ctx.get("tools")`
  取注册表，**不改本插件的 `inject`**：缺少工具注册表时只告警，`/x` 与
  A2A 面照常服务。

- **桌面版跨轮上下文：确认既有实现已覆盖，不额外加兜底。** 桌面版每次启动
  换端口，插件重挂载后 `sessions` 内存态被清空。`a2a.js` 自己的
  `sessionExists()` 已经**是** async 且查 `session.list`（结构是
  `{items:[…]}`），内存态判不到时会走持久化兜底，所以三轮暗号探针在第 2 轮
  即答对。**没有**引入 `liveSessionWithDiskFallback`：它与既有能力完全重叠，
  而按施工书示例把 `liveSession` 包成 async 会让 `a2a.js:552` 的
  `!== void 0` 恒真，把已删除的会话当成活会话（M5 实测确认，见交付报告）。

- **需求变更**：`a2aPeers` 用 schemastery 的 `z.dict`，不是 `z.record`
  —— 该版本 `schemastery@3.19.0` 没有 `record`（实测 `typeof z.record ===
  "undefined"`）。

## v0.4.3

- **`HISTORY_PAGE` 120 → 400。** a2a 轮询读历史只要尾部窗口，但一个带工具调用的
  turn 会产生大量记录（`request/header`、`step/start`、`step/end`、`agent/inbox/spliced`
  各占一条），120 条可能装不下当前 turn 的 `turn/end`，于是轮询在**已经结束的 turn**
  上一直空转。实测一个纯问答 turn 就有 32 条记录，工具 turn 远超此数。

- **新增 `GET /x/headless/history?sessionId=…&max=…` 诊断端点**，原样返回
  `type` / `seq` / `turn` / `step` / `reason` 与 `maxTurn`、`turns`。
  此前只有 `/x/headless/status`，它把记录投影成 `{type,seq,time,data}`，
  丢掉顶层 `turn`/`step` —— 排查「轮询为什么看不见已结束的 turn」时，
  投影本身把证据抹掉了。现在可直接 curl 拿原始记录。

## v0.4.2

- **`waitForTurn` 不再静默重试到超时。** 原实现读历史失败是
  `catch { continue }`，而 `maxWaitMs` 默认 **1,700,000 ms（28 分钟）**。
  实测：每次 `readHistory` 都失败的情况下，任务在服务端早已 `completed`，
  调用方却要死等到 28 分钟后才拿到 `timeout` —— 从外部看就是「卡死」。
  现在连续失败 3 次（约 4.5 s）即返回 `reasonKind: "read-failed"` 并带 `error`。

- **任务快照透出失败原因。** `status` 增加 `reasonKind` 与 `error`。
  只有 `TASK_STATE_FAILED` 时，外部无法区分「turn 被取消」「轮询超时」
  「历史根本读不到」——最后一种是传输层 bug，调用方无能为力，必须可见。

## v0.4.1

- **修 Windows 重启静默失败（Desktop 非提升场景）。**
  launcher 原写死 `New-ScheduledTaskPrincipal -RunLevel Highest`，而注册
  Highest 任务需要提升令牌。当 Desktop shell 由 `Interactive + Limited`
  的计划任务拉起时（`DSH-DESKTOP-START` 就是 `RunLevel=Limited`），
  宿主进程非提升，注册被拒：

  ```
  Register-ScheduledTask : 拒绝访问
  HRESULT 0x80070005 (E_ACCESSDENIED)
  ```

  而 `spawnDesktopRestart` 只把它变成 `console.warn` + `scheduled:false`，
  真实报错从不外传 —— 卡片上只能看到「失败」。

  更进一步：即使注册能过，`Highest` 也是错的目标态 —— 重启后的 shell
  继承任务等级，从 Limited 宿主请求 Highest 等于把 dsh 悄悄提权。
  现在读活令牌决定 `RunLevel`（`IsInRole Administrator` → `Highest` / `Limited`），
  与当前进程等级一致，非提升也能注册，也不改变重启后的等级。

- **响应体加 `detail`**，把 powershell 原始输出带给调用方。

  实测（240 桌面版）：

  | 项 | 修复前 | 修复后 |
  |---|---|---|
  | 响应 | `scheduled:false` | `scheduled:true` + `detail="OK sid=… level=Limited"` |
  | 进程 | 5 个 pid 不变 | 全部更换 |
  | 端口 | 无变化 | 61318 → 60844，新端口 health ok |
  | helper 日志 | 无 | `start→found=5→stop→left=0→relaunched→task-removed→done` |

  定位手法值得留档：同一 launcher 脚本，用 `Highest` 执行成功、用 `Limited`
  执行报 `0x80070005`，两次只差 RunLevel，故根因唯一。

## v0.4.0

- **新增 A2A v1.0 服务端，挂在 `/a2a` 前缀下**，与 `/x/*` 并存、互不影响。
  `a2a.js` 是协议层（JSON-RPC 2.0 分派、context 表、基线 turn 算法、状态映射），
  `index.js` 只负责把闭包里已有的能力（`rpc` / `readHistory` / `liveSession` /
  `ensureWorkspace` / `attachSession` / `setSessionPermission` / loopback 判定）注入进去，
  不复制一份会话逻辑 —— 这样 `/x` 与 `/a2a` 看到的是同一份会话事实。

  支持的方法：`message/send`、`message/stream`（SSE）、`tasks/get`、`tasks/cancel`、
  `tasks/resubscribe`、`tasks/pushNotificationConfig/set|get`；未知方法 `-32601`，
  缺字段 `-32602`，任务不存在 `-32001`。
  Agent Card 在 `/a2a/.well-known/agent-card.json`，自检在 `/a2a/health`。

- **`contextId` 现在真的对应一个 harness 会话。** 用 `liveSession()` 判活后把 `sessionId`
  透传给既有的续轮分支；会话已死则新建并回 `replyToSession: "session-not-found"`。
  表落盘到 `~/.dsh/a2a-contexts.json`，写入用 tmp + `renameSync` 原子替换。
  同时记 `cwd`：后续轮次不带 cwd 时沿用该 context 上次的目录，不掉回 `process.cwd()`
  （实测中第二轮掉回默认目录会把会话跑到别的仓库去）。

- **等结果用「基线 turn」**，不是「最大 turn」。
  `/x/headless/status` 返回整条会话事件流，续轮时上一轮的 `turn/end` 还在里面；
  直接判「最大 turn 已结束」会立刻返回上一轮的正文。
  实测症状：第二轮问「暗号是什么」，回答是第一轮的「收到」。
  现在投递前先取 `mark = 当前最大 turn`，只认 `turn > mark` 的 `assistant/message` 与 `turn/end`，
  并按 `(turn, step)` 取 step 最大那条（不取最后一条，避免把思考草稿当答案）。

- **修一个 mount 期 bug（本轮自查发现）**：`ctx.effect()` 的第一个参数必须是
  *effect 函数*（返回 disposer），原实现把 route 对象直接传了进去，运行时报
  `runner.execute.call is not a function`，整个 A2A 面挂载失败、而 `/x` 照常服务，
  所以很容易被漏掉。现在包成 `ctx.effect(() => ctx.webServer.register(route), ...)`。
  这类「一条路由挂失败不影响另一条」的失败模式，验收时必须直接 curl 新端点，
  不能只看服务 active。

### 验收（真跑，输出见 `report/dsh-plugins-dsh-t1-report.md`）

| 项 | 结果 |
|---|---|
| 同 context 第 2 轮答对暗号「朱雀」 | ✅ 无 `replyToSession` |
| 未知方法 / 不存在任务 | `-32601` / `-32001` |
| 自测探针 E1–E13 | 13/13 通过 |
| `/x/headless/health` 字段集 | 与改造前 14 键完全相同 |
| `/x/headless` 续轮（Go 桥链路） | `reused: true`，第 2 轮答对「玄武」 |

## v0.3.1

- **插件管理器卡片显示中文名称与中文说明**（「headless 派工通道」/ Headless Submit）。
  dsh 的插件元数据只认包内导出的 `locale/<lang>.json`（字段 `meta.title` / `meta.description`），
  读不到就回退 `package.json` 的 `name` 与 `description`，所以此前卡片显示的是英文。
  本版新增 `locale/en.json` + `locale/zh.json`，并在 `package.json` 的 `exports` 放行
  `"./locale/*.json"`、`files` 加上 `locale`——`exports` 这一条最常被漏，
  漏了会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` 被静默吞掉，表现为「建了 locale 目录却还是英文」。

## v0.3.0

- **`POST /x/headless` 支持 `sessionId` 续轮**。
  原先 handler 根本不读 `body.sessionId`，无条件 `session.create` —— 所以「带了 sessionId 也拿到全新会话」，
  多轮上下文只能靠调用方自己拼历史。

  现在三态明确：

  | 请求 | 行为 | 响应 |
  |---|---|---|
  | 不带 `sessionId` | 新建会话 | `reused: false` |
  | 带 `sessionId` 且会话存活 | **追加到该会话**，历史延续 | `reused: true` |
  | 带 `sessionId` 但会话已不存在 | 退回新建 | `reused: false` + `replyToSession: "session-not-found"` |

  降级不静默：调用方能区分「真续上了」和「退化成新会话」。

  实测：第 1 轮建会话 `reused=false` 答「收到」→ 第 2 轮带同 sid `reused=true`，
  `turn=2` 答出第 1 轮埋的暗号 → 第 3 轮传不存在的 sid 拿到 `replyToSession=session-not-found`。

- 顺带修正 `attachSession` 的注释断言：它早已包成 `POST /x/headless/adopt`，
  不是「未导出为 RPC」。

## v0.2.14

- **重启功能适配 Windows：托管方按平台自动识别**（`health.restartMode` / `POST /x/headless/restart` 的 `mode`）。
  原先只认 systemd，Windows 桌面版（`DeepSeek Harness.exe`）恒判「不受托管」→ 按钮只能报 409。现在三条分支：

  | 平台/场景 | `restartMode` | 重启方式 | `portMayChange` |
  |---|---|---|---|
  | Linux + 名字含 `dsh` 的 systemd 单元 | `systemd` | `exit 75` → `Restart=on-failure` | `false` |
  | Windows 桌面版（host 子进程） | `desktop` | 分离 PowerShell 助手整壳杀掉再拉起 | `true` |
  | 手工 `dsh web` / 被无关单元启动 | `none` | `409` | — |

- **桌面版为什么不能 `process.exit(75)`**：桌面版把 web 跑在 host 子进程里，壳对它做崩溃监控 ——
  host 非零退出会弹「启动失败」对话框（退出 / 重启 / 禁用第三方插件）而**从不自动复活**。
  所以改成 `spawnDesktopRestart()`：落一个纯 ASCII 的临时 `.ps1`，用
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File` 以 `detached:true`
  + `unref()` 起（必须活得比本进程久），助手等 900ms 让 202 回包刷出 →
  按 **exe 绝对路径** `Stop-Process -Force` 杀全部 `DeepSeek Harness.exe`（主壳 + gpu/net/renderer/host
  五个进程）→ 轮询到 0 个 → 再 `Start-Process` 拉起。
- **桌面版识别三条件缺一不可**：`process.platform === "win32"`、`ELECTRON_RUN_AS_NODE === "1"`、
  `process.send` 存在（IPC 通道）、`process.execPath` 以 `.exe` 结尾。缺 IPC 的是手工
  `--expose-internals` 起的 node，不算壳子进程。
- **修掉 systemd 识别的既有假阳性**：原 `serviceUnit()` 只读 cgroup 最后一个 `.service`，
  在 agent shell 里手动跑 `dsh web` 会拿到 `hermes-gateway.service` —— 那是「被它启动」不是「被它托管」，
  误判成 `systemd` 就会杀掉进程再也不回来。现在要求单元名含 `dsh`（`/dsh/i`），其余一律 `none`。
- **`/x/headless/restart` 响应体扩展**：`{ok,restarting,managed,mode,unit,portMayChange,log?,dryRun?}`。
  `portMayChange=true` 时调用方（Web UI 两个按钮）**不再轮询 health** —— 桌面版端口随机，
  旧 URL 必然超时，改成提示「桌面版正在重启，端口会变；请等桌面窗口重开后重新打开页面」。
- **新增 `DSH_WEB_SUBMIT_RESTART_DRYRUN=1`**：桌面版首次验证用，只落盘助手脚本并回
  `202 {dryRun:true, restarting:false}`，不杀不拉。
- **探针**（本地 `runs/probes/`，按仓规不进 git）：`dsh-web-submit-restart-modes.mjs`（12 项，含伪造 platform/env/execPath
  跑三条分支 + 生成脚本经 `pwsh` `Language.Parser` 解析）与 `dsh-web-submit-restart-endpoint.mjs`
  （18 项，假 cordis ctx + 真 HTTP：`none→409`、`desktop→202{dryRun}`、`busy→409{active:2}`）。
  本机实测两组全绿。**240 真机未跑**（需先更新桌面版 profile 的插件）。

- **Windows 桌面版的重启必须由「计划任务」托管，不能用 spawn**。真机实测四个失败形态：

  | 尝试 | 结果 | 根因 |
  |---|---|---|
  | `spawn` + `detached:true` + `stdio:"ignore"` | ❌ 助手脚本落盘但从不执行（无日志） | PS 5.1 从无效 stdio 句柄启动会静默退出 |
  | `spawn` + 真实文件 fd / `cmd /c start` | ❌ 能跑，但壳一退出就连坐死 | 桌面壳把所有后代关进同一 Job Object，杀壳即终止整个 Job |
  | `schtasks /Create /IT`（SSH 会话） | ❌ 任务注册成功但永不启动 | 注册给了 SSH 账户，那个账户没有交互桌面 |
  | **`Register-ScheduledTask` + 自身 SID + `LogonType Interactive`** | ✅ 存活 | Task Scheduler 的进程在 Job 之外 |

  **不硬编码用户名，也不依赖产品名**：交互账户取**本进程自身** `WindowsIdentity::GetCurrent().User`
  （桌面壳把 host 子进程生在已登录的桌面会话里，所以这就是正确的那个账户）；杀进程按
  `Win32_Process.ExecutablePath == 本进程 execPath` 精确匹配，不看镜像名 —— 产品改名或换壳都不受影响。
  助手结束自删计划任务；任务没排上时回 `scheduled:false`，Web UI 不再误报「已触发」。
- **实测（240 Windows 真机，0.2.14）**：`POST /x/headless/restart` → `202 {scheduled:true, portMayChange:true}`
  → 助手日志 `found=5 / stop×3 / left=0 / relaunched / task-removed / done`
  → 新进程 21:13:09 起来、端口 53913 → **59770**、旧端口已死、`restartMode=desktop`。

## v0.2.13

- **新增 Go 版 shim(`examples/headless-shim.go` + 平台文件 + `Makefile`）—— 零运行时依赖,单文件静态二进制。**
  `headless-shim.sh` 硬依赖 `bash` + `python3`(3 处:构造 JSON、解析响应、轮询循环),而
  Windows 上 `System32\bash.exe` 只是 WSL 存根(未装发行版跑不了)、也没有 python3 ——
  那份在 Windows 上用不了。Go 版编出 `CGO_ENABLED=0` 的静态二进制,拷过去就能跑。
- **定位与 .sh 版不同**:.sh 版冒充 PATH 上的 `dsh` 并透传非 headless 子命令(那是 POSIX 习惯);
  Windows 上原生 `dsh.cmd` 照常能用,所以 Go 版不冒充它,就是个派工客户端
  (`-task` / `-prompt-file`)。`-prompt-file` 让任务书场景不必把整册塞进命令行。
- **协议与 .sh 版对齐**:提交 `/x/headless` → 任务在 dsh web 进程内执行 → 轮询 `/status` 等
  `turn/end` → 最终文本打 stdout;`-wait-done <秒>` 完工信封协议(信封命中即退 0 且 stdout
  保持干净 / 超时无信封退 2 + `DONE-ENVELOPE-MISSING`);退出码 0/1/2 与 .sh 版一致;
  环境变量 `DSH_WEB_SUBMIT_URL`、`DONE_DIR` 同名同义;模型三元组与 `-permission` 校验规则一致。
- **Windows 专有增量:端口自动探测**。DeepSeek Harness **桌面版**的 web 端口是随机的
  (每次启动都变,实测 56265 → 65137 → 49781),写死端口不可用。按
  「`tasklist` 取 Harness pid → `netstat -ano` 取该 pid 的 LISTENING 端口 → 逐个探
  `/x/headless/health`」找到它,再兜底 3080/3000/5000/5173。Unix 侧走 `/proc` 反查
  socket inode。显式 `-base-url` 或 `DSH_WEB_SUBMIT_URL` 探活失败时也回落自动探测
  (并打一行 stderr 说明)。
- **踩坑记录**:`status` 事件流里 `data.reason` 的**类型不统一** —— `turn/end` 是对象
  `{kind:"completed"}`,其余事件是纯字符串。用固定结构体 unmarshal 会整包失败
  (`cannot unmarshal string into Go struct field ... reason of type struct`),
  症状是「status 里明明有 turn/end 却一直等到超时」。修法:事件 `Data` 收 `json.RawMessage`,
  再按 `type` 分派解码。
- 实测(本机 Linux dsh 0.2.2-rc.5 / 240 Windows 11 + dsh 桌面版 0.2.2-rc.5,插件 0.2.11):
  ① Linux 正常完成 `exit=0`,stdout 为模型最终文本;
  ② Linux `-wait-done` 信封命中 **8.1s** 退出、`EXIT=0`、stdout 干净;
  ③ Windows 不传 `-base-url`,端口自动探测命中随机端口,任务落地 `exit=0`;
  ④ Windows `-wait-done` 信封命中 **10.6s** 退出、`EXIT=0`、stdout 干净、信封 sid 与提交 sid 一致;
  ⑤ `-done-dir` 指向错目录 → 12s 超时退 **2** + `DONE-ENVELOPE-MISSING`;
  ⑥ 信封 `sessionId` 不匹配 → **正确跳过**退 2(不误判完工);
  ⑦ cwd 不存在 / 空任务 → 退 **1**。
- `make all` 编出 5 个目标:windows-amd64(6.8M)、linux-amd64/arm64、darwin-amd64/arm64,共 32M。
- 插件本体无改动。

## v0.2.12

- **shim 增加 `--wait-done` 完工信封协议。** `turn/end` 只代表这一轮结束,不代表交付完成;
  长会话上 `status` 还会整段拒绝(`session history cut ... exceeds ...`),事件流里根本没有
  `turn/end`,靠它判完工必然空等。
  带 `--wait-done [秒]` 时改为**每轮轮询先扫 `DONE_DIR` 下的 `*-done.json`**,按 `sessionId`
  认领本会话信封:命中即退 0;`turn/end completed` 后继续等信封;超过时限仍无信封则退 **2**
  并报 `DONE-ENVELOPE-MISSING`(信封协议违规信号)。
  新增环境变量 `DONE_DIR`(默认 `~/.dsh/completions`)。不带该参数时行为与 v0.2.11 完全一致。
- **`examples/headless-shim.sh` 与生产部署版对齐。** 此前本机部署副本领先仓库版 37 行
  (`--wait-done` / `DONE_DIR` / `_check_done`),仓库 `examples/` 仍是旧版 —— 按「仓库
  `examples/` 是唯一来源」的规矩把部署版回灌仓库,并补齐头部注释里缺失的
  `--wait-done`、`DONE_DIR` 与退出码 2 的说明。
- 实测(v0.2.11 插件 + dsh 0.2.2-rc.5):带 `--wait-done` 派工,信封落盘后 **18.3s** 退出、
  `EXIT=0`,stdout 为空、stderr 打出命中的信封路径;`DONE_DIR` 未指向信封实际目录时会等到
  超时退 2(符合设计)。信封 `sessionId` 与 POST 返回的 sid 实测一致。
- 插件本体 `index.js` 无改动,端点、响应字段均不变。

## v0.2.11

- **修 `GET /x/headless/status` 在 dsh 0.2.2-rc.3 上恒 500。**
  背景:`readHistory()` 发 `session.page { throughSeq: MAX_SEQ }`,内核报错后按旧文案
  `past cursor <N>` 匹配出 live cursor 重试。0.2.2-rc.3 把该错误文案改成了
  `session history cut <cut> exceeds <cursor>`(如 `exceeds 22`),旧正则匹配不到,
  插件直接把异常抛给 HTTP 层 → 500 `session history cut ... exceeds ...`。
- **修法**:cursor 提取改为 `/past cursor (\d+)/ ?? /exceeds (\d+)/` 双正则,
  新旧文案都能命中;通过 cursor 后重试逻辑与 v0.2.10 完全一致。
- 无 API 破坏;端点数量、响应字段均不变。已装实例需 `dsh plugin --profile web update dsh-web-submit` 落盘。

## v0.2.10

- **修一个静默失败:经本插件的会话在 Web UI 侧栏「工作区」里看不到。**
  背景:`ensureWorkspace()` 调 `workspace.create` 拿不到 workspaceId 时直接吞掉异常返回
  `undefined`,提交路径随即以**裸 cwd** 建会话 —— 源码注释早已写明裸 cwd 会话**永远不会出现在侧栏**,
  而失败既无日志也无重试,响应里也看不出来(现象:某工作区条目由 web 内核事后 resolve 建,
  `sessionIds` 为空)。
- **修法**:`ensureWorkspace()` 最多尝试 3 次(首次 + 重试 2 次),失败间隔 200ms(`setTimeout`
  Promise 包装,不引依赖);RPC 抛错与「返回里没有 workspaceId」都算失败。三次全败时打一行
  `console.warn`(含 `path` 与最后一次错误 message)再返回 `void 0`。成功路径与
  `workspaceByPath` 缓存逻辑不变(命中缓存仍只调 1 次)。
- **提交响应显式暴露归组状态**:`POST /x/headless` 的成功响应在拿不到 workspaceId 时多一个
  `"workspace": "unresolved"` 字段;正常归组时字段集合与 v0.2.9 完全一致,不多加字段。
  500 失败响应(如 `selectModel` 失败)未改。
- `POST /x/headless/adopt` 复用同一函数,自动获得重试,无需单独改动。
- **无 API 破坏**:未拿到 workspaceId 时仍按原样以 `{ cwd }` 建会话,行为只多了重试;
  既有响应字段、字段语义、端点数量均不变。

## v0.2.9

- **新增 Client 半(Web UI)**:**设置 → 通用设置 → 「headless 通道」**(在「思考语言」下方)
  可选 `自动（gateway 优先）` / `gateway（进程内直调）` / `api（HTTP + 签名 Cookie）`,
  写入 profile 的 `cordis.patch.yml` 里本插件条目的 `transport` 字段(与手改配置等价)。
- **`transport` 改为 schemastery `.volatile()` 字段**:设置页写完后同一进程内下一份
  `pickTransport()` 立即读到新值(`transportPreference` 由 apply 期常量改为每次现读,
  `health` 也现读)。通道仍然「首次择一后固定」,换通道仍需重启进程。
- **新增 `POST /x/headless/restart`**:让本进程退出、由 systemd 拉起。两道闸:有任务在跑
  (`session.list` 的 running 会话 `count > 0`)一律 `409`;进程不受 systemd 托管(无 `INVOCATION_ID`
  或 cgroup 里找不到单元)同样 `409`。放行时先回 `202`,再 `process.exit(75)` 触发 `Restart=on-failure`。
  cgroup 取**最内层**单元名 —— 路径里还有 `user@1000.service`,取第一个会认错单元。
- **侧边栏底部「重启 DSH」按钮 + 在线状态点**:单击**不能**重启 —— 左下角易误触,第一下只把按钮
  武装成红色「确认重启?」(图标闪烁),**4 秒内再点一次**才执行,超时自动回落;确认后走本插件 HTTP 端点 +
  systemd(UX 参考 [`1123762794/dsh-web-restart`](https://github.com/1123762794/dsh-web-restart)
  的布局与配色,但不依赖外部脚本/PowerShell),状态点每 5 秒探 `GET /x/headless/health`,
  重启后页面自动刷新。设置行内另有一个同样带二次确认的重启按钮(切完通道就地重启)。
- **`health` 新增 `restartManaged`**(本进程的单元名,非托管为 `null`),UI 据此判断按钮可用性。
- `package.json` 新增 `exports["./client"]` 与 `dsh.client`(`platform: web`,
  inject `dsh-client-ui-settings` / `dsh-client-ui-settings-general` / `dsh-client-ui-sidebar` /
  `dsh-client-locale`)。
- **实测(dsh 0.2.1-rc.2,生产实例 3080)**:
  1. 设置页出现「headless 通道」行;选 `api` 后 `~/.dsh/profiles/web/cordis.patch.yml` 写入
     `transport: api`,`health.transportPreference` 立刻变 `api` 而 `transport` 仍为 `gateway`(未重启);
  2. 重启后 `health.transport` 变 `api`(强制 api 通道生效);
  3. 侧边栏按钮点击 → 日志 `restart requested over HTTP; exiting for dsh-web.service to relaunch`
     → `Main process exited, code=exited, status=75/TEMPFAIL` → systemd 重新 `Started`,页面自动刷新
     回到「重启 DSH / dsh 在线」;
  4. `health.restartManaged` 返回 `dsh-web.service`。
- **实测(dsh 0.2.2-rc.1,2026-11-05 补)**:宿主 CLI 与 web 进程均升到 `0.2.2-rc.1` 后按升级
  验收链复验 —— `health.compatible=true`(`transport: gateway`)、不带模型提交与带
  `provider`/`model`/`reasoningEffort` 提交(`selectModel` 路径)均 `turn/end: completed`,
  会话 ground truth 确认实际走的是配置里的 provider + model;
  提交未改坏 profile 的 `agent-default-model`。README 版本适用表已补 `0.2.2-rc.1` 行,
  引擎范围不变(`>=0.2.1-alpha.4 <0.3.0` 内,`0.3.0` 上限待下一次 minor 升级再验)。

## v0.2.8

- **新增进程内 `gateway` 传输(优先)**:进程里有 `typertGateway` 且 `connection.browserPeer` 可用时,
  RPC 走 `gateway.invoke({ peer, namespace, method, args: { request } })` —— 无 HTTP 跳转、无 Cookie、
  无 401 重换;否则回退原有 `/api` + 签名 Cookie 通道。**只在首次调用时择一并固定**
  (create/prompt 在另一条通道重放会让同一任务跑两次)。
- **`health` 新增 `transport` 字段**(`gateway` / `api`),便于确认当前通道。
- **实测(临时 profile,dsh 0.2.1-rc.2,端口 3181)**:POST 建会话并跑完任务;`/status` 23 条事件含
  `assistant/message` 与 `turn/end`;`/events` SSE 收到 `permission/preset`…`turn/end` 与 `stream/end`;
  `/active` 运行中 `count=1`、结束后 `count=0`;`/adopt` 对已记账会话 200、对未记账会话 409、
  不存在的会话 404(与 HTTP 通道语义一致)。
- **新增 `transport` 配置(`auto` / `gateway` / `api`)** 与两个运维开关:
  `DSH_WEB_SUBMIT_TRANSPORT`(覆盖通道)、`DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1`(允许越界版本);
  出问题改环境变量重启即可回退到 `api`,不必改代码。`health` 同时回 `transportPreference` 与 `gatewayReady`。
- 保留 `api` 通道作为兜底;HTTP 专属逻辑(端点拼写/信封/参数名探测、Cookie 换取)原样不动。
- **完整验证矩阵**(dsh 0.2.1-rc.2,临时 profile,3181):
  1. `auto` → `transport: gateway`:POST 完成、`/status` 23 事件含 `assistant/message`、`/events` 33 帧到 `stream/end`、`/active` 1→0;
  2. 带 `provider`/`model` 提交:`model` 回显 `{deepseek-official, deepseek-flash}` 且任务完成(`session.selectModel` 走 gateway 正常);
  3. 强制 `transport=api`:任务完成、`credential` 变 `session-cookie`(兜底通道无回归);
  4. `DSH_VERSION=0.3.0`:`compatible=false`,POST 返回 `409` 并带 `dshVersion`/`supportedDsh`;
  5. `DSH_VERSION=0.3.0` + `DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1`:POST `200` 且任务完成(放行分支);
  6. `/adopt`:已记账会话 `200`、不存在 `404`(未记账会话 `409`,与 HTTP 通道一致)。

## v0.2.7

- **shim 兼容没有 `/health` 的插件版本**:健康检查返回 `404` 时不再直接回退,而是视为「老版本插件,
  可能可用」继续提交;只有提交被拒才回退真实 CLI(旧版插件没有 health 端点,原逻辑会让 shim 永不生效)。
- **诊断输出收敛**:提交失败时把后端响应截成一行 300 字符(stderr 不再被整页 HTML 淹没)。
- 实测:0.2.7 插件路径正常;`/health` 返回 404 的假后端 → 提交 501 → 自动回退 `dsh headless` CLI 并产出答案。

## v0.2.6

- **限定 dsh 版本**:`dsh.engines.dsh`(与 `peerDependencies`)由 `>=0.2.0-rc.2` 收紧为
  `>=0.2.1-alpha.4 <0.3.0`,与实测范围一致 —— dsh 的 plugin loader 在安装/启动时评估该范围,
  不满足直接拒绝(并提示用 `dsh plugin allow-version` 做精确版本豁免)。
- **运行期自查**:`apply()` 推导宿主版本(`DSH_VERSION` → `process.argv[1]` 真实路径向上找
  `@deepseek-ai/dsh/package.json` → 一次 import 解析);超出范围时 `POST /x/headless` 返回 `409`,
  body 带 `dshVersion`/`supportedDsh`。新增配置 `allowUnsupportedDsh`(默认 `false`)可显式放行;
  版本探测不到按「未知」处理,只上报、不拦截。
- **`health` 新增字段**:`dshVersion`、`supportedDsh`、`compatible`(`null` = 版本未知)。
- **实测**:版本比较 8 组边界(alpha.3 / alpha.4 / rc.2 / 0.2.0 / 0.2.9 / 0.3.0 / 非法串)全部符合预期;
  dsh 0.2.1-rc.2 下 `detectDshVersion()` 返回真实版本。

## v0.2.5

- **`examples/headless-shim.sh` 入库**:把 `dsh headless "任务"` 转成 `POST /x/headless` 的参考 shim
  从维护者本机搬进仓库。支持任务级选项 `-C/--cwd`、`--preset`、`--permission`、
  `--provider`/`--model`、`--effort`、`--timeout`;`--json`/`--session-id`/`-h`/`--help`、未知选项
  与非 headless 子命令一律原样回退真实 CLI;插件 health 失败时告警并回退;检测
  `DSH_HEADLESS_CLI` 自指,避免把真实 dsh 解析成 shim 自己而无限递归。
- **安装文档重写(中英)**:明确插件与 shim 是两件独立的事 —— `dsh plugin` 只装插件,
  不会也无法注册 `dsh` 命令(它只是把参数转发给 profile 里的 pnpm);裸 `dsh headless`
  即便装了插件仍是独立进程、UI 不可见。新增「给调用方的最短说明」、`type -a dsh` 校验、
  回退规则表与卸载步骤。
- **实测**:dsh `0.2.1-rc.2` + 插件 0.2.4,shim 以参数与 stdin 两种方式提交真实任务,
  stdout 契约与退出码均通过;`--help`/`--version` 等形态回退真实 CLI 正常。

## v0.2.4

- **`POST /x/headless` 支持可选模型**:body 新增 `provider` / `model` / `reasoningEffort`,
  三者任一存在时在 `session/create` 之后、`session/prompt` 之前调用 `session.selectModel`,
  任务在指定模型下运行;响应新增 `model`(未指定为 `null`)。`reasoningEffort` 不传时该键缺席,
  由 harness 按模型自身默认档位解析。
- **不传即完全不变**:三个字段都不传时不调用 `session.selectModel`,零副作用,既有调用方行为不变。
- **失败不静默**:模型选择失败返回 `500` + `error`(含 harness 的 message) + `sessionId` +
  `cleanup`,会话不会被当成已提交任务;因为 harness 没有删会话的 RPC,body 里明说会话已创建、未派任务、未自动清理。

## v0.2.3

- **`defaultPermission` 配置**:插件配置里给一个权限预设名,所有经 `POST /x/headless` 提交的会话默认套用
  它(请求体的 `permission` 优先);默认空 = 行为不变。用于让无人值守入口一次配置、永不弹审批。
- **权限文档**:端点表与新增的「权限预设与无人值守」一节写清 `permission` 语义、验证命令与沙箱代价。

## v0.2.2

- **修复失效的 `/api` 通路**:原版不带任何凭证 POST `/api/<method>`;自 dsh 0.2.1-alpha.4 起该通路返回
  `401 unauthorized`(已在真实 3080 实例上复现),于是 `POST /x/headless` 永远返回 500。
  现在插件在进程内铸取并复用签名 Cookie,并在每次请求上自动重认证一次。
- **适配新的 RPC 契约**:新版端点为 `session/create` 形式、参数包在 `args.request` 里,历史读取走 `session.page`(需要 `address` + `throughSeq`,超出游标时按 Host 回报的游标重试)。插件自动探测端点拼写与信封并缓存。
- **新增 `GET /x/headless/health`**:可判断插件是否加载、凭证处于什么模式。
- **新增 `GET /x/headless/active`**:列出仍在本轮运行的会话,便于重启前确认没有任务被打断。
- **会话会自动登记进 workspace**:创建前先 `workspace/create` 取 `cwd` 对应的 `workspaceId`,再以该 id 建会话,因此 Web UI 侧栏能直接看到。
- **更清晰的 `/api` 错误**:非 JSON 响应(例如 401 正文)会报成 `HTTP <状态码>: <正文>`,不再是 JSON 解析错误。
- **声明依赖**(`@deepseek-ai/schemastery`、peer `@deepseek-ai/dsh`、Node `>=20`),不再依赖宿主提升。
- **文档**:补全 Linux/macOS 与 Windows 的真实安装路径、配置表,删除过时的 `ApiProxyService` 说法;
  README 默认中文,英文版见 [README.en.md](README.en.md)。
- **插件描述中英双语**:`package.json` 的 `description` 一行内同时给出中文与英文,GUI 组件面板与插件市场直接可见。

在 dsh 0.2.1-alpha.4 上端到端实测:`POST /x/headless` 创建会话并排队任务、`/status` 读回完整事件、`/events` 正常流出 SSE。
实际使用的契约是 `session/create`(`request.cwd`、`request.agentPreset`)、
`session/prompt`(`request: { requestId, sessionId, mode: queue|steer, content }`)、
`session/page`(`request: { address, throughSeq, maxMessages }`),响应封套为
`{type:"server-response", rpcId, result:{ok, value}}`。

## 0.9.5（续）

**`transport` 默认值改为 `api`，`auto` 与 `api` 同等静默。**

0.7.0 起插件只讲 api，但仍对 profile 里残留的 `transport: auto` 每次启动喊一句
`transport "auto" is ignored`——而 `auto` 正是 0.6.x 的缺省值，等于对没配错的人
每次启动都报警。

- `Config.transport` 缺省值由 `auto` 改为 `api`；
- `auto`（大小写不敏感）不再触发一次性 warn，`gateway` 等仍会 warn 一次；
- `SUPPORTED_DSH_RANGE` 收敛到 `lib/compare.js` 单一来源，`satisfiesDsh()` 改为
  解析该范围（`>=a <b`，低含高不含），避免范围常量与判定逻辑两处硬编码漂移。

验证：`node --test` 8 个测试文件全绿；0.3.0-rc.1 实例启动日志不再出现
`transport "auto" is ignored`。
