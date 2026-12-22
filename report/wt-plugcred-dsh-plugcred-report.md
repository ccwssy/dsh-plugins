# wt-plugcred-dsh-plugcred 交付报告（dsh-dispatch-hub 凭据交换失败永久缓存 + 启动清 cookie）

> 执行方：**小鱼**（本机 Linux，aio-servers）
> 工作树：`/mnt/data/project/infra-ops/wt-plugcred`（分支 `feat/plugcred`，起点 `6f4f54a`）
> 任务：`wt-plugcred-dsh-plugcred` · 日期：2026-12-22（依据需求书 `docs/wt-plugcred-dsh-plugcred-requirement.md`）

## 结论

- 根因按需求书三处落地：`credentialReady()` 不再把交换结果 `false`（或 throw）永久缓存；`warmCredential`
  对 `false` 也退避重试（2s 起翻倍、封顶 30s、最多 8 次 → 总窗口 150s，≥60s），成功后停止；`apply()` 起始
  **不再**无条件删旧 cookie 文件，旧文件在收到 401 时由 `apiFetch` 重换分支删。
- 交换失败给一行可诊断日志（`no connection` / `no launch token` / `HTTP <status>` / `fetch failed: ...` /
  `no session cookie`），同一原因 60s 内不重复刷。
- 新增 `packages/dispatch-hub/test/credential-retry.test.mjs`（node:test，4 条）；全量
  `cd packages/dispatch-hub && node --test test/` 实跑 **126 tests / 126 pass / 0 fail，exit 0**（改动前
  基线 122 pass / 0 fail；既有 19 个测试文件无回归；本次新增后 20 个文件）。
- 变异 3 条（mutations_min 3）逐条真注真跑：red exit 1 → 还原 sha256 一致 → green exit 0。
- 未改 README/CHANGELOG/VERSION/package.json/profile；未 commit/push/tag/checkout/restore/stash；未重启服务。

---

## 1. 根因确认（判据 D，逐条文号）

需求书 §1 的代码线索全部核实，变更前（`6f4f54a`）行号：

| 现象 | 源码位置（变更前） | 结论 |
|---|---|---|
| 令牌 `undefined/""` → `return false` | `packages/dispatch-hub/lib/rpc.js:94`：`if (token === undefined \|\| token === "") return false;` | 确认：0.3.0 起 connection 不暴露 `authenticatedUrl`（rpc.js:85-97），改走 `getLaunchToken`，拿不到令牌就是普通值 `false`，不是异常 |
| `false` 被永久缓存 | `lib/rpc.js:117-125`：`credentialExchange = exchangeCredential().catch(...)`，只有 rejected（throw）才在 `.catch` 里置 `void 0`；resolve 为 `false` 的 promise 一直缓存 | 确认：`credentialReady()` 之后每次调用都拿回同一个 `false` |
| `warmCredential` 永不重试 `false` | `packages/dispatch-hub/index.js:581-585`：`credentialReady().catch(() => { if (attempt < 4) setTimeout(...2000) })`；`index.js:586`：`setTimeout(() => warmCredential(), 1500)` | 确认：`false` 不是异常，`.catch` 不触发，首次就是最后一次；且原重试上限 4 次、间隔 2s |
| `apply()` 起始删有效 cookie | `index.js:529-530`：注释「上一进程留下的凭据文件对新进程无效…启动即抹掉」+ `clearCredentialFile()` | 确认：桌面版宿主对该进程/插件重挂执行 `apply()` 时会删掉旧进程/同进程仍有效的 cookie，桥立刻 401 |

**桌面版为何拿到/拿不到 token（就现有证据给出可能因，均待真机验证 → `not_verified`）**

- 本机 dsh 与本机插件同版本（`@deepseek-ai/dsh 0.3.0-rc.4`、`dsh-dispatch-hub 1.0.0`），可读的宿主源码里
  `webserver/entry-url` 事件**唯一** listener 在 `dsh-host-authentication-token/lib/index.js:1250`
  （`ctx.on("webserver/entry-url", (baseUrl, entries) => entries.push({ url: auth.authenticatedUrl(baseUrl), … }))`），
  而 `authenticatedUrl(baseUrl)`（同文件 `:264-268`）总是返回带 `this.launchToken` 的 URL。
