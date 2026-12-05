# dsh-approval-rt — 审批回传（approval round-trip）

把**无人值守会话**里触发的沙箱升权审批转给远程主控，由主控回填
`allowed-once` / `rejected`；主控不回应时按超时判拒绝，杜绝 turn 永久停在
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
  └─ 快照发给主控 ─> 主控回填 allowed-once / rejected
谁先给出**决定**谁赢；超时兜底判 rejected
```

关键判据：`unavailable` **不算决定**。无头进程里下游立刻返回 unavailable
（没有 UI 应答者），把它当结果就轮不到主控开口了。

## 怎么配

**默认不启用**（`listenPort: 0`）。没有回填通道时插件完全不接管审批，
宿主行为与装之前逐字一致。

在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: dsh-approval-rt
  name: 'dsh-approval-rt'
  config:
    enabled: true
    listenPort: 19913          # 0 = 关闭；改成一个真实端口才启用
    listenHost: '0.0.0.0'
    token: ''                  # 留空则读 tokenEnv
    tokenEnv: 'DSH_APPROVAL_RT_TOKEN'
    timeoutMs: 120000          # 主控不回应时的兜底时长
    retentionMs: 600000        # 终态记录保留时长
    notifyUrl: ''              # 可选：新待决时 POST 到这个地址
```

| 字段 | 默认值 | 单位 | 含义 |
|---|---|---|---|
| `enabled` | `true` | — | 总开关 |
| `listenPort` | `0` | — | **0 = 不启动监听**（此时不接管审批） |
| `listenHost` | `0.0.0.0` | — | 绑定地址 |
| `token` | `''` | — | Bearer token；留空则读 `tokenEnv` |
| `tokenEnv` | `DSH_APPROVAL_RT_TOKEN` | — | token 环境变量名 |
| `timeoutMs` | `120000` | **毫秒** | 主控不回应时的兜底时长（1000–3600000） |
| `retentionMs` | `600000` | **毫秒** | 终态保留时长，用于区分「过期回填」与「未知请求」 |
| `notifyUrl` | `''` | — | 可选：新待决时 POST 的地址（只是通知） |
| `notifyTimeoutMs` | `5000` | 毫秒 | 通知单次超时 |
| `publicUrl` | `''` | — | 对外展示用的地址（可选） |

**没有 token 时监听不会启动**（fail closed）。

## 主控怎么用

### 1. 看待决请求

```bash
curl -H "Authorization: Bearer <token>" http://<host>:19913/approvals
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
  "retainedCount": 1
}
```

`id` 取自官方 `approval/asked` 事件，与审计日志里的 id 一致（`idSource`
为 `approval-asked`）。日志不可读时回退自造 `local-…` 并标 `idSource: "local"`。

### 2. 回填决定

```bash
# 允许一次
curl -X POST -H "Authorization: Bearer <token>" -H 'content-type: application/json' \
  -d '{"id":"6de9e94d-…","outcome":"allowed-once"}' \
  http://<host>:19913/approvals/decide

# 拒绝
curl -X POST … -d '{"id":"6de9e94d-…","outcome":"rejected"}' …
```

### 3. 判读错误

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
混成一个错误码，主控就无法判断自己的回执是慢了还是 id 填错了。

## 安全边界

- 监听面只暴露 `/approvals` 前缀，其余路径一律 404 —— 这个端口上没有 Web UI，也没有 `/x` 家族。
- Bearer token 常数时间比较；**token 为空时这个面关闭**（不是敞开）。
- 另拒浏览器伪造：要求 JSON content-type，并拒绝跨源 `Origin` / 跨站 `Sec-Fetch-Site`（CORS 简单请求不带预检也带不上 token）。
- `/approvals/health` 不鉴权，但只回进程活性与端口，不含会话或审批内容。

## 兼容性

| 场景 | 行为 |
|---|---|
| 没装本插件 | 与改动前逐字一致 |
| 装了但 `listenPort: 0` 或无 token | **不接管**审批，与没装一致 |
| 桌面版有人用 | UI 弹窗照常工作，人工点击与主控回填谁先到谁赢 |
| `danger-full-access` 预设 | 本来就不产生审批，零变化 |

## 测试

```bash
npm test        # 61 项单测
```

单测覆盖登记表幂等性、id 解析、超时兜底、HTTP 鉴权与伪造闸；
真实栈验证（真 `ApprovalService` + 真 `SandboxedFileSystem`）见交付报告。

## 依赖

零运行时依赖。`Config` 手写 Standard Schema，不引 schemastery。
