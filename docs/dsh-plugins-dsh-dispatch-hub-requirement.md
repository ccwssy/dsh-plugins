# dsh-plugins-dsh-dispatch-hub 需求书：插件合并改名 `dsh-dispatch-hub` 1.0.0（web-submit + approval-rt + 事件外推）

> 版本：`dsh-web-submit` 0.9.7 + `dsh-approval-rt` 0.3.4 → **`dsh-dispatch-hub` 1.0.0**（包目录 `packages/dispatch-hub`）
> 落款：主控 喵 编写，执行方 小鱼（本机 dsh，local）
> 仓：`/mnt/data/project/infra-ops/dsh-plugins`
> 任务号：`dispatch-hub`（派工 `--task dispatch-hub`，交付物文件名一律用此任务号）
> 上游：`/mnt/data/project/infra-ops/dsh-tools/docs/dsh-tools-dispatch-chain-plan-v1.md` §3.1–§3.4（v2 决策）、§4.1（hub 规格）；桥侧兼容版（dsh-tools `hub-compat`，桥 2.30.0）并行实现，契约见下。

---

## 1. 背景与目标

派工链规划 v2：不再新增独立插件；原 `web-submit` 与 `approval-rt` 合并，并新增「会话事件外推」能力，合并后更名 **`dsh-dispatch-hub`（派工枢纽）1.0.0**。它成为 dsh 宿主侧派工链的唯一服务插件：入站派工面、实例登记、A2A/审批面、出站 a2a_call、事件外推、cancel+凭据。

本单交付**仓内代码 + 测试 + 文档**（不部署、不 commit/push/tag、不动 profile）；profile 迁移与两端部署由主控在两侧交付后统一做。

## 2. 现状

- `packages/web-submit` (`dsh-web-submit` 0.9.7)：`/x/headless` 九端点 + SSE `/events`、实例登记（`$DSH_HOME/web-submit-instances/`）、独立监听 `/a2a` + `/approvals`（经桥反代）、`a2a_call` 出站工具、cancel 端点 + 凭据（签名 cookie / entry-url 启动令牌）、权限预设校验、客户端 bundle 导出；`/x/headless/health` 报 `"plugin":"dsh-web-submit"`。
- `packages/approval-rt` (`dsh-approval-rt` 0.3.4)：依赖 web-submit 的 `webSubmitApprovals` 服务与 `/approvals` 前缀（复用 token 与伪造闸）；`GET /approvals`（`pending[]` / `retained[]` 带 `sessionId/callId/decidedBy` / `stats`）、`POST /approvals/decide`（`allowed-once|rejected`；`timeout` 放 `decidedBy`）、超时判拒、notify（Bearer `notify.token`）。**本单后该独立包删除**。
- 其余 3 包（agent-preset / plugin-turn-guard / workspace-bump）不在本单范围，保持不动。
- 桥 2.29.0 目前只认旧目录/旧 cookie 路径/旧 plugin 特征，且无事件接收端点；桥 2.30.0（另一单 `hub-compat`）将同时认新旧两套并新增 `POST /internal/event`。

## 3. 期望行为

### E1 包改名与版本
- 目录 `packages/web-submit` → `packages/dispatch-hub`；`package.json` 的 `name` → `dsh-dispatch-hub`，`version` → `1.0.0`，`VERSION` 文件 → `1.0.0`（若源码有版本常量一并同步）。
- 导出面保持可用：`.` 主入口、`./client`、`./a2a-server`、`./approvals`、`./package.json`、`./locale/*.json`、`./icon`（若原包有）。
- 包级 tag 规则 `dsh-dispatch-hub@<ver>`（由主控打，本单不打）。
- 旧 `packages/approval-rt` 删除（README/CHANGELOG 说明去向与版本 1.0.0 breaking）。
- `engines`：合并后取交集 `dsh: ">=0.2.2-rc.5 <0.4.0"`，`node: ">=22.19"`；`peerDependencies` 同步；`dsh.engines` 不写（顶层才被读取）。