- 同版本宿主中 `dsh-web-app/lib/index.js:179` 与 `dsh-client-remote-connection/lib/index.js:2598` 都以
  `emit(webServer, "webserver/entry-url", baseUrl, entries)` 的同一形状触发该事件 —— 与插件的
  `index.js:553-561`（变更后 `launchTokenFromEntryUrl`）调用形状一致。也就是说：只要
  `dsh-host-authentication-token` 的 `apply` 已在本进程注册了 listener，任何时候同步 `ctx.emit` 都应拿得到 `?token=`。
- 因此桌面版拿不到 token 的**可能因**（按可能性排序，均从源码推断，未在 240 真机确认）：
  1. **桌面版 profile 未加载 `dsh-host-authentication-token`**（desktop 壳走 Electron 本地登录/配对路径，
     可能不装 host-auth 插件）→ 没有 entry-url listener → `entries` 为空 → `token === undefined`。
  2. **加载顺序 / 事件作用域**：插件 `apply()` 先于 auth 插件注册，或插件注入的 `ctx` 与 auth 插件所在
     cordis root 不同，`ctx.emit` 的 target 语义未广播到 auth listener → `entries` 为空。
  3. **令牌在首次 warm 时尚不可用**：本机 web 形态下 `dsh-web-app` 用 `printUrl || handoffBrowser` 时才主动 emit；
     桌面版壳若在主进程内仅「握在内存」不触发该事件（不影响 listener 常驻，但若 auth 插件的 token 实例
     在 apply 后才构造完成，则 1.5s 前后的首次 emit 可能为 `undefined`）。
- 本次修复后，只要上述 1 不成立（listener 存在），`apply()` 后 1.5s 起 8 次退避重试（~150s 窗口）能覆盖加载/就绪
  时序；若原因 1 成立（无 auth 插件），重试仍拿不到 token，但**新日志会明确打出 `no launch token`**，不再是静默卡死。
  这些点写入 `not_verified`，需主控在 240 真机验证（看新 `console.warn` 原因行 + cookie 文件是否出现）。

## 2. 文件改动摘要（白名单内 3 个文件）

| 文件 | 改动 |
|---|---|
| `packages/dispatch-hub/lib/rpc.js` | ① `credentialReady()`（`:218-233`）把 `exchangeCredential()` 的 `.catch` 换成 `.then(success, failure)`：`ready !== true` 时 `credentialExchange = void 0`（`:223`），throw 时仍重置并 rethrow（`:226-229`）；成功后 promise 保留，再次调用不重复换；② 新增 `warnExchangeFailure(reason)`（`:144-153`）：默认 `console.warn`、可经 `options.warn` 注入，同一 reason 60s 节流；`exchangeCredential()`（`:165-216`）在无令牌（`no launch token`/`no connection`，`:180-185`）、`fetch` reject（`fetch failed: ...`，`:195-197`）、非 3xx（`HTTP <status>`，`:199-201`）、无 Set-Cookie（`no session cookie`，`:206-208`）各打一行；③ `apiFetch` 401 重换分支（`:240-248`）增加 `clearCredentialFile()`（`:244`），删掉被拒的旧 cookie 文件；④ 新导出 `createCredentialWarmer(options)`（`:82-129`）：`warm(attempt)` 在 `ready === true` 时停，否则（`false`、`undefined`、reject）退避重试；`setTimeout/clearTimeout/maxRetries/baseDelayMs/maxDelayMs` 均可注入；`stop()` 取消挂起 timer 并停止调度；timer 若带 `.unref()` 则 unref；⑤ 文件头加一行 1.0.1 修复说明（保留原 `@author 小鱼2`）。 |
| `packages/dispatch-hub/index.js` | ① 删除 `apply()` 起始的无条件 `clearCredentialFile()`（原 `:529-530`），保留说明注释（`:528-530`）：不在 apply 时清旧 cookie，401 时由 rpc.js 清、新 cookie 落盘直接覆盖；import 去掉 `clearCredentialFile`、加 `createCredentialWarmer`（`:49`）；② 删除本地 `warmCredential()`（原 `:581-586`），改为 `createCredentialWarmer({ credentialReady })` → `setTimeout(warm, 1500)`（可 `unref`）+ `ctx.effect` 注册 disposer（`clearTimeout(warmStart)` + `credentialWarmer.stop()`）（`:575-589`）。`launchTokenFromEntryUrl()`（`:552-572`）与 `getLaunchToken` 接线（`:541`）原样未动；`/x/headless/health` 字面量、其它路由与模块未动。 |
| `packages/dispatch-hub/test/credential-retry.test.mjs`（新增） | node:test 4 条：① `getLaunchToken` 第 1 次 `undefined`、之后有效 token（`getConnection: () => ({})`，无 `authenticatedUrl`），真起本地 `/connect` server 返 302+`Set-Cookie` → 首次 `credentialReady()` 得 `false` 且未缓存、未打 `/connect`、日志含 `no launch token`；再次调用得 `true`、打 1 次 `/connect?…token=fake-launch-token`、临时 `DSH_HOME` 写下 `storages/dsh-dispatch-hub/cookie`（0600、内容匹配）；之后再次调用不再请求；② `connection.authenticatedUrl` 存在时走旧路径（断言 `getLaunchToken` 0 调用、`/connect?interactions=answer`、URL 带 token）；③ `createCredentialWarmer` 注入 timer：`false` 排下一次重试、第二次 `true` 后不再排；④ 临时 `DSH_HOME` 预写旧 cookie 文件后真跑 `apply(fakeCtx, Config)`，断言文件仍存在且内容不变（并 teardown disposers）。 |

