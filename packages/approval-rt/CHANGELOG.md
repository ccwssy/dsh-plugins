# CHANGELOG — dsh-approval-rt

## 0.1.0 (2026-12-05)

首个版本。按 `docs/dsh-plugins-approval-rt-requirement.md` 实现。

### 新增

- `approval/request` 最外层接管（`prepend`）：一边把链放下去让 UI/ACP/SDK
  照常收到请求，一边把快照推给远程主控。
- 独立 HTTP 回填通道（`/approvals` 前缀，Bearer token）：
  `GET /approvals` 列待决、`POST /approvals/decide` 回填、`GET /approvals/health` 探活。
- 超时兜底：`timeoutMs`（默认 `120000` 毫秒）到点判 `rejected`，turn 必定收尾。
- 终态保留 `retentionMs`（默认 `600000` 毫秒）：过期回填回 409 并带终态，
  与「未知 id」的 404 明确区分。
- `id` 取自官方 `approval/asked` 事件，回填与审计日志同源。

### 设计取舍

- **`unavailable` 不算决定**。无头进程的下游应答者会立刻返回 `unavailable`；
  把它当结果就永远轮不到主控开口 —— 这正是要修的死锁。
- **默认不启用**（`listenPort: 0`）。没有回填通道还去接管，会把原本
  「立即 unavailable」的明确失败拖成一次等满超时的假挂起。
- **`allowed-once` 是唯一授权值**。官方结果词汇里没有 `allow-always`，
  本插件也不自造。

@author 小鱼2