### E2 审批回传并入 hub
- hub 插件**自身**注册 `webSubmitApprovals` 服务名（沿用，不改成别的，兼容消费方）并挂 `/approvals` 前缀；删除对独立 approval-rt 包的依赖。
- 对外行为与现 approval-rt 0.3.4 逐条一致：
  - `GET /approvals` → `{ok, pending[], pendingCount, retained[], retainedCount, stats}`；`retained` 带 `sessionId/callId/decidedBy/settledAt/outcome/toolName`。
  - `POST /approvals/decide {id, outcome, decidedBy}`；`outcome` 只准 `allowed-once|rejected`；`timeout` 只在 `decidedBy`，不进 `outcome`；已收尾 id 再回填 → 409 语义保持。
  - 超时兜底按 `timeoutMs` 到点判 `rejected`（`decidedBy=timeout`）；`retentionMs` 到期清理 `retained`。
  - notify：新挂起时 POST `notifyUrl`（若配置非空），Bearer 取自配置 `notifyToken`（或约定 env），只推不批、绝不自动放行；失败不阻塞会话、日志不打印 token。
  - 配置项并入 hub config 段：`approval.enabled / timeoutMs / retentionMs / notifyUrl / notifyToken / serviceName`（默认值与现 approval-rt 一致；`serviceName` 默认 `webSubmitApprovals`）。
  - 监听/凭据前提保持：hub 的独立监听（`a2aListenPort`）与 token 为空时 approvals 行为与「不接管」一致（同现 R4）。

### E3 事件外推（新增）
- hub 订阅宿主会话事件总线，至少覆盖：`turn/end`（`data.reason.kind` 等原样带出）、`session/end-seed`、`approval/asked`、`approval/decided`；`step/end` 可选。
- 对每条事件向配置地址 `eventPush.url`（默认 `http://127.0.0.1:9902/internal/event`）POST JSON：
  `{ "event": "<事件名>", "sessionId": "<sid>", "contextId": "<ctx 可空>", "seq": <整数>, "at": "<ISO 可空>", "data": { ... } }`
  带 `Authorization: Bearer <token>`（来自配置 `eventPush.token` 或约定 env；**不得写死**）。与桥 2.30.0 契约一致（见 dsh-tools `hub-compat` 需求书 E4）。
- 幂等：本地按 `sessionId:seq:event` 去重，同一个键只发一次（桥侧也会去重，两侧都做）。
- 可靠性：发送异步非阻塞（不阻塞会话/事件循环）；失败进有界本地队列（上限可配/集中常量）指数退避重试；队列满丢最旧并记摘要日志；断网恢复后自动补发；进程重启后队列可丢弃但不得崩（不要求持久化队列，写明边界）。
- 开关：`eventPush.enabled`（默认在配置了 url+token 时开；缺 token/url 时静默关闭并 warn 一次，不报错）；关闭后插件行为与未加该功能前一致。
- 不做：不解析会话正文、不做业务判定、不改宿主事件流、不写桥任务账。

### E4 实例发现、凭据与健康特征（改名字面量）
- 实例登记目录 → `$DSH_HOME/dispatch-hub-instances/`（心跳/过期清理/内容格式沿用现实现）。
- 凭据 cookie 路径 → `$DSH_HOME/storages/dsh-dispatch-hub/cookie`（若原实现落盘该路径；格式不变）。
- `GET /x/headless/health`：`"plugin":"dsh-dispatch-hub"`（其余字段不变，`version` 报 1.0.0）。
- `/x/headless/*` 全部路径、`/a2a`、`/approvals` 前缀**不变**；`a2a_call` 留在 hub，不拆包；cancel 端点与凭据机制不变。
- 权限预设校验（`permission` 只认三个预设名、不传即默认 `workspace-write`）保持不变。

### E5 文档与本地化
- README / CHANGELOG / AGENTS.md（若存在）更新：包改名、合并说明、1.0.0 breaking、`/internal/event` 事件外推配置、approval 配置段、迁移提示（profile 依赖从 `path:/packages/web-submit` 改 `path:/packages/dispatch-hub`）。
- `locale/zh.json`、`locale/en.json`（及卡片 name/description）按新名与合并后功能更新；旧名不再作为显示名。
- `approval-rt` 包删除后，其 README/CHANGELOG 内容在 hub CHANGELOG 有迁移说明（历史文件可保留在 git 历史即可）。

## 4. 验收判据