**需求书 §3.3「启动不清有效 cookie」取舍（写入报告）**

- 选择：**apply() 时完全不删**旧 cookie 文件；只在 `apiFetch` 收到 401 重换（`credential.discard()`）时删
  （`rpc.js:244`），新凭据成功交换时 `persistCredential()`（`rpc.js:42-50,214`）覆盖写为 0600。
- 理由：桌面版/同进程重挂插件时，盘上 cookie 对当前进程仍有效，`apply()` 删它会让同机桥立即 401（现象）；
  跨进程重启后旧 cookie 即使无效，也会在桥/插件第一次 401 时被删或被新 cookie 覆盖。
- 代价（如实记录）：跨进程重启窗口（新进程尚未换到新 cookie 前），同机桥可能读到上一进程的旧 cookie 得到
  401 —— 与「没有 cookie」对桥的判定相同（都是无可用 web 实例），但不会造成「本可用的 cookie 被删」的损失；
  且新日志会给出 `no launch token` 等诊断。若主控偏好更激进策略（apply 时仅在文件 mtime 早于进程启动且
  无 401 记录时清），可在后续调整，本单按最保守默认（不删）落地。

**诊断日志量**：`warnExchangeFailure` 同一 reason 60s 内只打一行；warm 8 次重试里同 reason 最多 1–2 行；
桥 30s 探活若走 `credentialReady()`（实际走 `cancel` 路径才换），同 reason 也受 60s 节流。`credentialReady()`
的 `false` 不再缓存后，每次调用都会重新尝试并受节流限制，不会刷屏。

**契约核对**：cookie 路径 `$DSH_HOME/storages/dsh-dispatch-hub/cookie`（0600）不变（测试 ① 断言）；
`/x/headless/health` 响应字段未改（`transport.test.mjs` 键集合断言仍绿）；`authenticatedUrl` 存在分支行为不变
（测试 ② 断言）；未新增依赖（`package.json` 未改）；未改 profile/README/CHANGELOG/VERSION/其它 package/a2a-bridge。

## 3. 断言输出（判据 A）

### 3.1 新增测试文件单独跑 —— exit 0

