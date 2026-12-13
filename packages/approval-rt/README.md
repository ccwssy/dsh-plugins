# dsh-approval-rt — 审批回传（approval round-trip）

把**无人值守会话**里触发的沙箱升权审批转给远程操作者，由操作者回填
`allowed-once` / `rejected`；操作者不回应时按超时判拒绝，杜绝 turn 永久停在
`approval/asked`。

> @author 小鱼2

## 修的是什么

`approval/request` 是进程内 waterfall（`@deepseek-ai/dsh-user-approval/lib/index.js:201`）。
桌面版有 Web UI 应答者，但它只把请求**显示在界面上等人点** —— 无人值守时
没人点，这条 turn 就无限期停在那里。官方另有三家「机器应答」实现
（ACP 桥、SDK JSON-RPC、SDK 客户端），但都不适用于「跨机把决定问主干」这个场景。

本插件在 `approval/request` 上**抢最外层**（`prepend`），同时把链照常放下去：

```
本插件监听器（prepend，最外层）
  ├─ next() ──────> UI / ACP / SDK 照常收到请求（人工点击仍是合法路径）
  └─ 快照发给操作者 ─> 操作者回填 allowed-once / rejected
谁先给出**决定**谁赢；超时兜底判 rejected
```

关键判据：`unavailable` **不算决定**。无头进程里下游立刻返回 unavailable
（没有 UI 应答者），把它当结果就轮不到操作者开口了。

## 0.3.1：已收尾的审批可查归属

0.3.0 的 `retained[i]` 只有结局五字段（`id` / `toolName` / `outcome` /
`decidedBy` / `settledAt`），审批一收尾就**回答不了「这条审批属于哪个会话、
哪次工具调用」** —— `sessionId` 与 `callId` 在收尾时被丢掉了。0.3.1 把这两个
键补回来，值直接取自**同一个记录对象**（不在收尾时重新推导），所以与它在
`pending` 阶段给出的完全一致：

| 项 | 0.3.0 | 0.3.1 |
|---|---|---|
| `retained[i].sessionId` | 无 | **有**；无会话来源时为 `""`（与 `describeRequest` 一致） |
| `retained[i].callId` | 无 | **有**；缺失时为 `null`，**不省略字段、不写空串** |
| 既有五字段 | — | 一个都不改名、不删除、不改类型 |
| `pending[i]` | 十字段 | **一位不变** |
| `outcome` / `decidedBy` 取值集合 | — | 不变 |

`callId` 的 `null` 与 `sessionId` 的 `""` 是刻意的不对称：前者在 `pending`
侧本来就是 `null`（`record.callId ?? null`），后者本来就是空串。消费方要能
区分「没有这个值」与「字段不存在」。

## 0.3.0：已收尾的结局可读

`authority=timeout` 这个归因一直在内部（`settle(id, 'rejected', 'timeout')`），
但 0.2.0 的对外面只有 `list()`（待决）、`stats()`（计数）、`decide()`（回填）
—— 一条审批超时收尾后，消费方只看得到 `pendingCount 1→0`、
`retainedCount +1`，**拿不到 `outcome`，也拿不到 `decidedBy`**。于是
`scripts/gates/a2a.py` 的 `authority_of(outcome, decided_by)` 永远没有素材。

0.3.0 只补**可观测**，不动契约：

| 项 | 0.3.0 |
|---|---|
| `GET /approvals` | 新增 `retained`（已收尾明细数组，`settledAt` 倒序） |
| `createApprovalRegistry` | 新增 `settled()` |
| `outcome` 取值 | **不变**：`allowed-once` / `rejected`。超时仍是 `rejected` |
| 来源 | 只走 `decidedBy`：`master` / `timeout` / `downstream` / `abort` / `shutdown` |

`outcome` 不能改成 `timeout`：内核只认那两个值，改了审批无法结算 → turn 挂死，
正好违反本插件第一原则（不挂死）。来源信息本来就该由 `decidedBy` 承载，
0.3.0 只是把它送出了进程。

## 0.2.0：零新增端口

0.1.0 自开一个监听（`listenPort`，README 示例 19913）。用户否决了那个设计 ——
「为什么要开那么多端口」。0.2.0 把审批面挂到 `dsh-web-submit` 已经开着的
独立监听（默认 19912）上，作为它的**第二个路由前缀**：

| 项 | 0.1.0 | 0.2.0 |
|---|---|---|
| 端口 | 自开一个（19913 之类） | **没有新增**，用 19912 |
| 鉴权 | 本插件自己的 Bearer 校验 | **同一份** `authorizeRequest`（宿主实现） |
| 伪造闸 | 本插件自己的 `rejectForgedRequest` | **同一份**（宿主实现） |
| 路由实现 | 本插件的 `server.js` | 宿主 `approvals-host.js`；本插件只挂登记表 |
| 配置 | `listenHost`/`listenPort`/`token`/`tokenEnv` | 全部删除 |