- `node --test packages/dispatch-hub/test/`（仓根可复跑；测试文件随包迁移）全绿；不得 skip/删断言来凑绿。
- 新增/迁移测试至少覆盖：
  1. 身份字面量：`/x/headless/health` 的 `plugin=dsh-dispatch-hub`、实例登记写/读目录是 `dispatch-hub-instances`、cookie 路径是 `storages/dsh-dispatch-hub/cookie`（用临时 `$DSH_HOME`）。
  2. 审批：`pending → decide → retained` 全链路（含 `sessionId/callId` 归属）、`timeout` 判拒（注入时钟或短 timeout）、409 语义、notify 收到 Bearer 且失败不阻塞；`enabled=false` 或监听未开时不接管。
  3. 事件外推：假 HTTP server 捕获 payload 字段齐（event/sessionId/contextId/seq/at/data + Bearer 头）；重复键不重发；失败时进队列并按退避重试，队列有界；关闭开关时一条不发；未知事件不崩。
  4. 既有 web-submit 端点回归（/x/headless submit/status/events/cancel/instances/health、/a2a 面、a2a_call 工具面）全绿。
- 变异 ≥4（独立成行）真注真跑 red→green、还原 sha256 一致，候选：去掉通知 Bearer 头；approvals 忽略 sessionId 归属；事件 payload 缺 sessionId 或缺去重键；把 plugin 名字写回 `dsh-web-submit`；事件队列无界/失败不重试；`enabled=false` 仍发。禁止改测试期望。
- 证据块 `evidence/dsh-plugins-dsh-dispatch-hub-evidence.json`：`files[].path/sha256`、`commands.selftest`（对象，仓根可复跑，如 `node --test packages/dispatch-hub/test/`；cwd 真实相对路径或省略）、`mutations[]`、非空具体 `self_check`。`evidence/dsh-plugins-dsh-dispatch-hub-done.json`：`checks[]` 每项 `{id,name,pass:bool}`；false 仅允许部署/e2e/profile 迁移/commit 类 leftovers。`report/dsh-plugins-dsh-dispatch-hub-report.md`。
- 版本三件套：`VERSION` + `package.json.version` = 1.0.0 + CHANGELOG 顶部 1.0.0；`engines` 同步；删除的 `approval-rt` 包在报告点名。
- 通用化 grep：代码/测试/配置里除 CHANGELOG/README 迁移说明外无残留 `dsh-web-submit` / `web-submit-instances` / 旧 cookie 路径/旧 plugin 名（报告中给出 grep 命令与 0 命中或豁免清单）。

mutations_min: 4

## 5. 交付物

- `packages/dispatch-hub/**`（迁移自 web-submit + 合入 approvals + 事件外推 + 测试）
- 删除 `packages/approval-rt/**`
- 修改 `package.json` / `pnpm-lock.yaml`（若仓根 workspace 有引用）/ 根 README（包一览表：改名+删除；版本 1.0.0）
- `evidence/dsh-plugins-dsh-dispatch-hub-{evidence,done}.json`、`report/dsh-plugins-dsh-dispatch-hub-report.md`
- 证据块骨架同 dsh-tools 约定：`files[].path/sha256`、`commands.selftest`、`mutations[]`（id/what/expect/observed/red/green）、非空 `self_check`。

## 6. 平台、禁改红线与边界

- 平台：Node ESM 插件（node >=22.19），本机 linux 开发/单测；不装进 profile、不重启 dsh-web/桌面版、不真打桥/飞书（测试用临时目录 + 假 HTTP server）、**不部署**。
- 禁改红线：禁 `git checkout/restore/stash/reset` 未提交改动；禁 commit/push/tag/remote add/export（主控验收后 commit/push/tag）；禁改 `/x/headless/*` 与 `/a2a` `/approvals` 对外路径、禁改审批语义（只推不批）、禁弱化鉴权/伪造闸/Bearer、禁把 token 写进代码/日志/响应。
- 不改 dsh-tools 仓、不改桥、不动 `~/.dsh/profiles`、不动其他 3 个插件包、不改 `agent-preset` 的 `AGENTS.md`。
- 旧名兼容窗口：本单不保留旧包名别名（`dsh-web-submit` 不再发布）；过渡由桥 2.30.0 的双读兼容与主控 profile 迁移承担。若执行方发现「不保留别名会导致某既有测试/消费方无法通过」，停下在 `leftovers[].blocking=true` 说明，交主控裁定，不擅自留别名包。

—— 主控 喵 编写；执行方 小鱼 实现并自测
