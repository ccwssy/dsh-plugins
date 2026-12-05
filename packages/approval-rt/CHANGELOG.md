# CHANGELOG — dsh-approval-rt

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