为什么不能由本插件自己往宿主的监听上加路由：那台监听的 `routes` 数组是
`startA2AServer()` 的闭包局部变量，外部拿不到。所以挂载点由 web-submit 用
cordis 服务 `webSubmitApprovals` 暴露，本插件 `inject` 它并 `mount()` 自己的
登记表 —— 路由归宿主，审批状态归本插件。

## 安装

`approval-rt` 与 `dsh-web-submit` **必须同装**：前者离不开后者提供的挂载点
（`inject: ['webSubmitApprovals']`，服务不在时本插件整个不激活）。

```bash
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/web-submit'
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/approval-rt'
```

还要确认 web-submit 的独立监听确实开着（profile 的 `cordis.patch.yml`）：

```yaml
- id: dsh-web-submit
  name: 'dsh-web-submit'
  config:
    a2aListenPort: 19912   # 0 = 关闭，同时 /approvals 也不存在
    a2aToken: ''           # 空则读 DSH_A2A_TOKEN；两者都空则不启动监听
```

改完重启承载 web 的那个进程（Linux 上是 `systemctl --user restart dsh-web`）。
验证挂载：

```bash
curl -s http://127.0.0.1:19912/approvals/health
# {"ok":true,"plugin":"dsh-web-submit","routePrefix":"/a2a","prefix":"/approvals","mounted":true,...}
```

`mounted:true` 才是真挂上了；`/approvals/health` 若 404，说明要么本插件没装进
这个 profile，要么宿主监听没起来。

## 怎么配

前提：`dsh-web-submit` 的独立监听在跑（`a2aListenPort` ≠ 0 且 token 非空）。

在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: dsh-approval-rt
  name: 'dsh-approval-rt'
  config:
    enabled: true
    serviceName: 'webSubmitApprovals'  # 与 web-submit 一致，一般不用改
    timeoutMs: 120000                  # 操作者不回应时的兜底时长
    retentionMs: 600000                # 终态记录保留时长
    notifyUrl: ''                      # 可选：新待决时 POST 到这个地址
    notifyToken: ''                    # 可选：配了就带 Authorization: Bearer <token>
```

| 字段 | 默认值 | 单位 | 含义 |
|---|---|---|---|
| `enabled` | `true` | — | 总开关 |
| `serviceName` | `webSubmitApprovals` | — | 宿主挂载点的 cordis 服务名 |
| `timeoutMs` | `120000` | **毫秒** | 操作者不回应时的兜底时长（1000–3600000） |
| `retentionMs` | `600000` | **毫秒** | 终态保留时长，用于区分「过期回填」与「未知请求」 |
| `notifyUrl` | `''` | — | 可选：新待决时 POST 的地址（只是通知） |
| `notifyTimeoutMs` | `5000` | 毫秒 | 通知单次超时 |
| `notifyToken` | `''` | — | 可选：通知请求的 Bearer 凭据。**空 = 不带 `Authorization` 头**（与 0.3.2 逐字一致）。非空时带 `Authorization: Bearer <token>`；含空白或超 512 字符直接报错，不回退 |
| `publicUrl` | `''` | — | 对外展示用的地址（可选） |

**`notifyUrl` 的凭据不进日志**（0.3.4 起）：失败告警与挂载日志里的地址一律降级成
`http://***@host:port/path`（userinfo 整段换成 `***`），解析不了的只报 `<无法解析>`，
不回显原串。诊断到「协议 + 主机 + 端口 + 路径」为止。

**宿主监听没起来时本插件不接管**（fail closed，见下节）。

## 操作者怎么用

端点全部落在 web-submit 那台监听的 `/approvals` 前缀下，**token 就是那台
监听的 `a2aToken` / `DSH_A2A_TOKEN`**，不是另一把。

### 1. 看待决请求与已收尾明细

```bash
curl -H "Authorization: Bearer <a2aToken>" http://<host>:19912/approvals
```

```json
{
  "ok": true,
  "pending": [
    {
      "id": "6de9e94d-1882-47fd-9ea5-3b1e894dcf26",
      "idSource": "approval-asked",
      "sessionId": "…",
      "toolName": "write",
      "callId": "call-7",
      "reason": "escalate sandbox to danger-full-access: 需要写到会话 cwd 之外",
      "requestedMode": "danger-full-access",
      "timeoutMs": 120000,
      "createdAt": 1764891000000,
      "expiresAt": 1764891120000
    }
  ],
  "pendingCount": 1,
  "retainedCount": 1,
  "retained": [
    {
      "id": "6de9e94d-1882-47fd-9ea5-3b1e894dcf26",
      "toolName": "write",
      "outcome": "rejected",
      "decidedBy": "timeout",
      "settledAt": 1764891120000,
      "sessionId": "…",
      "callId": "call-7"
    }
  ]
}
```

`id` 取自官方 `approval/asked` 事件，与审计日志里的 id 一致（`idSource`
为 `approval-asked`）。日志不可读时回退自造 `local-…` 并标 `idSource: "local"`。