```
$ cd packages/dispatch-hub && node --test test/credential-retry.test.mjs
✔ ① 启动令牌延迟就绪：首次 credentialReady 得 false 且不缓存，下一轮成功落盘 (29.31ms)
✔ ② connection.authenticatedUrl 存在：仍走旧路径，不取启动令牌 (8.07ms)
✔ ③ 预热循环：false 会重试、成功后不再试（注入 timer） (1.41ms)
✔ ④ apply() 启动不再清掉盘上已有的 cookie 文件 (5.85ms)
ℹ tests 4
ℹ pass 4
ℹ fail 0
```

### 3.2 全量判据命令（需求书 §4 判据 A / §6 commands.selftest 逐字）—— exit 0

```
$ cd packages/dispatch-hub && node --test test/
...
✔ test/transport.test.mjs (287.48ms)
ℹ tests 126
ℹ suites 0
ℹ pass 126
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1742.02376
EXIT=0
```

改动前基线（同一命令，改代码之前）：`tests 122 / pass 122 / fail 0`（既有 19 个测试文件，均绿）。
新增后 `126 - 122 = 4` 条新测，无既有测试回归。

## 4. 变异验证（判据 B，mutations_min 3）

每条：备份原文件 → 注入变异 → 跑 `cd packages/dispatch-hub && node --test test/credential-retry.test.mjs`
→ 恢复原文件 → 比对 sha256 → 再跑回绿（exit 0）。恢复后的 sha 与第 2 节文件 sha 一致（见 evidence `mutations[]`）。

| # | 变异（文件:点） | 红（实际输出 / exit） | 还原（sha256） | 绿（exit） |
|---|---|---|---|---|
| M1 | `lib/rpc.js` credentialReady() 删掉 `if (ready !== true) credentialExchange = void 0;` → 恢复「false 被缓存」 | `✖ ① 启动令牌延迟就绪：…` / `AssertionError: 令牌就绪后再次调用必须重换并成功` / `false !== true` (`test/credential-retry.test.mjs:91`) / **exit 1** | `05a20a101226029880eb91ecaafaf6c9f7a01094509a5dcd33f714c92a08cc7e`（变异版 `8cad8d88…`，sha 比对一致） | 4/4 pass **exit 0** |
| M2 | `lib/rpc.js` warmer：`if (stopped \|\| ready === true) return;` 改为 `if (stopped \|\| ready === false) return;` → 只有 catch 才重试 | `✖ ③ 预热循环：false 会重试、成功后不再试（注入 timer）` / `AssertionError: 首次 false 必须排下一次重试` (`test/credential-retry.test.mjs:150`) / **exit 1** | `05a20a101226029880eb91ecaafaf6c9f7a01094509a5dcd33f714c92a08cc7e`（变异版 `2315838c…`，sha 比对一致） | 4/4 pass **exit 0** |
| M3 | `index.js`：import 加回 `clearCredentialFile` 并在 `createCredentialState()` 后调用 `clearCredentialFile()` → 恢复无条件清 cookie | `✖ ④ apply() 启动不再清掉盘上已有的 cookie 文件` / `AssertionError: apply() 不得删除启动前已存在的 cookie 文件` (`test/credential-retry.test.mjs:219`) / **exit 1** | `e7c5a5a956820ba17b1d1645ca3b4160a0f2dd3e104d9cb811d008d3cfa41770`（变异版 `f4015d0f…`，sha 比对一致） | 4/4 pass **exit 0** |

还原后再次跑全量判据命令：`tests 126 / pass 126 / fail 0 / exit 0`（见 §3.2）。

## 5. 命令实际输出（节选）

```
$ cd /mnt/data/project/infra-ops/wt-plugcred
$ git status --short
 M packages/dispatch-hub/index.js
 M packages/dispatch-hub/lib/rpc.js
?? node_modules
?? packages/dispatch-hub/test/credential-retry.test.mjs

$ sha256sum packages/dispatch-hub/lib/rpc.js packages/dispatch-hub/index.js packages/dispatch-hub/test/credential-retry.test.mjs
05a20a101226029880eb91ecaafaf6c9f7a01094509a5dcd33f714c92a08cc7e  packages/dispatch-hub/lib/rpc.js
e7c5a5a956820ba17b1d1645ca3b4160a0f2dd3e104d9cb811d008d3cfa41770  packages/dispatch-hub/index.js
2aa862d3e97f897c8107a732e86ba5508bc1ab0e2623dd645d0ac7cca1630e7a  packages/dispatch-hub/test/credential-retry.test.mjs

$ cd packages/dispatch-hub && node --test test/
EXIT=0   → tests 126 / pass 126 / fail 0

$ cd packages/dispatch-hub && node --test test/credential-retry.test.mjs
EXIT=0   → tests 4 / pass 4 / fail 0
```

