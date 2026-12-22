# dsh-dispatch-hub 插件：换 cookie 凭据失败后永不重试（false 被缓存）+ 启动清 cookie（需求书）

> 需求方：喵（产品 + 验收） · 执行方：小鱼（本机 Linux） · 工作树：`/mnt/data/project/infra-ops/wt-plugcred`（分支 `feat/plugcred`，起点 `6f4f54a`）
> 只在本 worktree 改；主控 喵 集成。**本单只改插件（packages/dispatch-hub），不碰 a2a-bridge**。

## 1. 现状（2026-12-22 240 真机取证）

- 240 桌面版（dsh 0.3.0-rc.4，profile `desktop`，`DSH_HOME=I:\dsh-data\.dsh`）：插件 `dsh-dispatch-hub 1.0.0` 实例登记表心跳正常（`dispatch-hub-instances/instance-9880-51302.json`，`:51302 shell=desktop`），但 **`$DSH_HOME/storages/dsh-dispatch-hub/cookie` 不存在**（`C:\Users\QYL\.dsh` 与 `I:\dsh-data\.dsh` 两个候选都是空目录）；本机 Linux（systemd，dsh 0.3.0-rc.4、插件同版本同字节）该文件存在（284B）。
- 桥探 `http://127.0.0.1:51302/x/headless/health` 得 **401**（0.3.0 起该端点在鉴权层后面）→ 没有 cookie 就判定「无可用 web 实例」→ `uiMode` 恒 `headless`（任务照跑但走 SDK、不进 Web UI）。
- 代码线索（`packages/dispatch-hub/lib/rpc.js` / `index.js`）：
  - `exchangeCredential()`：`connection.authenticatedUrl` 不存在（0.3.0 起）时改走 `getLaunchToken()`（`index.js` 的 `launchTokenFromEntryUrl()`，通过 `ctx.emit(webServer, "webserver/entry-url", …)` 取 `?token=`）；`token === undefined/""` 时 **`return false`**。
  - `credentialReady()` 把这次调用的 promise **缓存**在 `credentialExchange`；解析为 `false` 也一直缓存。
  - `warmCredential()` 只 `.catch()` 重试 —— `false` 不是异常，**永不重试**。
  - `apply()` 起始 `clearCredentialFile()` 会删除已有 cookie 文件（旧进程的有效 cookie 被删，桥立刻 401）。
- 推断（待报告写清，逐条文号引用源码）：桌面版宿主启动时序上 apply 后 `entry-url` token 尚未就绪（或首轮 emit 拿不到 token），首次 `warmCredential` 拿到 `false` → 永久卡死无 cookie。`authenticatedUrl` 存在分支（Linux）行为不得改动。

## 2. 平台

- 执行机：本机 Linux（aio-servers），worktree 见上（`node_modules` 已 symlink 到主仓 `dsh-plugins/node_modules`，不入库）。
- 运行时：Node.js ≥22；插件为 dsh cordis 插件（ESM）；无构建步骤。

## 3. 期望行为（不规定实现）

1. **失败不永久缓存**：`credentialReady()` / 内部 `credentialExchange` 在交换结果为空/失败（`false` 或 throw）时不得把失败态永久钉住 —— 后续再调用会重新尝试。`warmCredential` 对 **`false` 也重试**（带退避；总窗口 ≥ 60s，例如间隔 2s 最多 8 次；成功落盘后停止）；成功后再次调用不再重复换。
2. **可诊断**：交换失败给出一行日志（如 `console.warn`，含原因：`no connection` / `no launch token` / `HTTP <status>`）；不要每次 30s 刷屏（一次失败一条足够，或节流）。
3. **启动不清掉有效 cookie**：`apply()` 起始的 `clearCredentialFile()` 改为不无条件删 —— 不在 apply 时删旧 cookie（或至少在新凭据成功落盘前不删，收到 401/credential.discard 时再删）。取舍写进报告。
4. **契约不变**：cookie 文件路径 `$DSH_HOME/storages/dsh-dispatch-hub/cookie`（0600）、`/x/headless/health` 响应字段、其它端点/模块行为不变；不新增依赖、不改 profile 配置。
5. **单测**（`node:test`，`packages/dispatch-hub/test/`）：
   - `getLaunchToken` 第 1 次返回 `undefined`、之后返回有效 token（`authenticatedUrl` 路径缺失），mock fetch 的 `/connect` 返回 302+Set-Cookie → 断言：第一次 `credentialReady()` 得到 falsy 且**不被缓存**；再次调用（或重试）能成功，并在临时 `DSH_HOME` 写出 cookie 文件（0600 内容含 cookie）；
   - `connection.authenticatedUrl` 存在时行为与之前一致；
   - 若把 `warmCredential` 抽成可注入 timer 的函数，测「false→会再试、成功→不再试」。

## 4. 验收判据

**判据 A · 单测（真跑）**：`cd packages/dispatch-hub && node --test test/` 全过（含新增 ≥2 条；既有 17 个测试文件不得回归）。
**判据 B · 变异（`mutations_min: 3`）**：①把 `return false` 的「重置 credentialExchange」改回缓存（新测必红）；②warmCredential 只 catch（false 不重试）；③apply 恢复无条件 clearCredentialFile（或删掉 persist 写文件）。每条写 red/green/restored + sha 比对。
**判据 C · 交付完整**：`git status --short` ⊆ 白名单；evidence `files[]` sha 与磁盘一致、`checks=[{id,name,pass:bool}]`、`mutations` ≥3、`self_check` 非空。
**判据 D · 说明**：报告写清根因确认（引用 index.js/rpc.js 行号）、桌面版为何拿到 token/拿不到（就现有证据给出可能因 + 仍待真机验证的点 → `not_verified`）。

## 5. 禁改

- 白名单：`packages/dispatch-hub/lib/rpc.js`、`packages/dispatch-hub/index.js`、`packages/dispatch-hub/test/**`、`report/`、`evidence/`。
- 共享/文档类（逐字写 `report/` 交回，别改）：`README*`、`CHANGELOG*`、`VERSION`、`package.json`、其它 package、profile 配置。
- 禁 `git commit`/`git push`/`git checkout`/`git restore`/`git stash`；禁重启服务。
- 无人值守：拿不准按最保守默认继续并写报告；写完 evidence→done→report 后不要停（done.json 落盘=完工信号）。
- 安全边界：不新增依赖、不新增外部请求、Cookie/token 等值不进报告、测试用伪造值。

## 6. 交付物

- 报告：`report/wt-plugcred-dsh-plugcred-report.md`（五段式：文件改动摘要 / 断言输出 / 变异红行+退出码+还原 / 命令实际输出 / 与本书不符之处）。
- 证据块：`evidence/wt-plugcred-dsh-plugcred-evidence.json`；完工信封：`evidence/wt-plugcred-dsh-plugcred-done.json`（task/sessionId/author=turns_ended/git_status/main_file/main_sha256/report/deliverables/checks/mutations_count/not_verified）。
- 契约：`files=[{path,sha256}]`；`self_check` 非空；`mutations` 数组 ≥3（`red`/`green`/`restored`）；`checks=[{id,name,pass:bool}]`。
- `commands.selftest`（逐字）：`cd packages/dispatch-hub && node --test test/`
- 落款：代码与报告署「小鱼」。

mutations_min: 3