`retained` 是 **0.3.0 新增**：已收尾的结局明细，按 `settledAt` **倒序**
（最新在前，取第一条即最近一次结局），过 `retentionMs` 后清除（与
`retainedCount` 同源，一起消失）。

| 字段 | 含义 |
|---|---|
| `outcome` | 内核拿到的终态：`allowed-once` / `rejected`（契约不变，超时也是 `rejected`） |
| `decidedBy` | **来源**：`master`（操作者回填）/ `timeout`（没人回应）/ `downstream`（UI/ACP/SDK 作答）/ `abort` / `shutdown` |
| `sessionId` | **0.3.1 新增**：发起审批的会话；无会话来源时为空串 `""` |
| `callId` | **0.3.1 新增**：触发审批的工具调用 id；缺失时为 `null`（字段保留） |

`outcome` 分不出「谁决定的」，`decidedBy` 才是归因 —— 消费方判
`authority=timeout` 读的就是它。`sessionId` / `callId` 让消费方能把收尾记录
**反查回发起方**（需求书下一单「审批按派工分流」的唯一关联键）。明细里
不含 `reason` / `requestedMode` —— 归属不是审批正文，正文不出这个门。

### 2. 回填决定

```bash
# 允许一次
curl -X POST -H "Authorization: Bearer <a2aToken>" -H 'content-type: application/json' \
  -d '{"id":"6de9e94d-…","outcome":"allowed-once"}' \
  http://<host>:19912/approvals/decide

# 拒绝
curl -X POST … -d '{"id":"6de9e94d-…","outcome":"rejected"}' …
```

### 3. 探活（免鉴权）

```bash
curl http://<host>:19912/approvals/health
```

只回活性与挂载状态，不含任何待决 id / 会话 id / 工具名。

### 4. 判读错误

| HTTP | `error.code` | 含义 |
|---|---|---|
| 200 | — | 回填生效，`approval.outcome` 是终态 |
| 400 | `approval-invalid-outcome` | outcome 不是 `allowed-once` / `rejected` |
| 400 | `approval-missing-id` | 缺 `body.id` |
| 401 | — | token 不对或未配置 |
| 404 | `approval-unknown` | 从未见过这个 id |
| 409 | `approval-settled` | 已收尾（含超时），带 `outcome` / `decidedBy` / `settledAt` |
| 415 | — | content-type 不是 JSON（挡浏览器简单请求） |

**409 与 404 必须分开**：前者是「你晚了」，后者是「这个 id 从来不存在」。
混成一个错误码，操作者就无法判断自己的回执是慢了还是 id 填错了。

## 安全边界

- 端口上只有两个前缀：`/a2a/*` 与 `/approvals/*`，其余一律 404。
- 鉴权与伪造闸**没有第二份实现**：两条前缀走的是同一段代码（宿主的
  `authorizeRequest` 与 `rejectForgedRequest`）。
- Bearer token 常数时间比较；**token 为空时这个面关闭**（不是敞开）。
- `/approvals/health` 不鉴权，但只回进程活性与挂载状态，不含会话或审批内容。

## 兼容性

| 场景 | 行为 |
|---|---|
| 没装本插件 | 与改动前逐字一致；`/approvals/*` 一律 404 |
| 装了但宿主监听没起来 | **不接管**审批，与没装一致，`/approvals/*` 一律 404 |
| 桌面版有人用 | UI 弹窗照常工作，人工点击与操作者回填谁先到谁赢 |
| `danger-full-access` 预设 | 本来就不产生审批，零变化 |
| `/a2a` 现有调用方 | 行为、字段、鉴权逐字不变 |
| **老消费方（0.2.0 口径）** | 只读 `ok` / `pending` / `pendingCount` / `retainedCount` 时**逐字不变**；新增的 `retained` 当不存在即可 |

## 跨平台

本包零平台耦合：没有盘符、没有 `/tmp` 字面量、没有 `process.platform`、
不用字符串拼路径。Windows 与 Linux 走同一份代码，测试用
`os.tmpdir()` / `path.join`（本包的测试根本不需要临时目录）。

## 测试

```bash
npm test        # node --test test/
```

覆盖：待决表幂等性、id 解析、超时兜底、`/approvals` 状态码口径（404 vs 409）、
挂载判据（没有回填通道就不接管）、已收尾明细（`retained` 的两条归因、倒序、
保留期清理、不泄密）、收尾侧的归属两键（`sessionId` / `callId` 与 `pending`
时一致，`null` 与 `""` 不混同，超时路径不漏）。真接线的端到端测试在
`dsh-web-submit/approvals-host.test.mjs`（那里才拥有那台监听）。

## 依赖

- 运行时零依赖。`Config` 手写 Standard Schema，不引 schemastery。
- **运行期需要 `dsh-web-submit` 提供 `webSubmitApprovals` 服务**（`inject`），
  所以两者必须同时装、且 web-submit 的独立监听要开着。