（`?? node_modules` 是工作树起点 `6f4f54a` 就存在的 untracked symlink，指向主仓
`/mnt/data/project/infra-ops/dsh-plugins/node_modules`；本单未创建、未修改、未删除。）

证据与完工信封：

- `evidence/wt-plugcred-dsh-plugcred-evidence.json`：`files[3]`（sha256 与磁盘一致）、`commands.selftest.cmd`
  逐字为 `cd packages/dispatch-hub && node --test test/`、`mutations[3]`（各含 `red`/`green`/`restored` 与
  sha 比对）、`checks[11]`（`[{id,name,pass}]`，第 11 条 `desktop-real-machine` 为 `false`，如实反映未真机）、
  `self_check` 非空（10 条）、`not_verified` 4 条。
- `evidence/wt-plugcred-dsh-plugcred-done.json`：含 `task/sessionId/author/turns_ended/git_status/main_file/
  main_sha256/report/deliverables/checks/mutations_count(=3)/not_verified`，`author: "小鱼"`。

## 6. 与本书不符之处

1. **需求书 §1「本机 Linux …该文件存在（284B）」未在本单复核**：本次未查真实 `$DSH_HOME` 的 cookie 文件状态
   （不属白名单、以免混淆真机数据），只以源码与测试代替。
2. **`git status --short` 出现 `?? node_modules`**：它不是白名单文件，但也不是本单产生的改动 —— 工作树创建时
   即有（起点 `6f4f54a`，指向主仓的 symlink；仓库 `.gitignore` 的 `node_modules/` 只匹配目录、不匹配 symlink）。
   本单未动它；判据 C 的「⊆ 白名单」按本单改动理解（3 个白名单文件）。
3. **需求书 §3.1「例如间隔 2s 最多 8 次」与「总窗口 ≥ 60s」不能同时满足**（2s×8=16s）。按字面取「带退避；
   总窗口 ≥ 60s」：2s 起翻倍、单次封顶 30s、最多 8 次重试 → 2+4+8+16+30×4 = **150s**。若主控要求固定 2s 间隔，
   需把次数上限提到 ≥30 次或改判据。
4. **需求书 §4「既有 17 个测试文件不得回归」**：实测工作树起点 `test/` 下已有 **19** 个测试文件（122 tests，
   全绿），不是 17；本次新增 1 个后 20 个文件、126 tests，全部绿，无回归。未改任何既有测试断言。
5. **需求书 §3.5「mock fetch 的 `/connect` 返回 302+Set-Cookie」**：用同机真实 `node:http` server 起 `/connect`
   返回 302+`Set-Cookie`（等价于 mock fetch，且与既有 `identity.test.mjs` ③ 同风格），未替换全局 `fetch`；
   断言的内容（302 收到 cookie、落盘、0600、原因日志）逐条覆盖。
6. **需求书 §6「done.json 字段」里列了 `author=turns_ended`（疑似笔误）**：按前两单格式拆成 `author: "小鱼"`
   与 `turns_ended: 1` 两个字段，并补齐了 `main_file`、`report`、`mutations_count`、`not_verified`。
7. **默认日志通道**：`createRpcClient` 未要求注入 logger，本实现额外支持可选 `options.warn`（默认
   `console.warn`），便于测试收集；调用方（`index.js`）未传，线上仍走 `console.warn`。
8. **未跑 `make packcheck` / 未做真机部署**：`package.json` 未改（无 files 变化），本单不部署；240 桌面版
   真机验证列 `not_verified`，由主控执行。
