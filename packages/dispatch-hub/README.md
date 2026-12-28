# dsh-dispatch-hub（派工枢纽）

> **1.0.0（breaking）**：原 `dsh-web-submit` 0.9.7 与 `dsh-approval-rt` 0.3.4 合并并更名为
> `dsh-dispatch-hub`。它是 dsh 宿主侧派工链的唯一服务插件：入站派工面（`/x/headless`）、
> 实例登记、A2A 与审批面、出站 `a2a_call`、会话事件外推、cancel+凭据。
>
> **迁移提示**：profile 依赖从 `path:/packages/web-submit` 改为 `path:/packages/dispatch-hub`，
> 并移除对 `dsh-approval-rt` 的依赖（审批面已并入本包）。旧包名 `dsh-web-submit` 不再发布。

让命令行驱动**正在运行的** `dsh web` 实例的 DeepSeek Harness 插件 —— 任务在 web 进程内执行,
因此 Web UI 实时可见(同一会话存储、同一事件流),权限/审批提示也会出现在 Web UI 里。

不需要另起 headless 进程,也不需要 webhook 串联:一个插件、一组 HTTP 端点(见下表)。

插件还自带 Web UI 半:侧边栏底部有带二次确认的「重启 DSH」按钮 —— 重启可在界面里完成。
(设置里的「headless 通道」选择行已在 0.7.0 删除:只剩 api 一条通道,单档选择器点了也不会
改变行为。)

> English documentation: [README.en.md](README.en.md)

## 给调用方的最短说明(插件 / AI / 脚本)

1. **任务要进 web 进程才在 UI 可见** —— 唯一的路是直接请求本插件的 HTTP 端点。
2. **裸 `dsh headless` 永远是独立进程**,UI 里看不到、没有侧栏与通知;**装了插件也不会改变这一点**
   —— 那个子命令由 dsh CLI 在插件加载之前就解析完了,插件无权介入。
3. **无人值守必须带 `permission`**(或在插件配置里设 `defaultPermission`),否则遇到审批会挂起等人点;
   判成败看事件流里 `turn/end` 的 `reason.kind`,不是提交时的 HTTP 200。
4. **只支持 dsh `>=0.4.0-rc.1 <0.5.0`**:范围外 dsh 会拒绝安装,运行期提交返回 `409`
   (`health` 里的 `compatible` 可直接判断)。

以下各节按「端点 → 安装 → 用法 → 配置」展开,细节都在里面。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/x/headless` | `{"task":"...","cwd":"...","preset":"coding","mode":"queue","permission":"danger-full-access","provider":"...","model":"...","reasoningEffort":"high"}` → `{"ok":true,"sessionId":"session-...","model":{"provider":"...","model":"...","reasoningEffort":"high"}}`;三个模型字段可选,不传即不指定模型 |
| `GET` | `/x/headless/status?sessionId=...` | 会话最新事件(非流式轮询) |
| `GET` | `/x/headless/events?sessionId=...` | SSE 实时事件流,`turn/end` 后结束 |
| `GET` | `/x/headless/health` | 插件状态、凭证模式、宿主版本(`dshVersion` / `supportedDsh` / `compatible`),以及重启托管方(`platform` / `restartMode` / `restartManaged`) |
| `GET` | `/x/headless/instances` | 本机所有 dispatch-hub 实例的登记表(`{ok,registry,heartbeatMs,count,live,instances[]}`)。端口可能由系统分配、重启后变化,调用方无法预先知道,故由插件自己登记;应答项带 `this:true` 表示就是当前这个进程,已死实例以 `live:false` 保留而不是过滤 |
| `GET` | `/x/headless/active` | 仍在本轮运行的会话(`{ok,count,active[]}`),重启前可用它确认没有任务在跑 |
| `POST` | `/x/headless/adopt` | `{"sessionId":"session-..."}`:把已存在但没进侧栏的会话按 `cwd` 补登记到对应 workspace |
| `POST` | `/x/headless/cancel` | `{"sessionId":"session-..."}`:中止该会话当前 turn。成功 `200 {ok:true,sessionId}`;缺 `sessionId` 回 `400 code=bad-request`;**通道层**失败回 `503`(`code=credential-unavailable` 本进程换不到 `/api` 凭据 / `code=endpoint-unavailable` 本套 dsh 没有该 RPC);宿主业务拒绝(如 `session/not-found`)回 `200 {ok:false,code,message}`。外部调用方(桥的 interrupt)因此不必自己持有 web 凭据 |
| `POST` | `/x/headless/restart` | 交给托管方重启(换通道/换插件版本用)。**有任务在跑时 `409` 拒绝;无托管方同样 `409`**。成功 `202`,body 带 `mode`(`systemd` / `desktop`)与 `portMayChange`:Linux 走 `process.exit(75)` 触发 `Restart=on-failure`;Windows 桌面版由分离的 PowerShell 助手整壳重启,端口会变 |
| `GET` | `/x/headless/history?sessionId=...&max=...` | 轮询器看到的**原始**记录(`{ok,sessionId,count,hasMore,maxTurn,turns[],records[]}`),每条只留 `type` / `seq` / `turn` / `step` / `reason`。`/status` 是映射后的投影,会丢掉字段;排障「turn 明明结束了但解析不出来」时用它。`max` 默认 400、上限 2000 |

Host 闸:只接受 dsh 部署接纳的 authority —— 回环(`127.0.0.1` / `localhost` / `[::1]`)、
dsh 监听绑定地址(`--host`)、或 `--trusted-host` 配置的 `trustedHosts`(运行时从 dsh 的
`connection` 服务读,不写死任何主机名);其余 `Host` 一律 403。反向代理保留浏览器原始
`Host`(如 nginx `proxy_set_header Host $http_host`)即可让远程会话正常访问 `/x` ——
否则 Web UI 每 5 秒的 `/x/headless/health` 探活会误报「dsh 离线」。
这里只做 Host 校验、不额外鉴权(面向本机 CLI 与 dsh 已认证的远程会话);插件内部调用 `/api` 所需的签名 Cookie 由插件自己换取,见下节。

## 与 harness 的通信方式

**本插件只走 api 通道**(进程内 `/api` 面 + 由启动令牌换来的签名 Cookie);
0.7.0 起删除了 gateway 通道,`transport` 配置项保留但被忽略。

| 通道 | 实现 |
|---|---|
| `api`(唯一) | 本进程 `/api` 面上带签名 Cookie 请求;401 时丢弃并重换一次 |

`GET /x/headless/health` 的 `transport` 字段恒为 `"api"`;`credential` 报当前凭证的真实状态
(`pending` = 本进程从未成功换取过,`session-cookie` = 成功换取过,或 401 重换成功)。

**为什么删掉 gateway**:那条路径依赖进程内的 `typertGateway` 与 `connection.browserPeer`,
失败时不切换、且从进程外无法复现与自测;而 api 通道 401 能自愈、从外部完全可复现。
这是无人值守的派工链路,**确定性与可观测性优先于一次 loopback 往返的延迟**。

**为什么 `transport` 配置项不删**:已有部署的 profile 里可能写着 `transport: gateway` /
`auto`,直接删字段有让老配置在 schemastery 校验期报错的风险。所以字段保留、接受任意字符串、
**完全忽略其值**,读到非 `api` 的值时打一条 warn(`transport "<value>" is ignored — this plugin
only speaks api since 0.7.0`),同一进程只打一次。`DSH_WEB_SUBMIT_TRANSPORT` 环境变量同样接受但
忽略,并触发同一条 warn。

### 一键重启(侧边栏按钮)

侧边栏底部有一个 **「重启 DSH」** 按钮(展开态显示文案 + 在线状态,收起态是圆形图标 + 角标圆点),
**连点两下(4 秒内)**才执行 —— 左下角容易误触,第一下只把按钮武装成红色的「确认重启?」
并让图标闪烁,4 秒内不再点就自动回落。确认后调 `POST /x/headless/restart`,
由**托管方**把进程拉回来,页面在 `health` 恢复后自动刷新。

**托管方按平台自动识别**(`health.restartMode`):

| 平台/场景 | `restartMode` | 重启怎么发生 | `portMayChange` |
|---|---|---|---|
| Linux + systemd 用户单元(`dsh-web.service` 等含 `dsh` 的单元) | `systemd` | 进程 `exit 75`,`Restart=on-failure` 拉起 | `false`,页面自动刷新 |
| Windows 桌面版(host 子进程,`ELECTRON_RUN_AS_NODE=1` + IPC) | `desktop` | 独立 PowerShell 助手**杀掉整个桌面壳再拉起**(助手经 `wscript` 无窗口启动,壳经 `rundll32` 拉起) | `true`,端口会变,页面不会自己回来 |
| 手工 `dsh web` / 被无关单元启动(如 agent shell 里的 `hermes-gateway.service`) | `none` | 端点 `409`,只能手动重启 | — |

- **为什么桌面版要整壳重启**:桌面版把 web 服务跑在 host 子进程里,壳对它是「崩溃监控」语义 ——
  host 非零退出会弹「启动失败」对话框(选项:退出/重启/禁用第三方插件),**不会自动复活**。
  所以端点注册一个**一次性计划任务**,以**本进程自身的交互账户**运行助手:按
  `ExecutablePath == 本进程 execPath` 精确匹配杀进程、等干净、再拉起壳,最后自删该计划任务。
- **助手与壳各用一级"不带控制台"的宿主**:任务动作是 `wscript.exe` 跑一个一次性启动器(GUI 子系统),
  它用 `conhost.exe --headless` 起 PowerShell 助手 —— 助手因此有一个**没有窗口**的控制台;
  助手再经 `rundll32.exe` 的 `ShellExec_RunDLL` 拉起壳。
  两级宿主都是 GUI 子系统进程、自己不带控制台,所以整条链上没有控制台窗口,壳也不会挂在助手的控制台上。
  只给 powershell 加 `-WindowStyle Hidden` 不够:它是控制台程序,控制台窗口先被创建再隐藏,冷启动时会闪一下(实测 3 次里 1 次)。
  **直连 `powershell.exe`(或更早的 `.cmd` 包装)不行**:任务是交互账户下的,执行控制台程序必然分配
  控制台窗口 —— Windows 11 的默认终端还会为它开一个可见窗口;壳一旦挂上去,那个窗口就一直不消失,
  关掉它连壳一起被杀(0.9.0 实测现象)。
- **普通 `spawn` 两条路都不通**:`detached + stdio:"ignore"` 下 Windows PowerShell 5.1 拿到无效
  stdio 句柄,脚本根本不执行(只有落盘的 ps1、没有日志);换成真实文件句柄或 `cmd /c start` 能跑,
  但壳一退出就连坐死 —— 壳把所有后代关进同一个 Job Object。**Task Scheduler 的进程在 Job 之外**,
  这是唯一活路。
- **计划任务必须注册给交互桌面账户**,且这个账户取自**本进程自身** `WindowsIdentity`,不是配置项。
  注册给非交互账户(例如 SSH 会话账户)会「注册成功但永不启动」。
- **`systemd` 的识别带白名单**:cgroup 里的单元名必须含 `dsh`。只被别的服务"启动"不算托管 ——
  那个单元不会重启它,误判成 `systemd` 就会把进程杀掉不回来。
- **圆点每 5 秒探一次 `health`**:绿 = 在线,红 = 离线(重启过程中会短暂变红)。
- **有任务在跑时拒绝**:host 先查 `session.list` 的 running 会话,`count > 0` 一律 `409`,
  不会为了换插件版本杀掉正在跑的任务。
- **设置页不再有通道行**:0.7.0 删了「headless 通道」选择行(只剩 api 一条通道),
  重启入口只剩侧边栏底部这一个。
- **桌面版首次试跑**:带 `DSH_WEB_SUBMIT_RESTART_DRYRUN=1` 启动 dsh,端点只落盘助手脚本与启动器
  (`.ps1` + `.vbs`)并回 `202 {dryRun:true}`(不杀不拉、不注册任务),确认
  `restartMode=desktop` 与脚本内容无误后再去掉该变量。
- **助手日志能看出卡在哪一步**:注册任务 / 启动任务由端点应答里的 `detail` 给出;杀进程
  (`found=` / `stop <pid>` / `left=`)、拉起壳(`launch-host` / `relaunched` 或 `relaunch-fail`)、
  清理(`script-removed` / `task-removed`)落在 `helper.logPath` 指向的日志里。

### `api` 通道的凭证细节

外部 CLI 做不到的事:用进程自己的启动令牌换取 `/api` 凭证。

- **dsh >= 0.3.0**:`/api` 只认 version-2 cookie(`GET /connect?interactions=answer&token=<启动令牌>`),
  而启动令牌只在进程内。插件从 `webserver/entry-url` 事件取它(harness 打印登录 URL 的同一条路),
  换到 cookie 后每个 `/api` 请求都带上;401 会丢弃并自动重换一次。
- **dsh 0.2.x**:插件向 `connection` 服务索取 `authenticatedUrl` 换 cookie;更早的回环开放版直接裸请求。

**换到的 cookie 会落盘给同机桥**:写进 `$DSH_HOME/storages/dsh-dispatch-hub/cookie`(文件 0600、
目录 0700)。`a2a-bridge` 是独立进程,拿不到进程内令牌(Windows 桌面版更没有 journalctl),只能按
同一 `DSH_HOME` 读这个文件;写失败不影响本进程投递。进程启动先抹掉旧文件(上一进程的 cookie 对
新进程无效),1.5 秒后预热一次凭据并落盘 —— 桌面版因此不必等「有人投递」才有凭据。

`health.credential` 报的是**当前真实状态**:本进程从未成功换取过才是 `pending`;
一旦换到签名 Cookie(含 401 后重换成功)就翻成 `session-cookie` 并保持到进程结束。
换凭证期间(401 后丢弃旧 Cookie 的那一瞬)不会回退成 `pending`。

**RPC 契约**:旧版注册点号端点(`session.create`),参数直接放在 payload 顶层;当前版本注册 typert 拼写(`session/create`),
参数包在 `args.request` 里,历史读取改用 `session.page`(需要 `address` 与日志切点 `throughSeq`)。
插件会逐层探测并记住该 harness 实际使用的拼写与信封,两代都能工作。

## 支持的 dsh 版本

**支持范围:`>=0.4.0-rc.1 <0.5.0`**(1.1.1 起；实测 `0.4.0-rc.1`)。范围外两层拦截:

1. **安装/启动期,由 dsh 自己把关**:`package.json` 的顶层 `engines.dsh` 会被 dsh 的 plugin loader
   评估,不满足时拒绝安装/启动,并提示用 `dsh plugin allow-version` 做「精确版本」豁免。
   `peerDependencies` 同步声明同一范围。
2. **运行期,插件自查**:`apply()` 推导宿主版本(`DSH_VERSION` 环境变量优先,其次从
   `process.argv[1]` 的真实路径向上找 `@deepseek-ai/dsh/package.json`,最后试一次 import 解析);
   超出范围时 `POST /x/headless` 直接返回 `409`(body 带 `dshVersion`、`supportedDsh`),
   除非插件配置 `allowUnsupportedDsh: true`。**探测不到版本时按「未知」处理:只上报、不拦截。**

| dsh 版本 | `/api` 鉴权 | 端点与参数 | 状态 |
|---|---|---|---|
| `0.2.1-alpha.4` / `0.2.1-rc.2` | 必须带签名 Cookie,插件用进程内启动令牌自动换取 | typert 端点 `session/create`、`session/prompt`;参数包在 `args.request`;历史读取走 `session.page`(`address` + `throughSeq`) | 已端到端实测 |
| `0.2.2-rc.1` | 同上(0.7.0 起一律 api,`health` 恒报 `transport: api`) | 同上;`POST /x/headless` 带 `provider`/`model`/`reasoningEffort` 的 `selectModel` 路径已实测,提交后 `cordis.patch.yml` 既有 `agent-default-model` 不被改写 | 已端到端实测(2026-11-05) |
| `0.2.2-rc.3` | 同上 | 同上;新发现:内核把 `session.page` 超 `throughSeq` 的错误文案改成 `session history cut N exceeds <cursor>`(旧文案 `past cursor N` 已废),v0.2.11 起双正则兼容 | 已端到端实测(2026-11-18) |
| `0.2.2-rc.4` | 同上(`health.dshVersion=0.2.2-rc.4`) | 同上;事件流末尾新增 `session/title`,status 摘要类消费者需自处理事件顺序(本仓 status 子命令已修) | 已端到端实测(2026-11-18) |
| `< 0.2.1-alpha.4` | `/api` 在回环上开放,插件跳过换取直接请求 | 点号端点 `session.create`、`session.prompt`;参数放 payload 顶层;历史走 `session.history` | **不在支持范围**:代码里保留探测分支,但 manifest 会让 dsh 拒绝安装 |
| `0.3.0-rc.1` | `/api` 只认 version-2 cookie,插件从 `webserver/entry-url` 事件取启动令牌换取,并把 cookie 落盘给同机桥 | 端点与参数同 0.2.x(`session/create` + `args.request`);`/x/headless` 全组端点(health/投递/status)都要带 cookie | 已端到端实测(2026-12-13) |
| `0.4.0-rc.1` | 同上(version-2 cookie) | 历史读取改走 `session/events`(`address` + `throughSeq` + `maxMessages`),`session.page` 已移除;其余端点与参数同 0.3.x | 已端到端实测(2026-12-27),上限放宽到 `<0.5.0` |

`GET /x/headless/health` 直接回 `transport`、`dshVersion`、`supportedDsh`、`compatible`
(`compatible: null` 表示版本未知)。

Node `>=22.19`。插件自身的 npm 依赖只有
`@deepseek-ai/schemastery`;`@deepseek-ai/dsh` 是宿主提供的 peer,已标记 `optional`,
避免安装时被 pnpm 连带拉下整个 dsh 依赖树。
插件不写死某一代契约:首次调用时按 404 与信封报错逐层探测(端点拼写 / `args` 包装 / `request` 包装),
成功一次后缓存复用,因此新老两代 harness 都能工作。

## 安装

只需装插件:它提供全部 HTTP 端点。
`dsh plugin` 只装插件 —— 它不会、也无法把任何东西注册成 `dsh` 命令
(`dsh plugin` 本质是把参数转发给 profile 目录里的 pnpm,没有 postinstall 钩子可挂,也不该改用户的 PATH)。

> **v0.6.11 起不再提供命令行 shim。** 早先 `examples/` 下有一套把 `dsh headless "任务"`
> 转成 `POST /x/headless` 的包装脚本(`.sh` / `.py` / `.go` 三实现 + 契约探针),已随
> 自研 shim 整体退役 —— 官方 `dsh --profile headless --json` 已覆盖同等能力且支持取消。
> 需要命令行形式时直接用官方 CLI,或照下面 A/B 两节的 HTTP 写法自己包一层。

### 1. 装插件(必需)

本仓是多包 monorepo,用 pnpm 的 `#path:` 子目录语法只取这一个包（旧版用的是
`path:/packages/web-submit` 并另装 `approval-rt`；1.0.0 起合并为一个包，请替换为下行）：

```bash
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/dispatch-hub'
```

或先克隆本仓,再用**绝对路径**安装 —— `dsh plugin` 的 pnpm 在 profile 目录(`$DSH_HOME/profiles/web`)下运行,
`file:` 写相对路径会被解析到 profile 目录里,而不是你当前所在的 shell 目录:

```bash
git clone https://github.com/ccwssy/dsh-plugins.git
dsh plugin --profile web add "file:$PWD/dsh-plugins/packages/dispatch-hub"
```

Windows:`dsh plugin --profile web add file:C:/path/to/dsh-plugins/packages/dispatch-hub`(换成克隆后的绝对路径)。

`dsh plugin add` 会自动应用 bundle patch 规则(`cordis.patch.yml`),无需手工修改宿主 profile。
重启 `dsh web` 后生效。

验证:

```bash
curl -s http://127.0.0.1:3080/x/headless/health
# {"ok":true,"plugin":"dsh-dispatch-hub","routePrefix":"/x","port":3080,"credential":"session-cookie"}
```

## profile 迁移脚本（`migrate-profile.mjs`）

从旧 `dsh-web-submit` + `dsh-approval-rt` 形态迁到 `dsh-dispatch-hub`：改 profile 的
`package.json`（`dependencies` 与 `dsh.profile.bundles`）与 `cordis.patch.yml`
（`- id: dsh-web-submit` 改名 ＋ `approval:` / `eventPush:` 合并；旧 `dsh-approval-rt` 块删除）。
**只改这些 profile 文件**：不动 `node_modules/`、`.plugin-manager/`，不调 `pnpm`，不重启宿主。
默认 `--dry-run`（不写任何文件），加 `--apply` 才落盘。
```bash
# 1) 先看计划（不写任何文件）
node packages/dispatch-hub/scripts/migrate-profile.mjs --profile "$DSH_HOME/profiles/web" --dry-run

# 2) 确认后落盘（事件外推 token 放文件里最省事；不给 token → eventPush.enabled:false + warning）
node packages/dispatch-hub/scripts/migrate-profile.mjs --profile "$DSH_HOME/profiles/web" --apply \
  --event-token-file <token 文件> --event-url http://127.0.0.1:9902/internal/event
```
- `--apply` 写盘前先把三份文件各备一份在同目录：`package.json.bak-dispatch-hub-<yyyyMMddTHHmmss>`、
  `cordis.patch.yml.bak-dispatch-hub-<…>`、`pnpm-lock.yaml.bak-dispatch-hub-<…>`（文件存在才备；同名已存在自动追加 `-1`、`-2`）。
- 幂等：对已迁移的 profile 再跑一次 → `changed:[]`、文件字节不变、不新增备份。
- `--hub-ref <ref>` / `--hub-version <x.y.z>` 覆盖写进 `dependencies` 的 ref（默认
  `github:ccwssy/dsh-plugins#dsh-dispatch-hub@1.0.0&path:/packages/dispatch-hub`）。
- `--json` 时 stdout 只有一行 `{ok, changed, warnings, backupDir, error}`；token 不出现在输出与 warnings 里。
- 退出码：0 成功；1 为 usage 或文件非法（如 profile 缺 `package.json`）。
- **脚本不替你装依赖、也不重启宿主**：跑完自己在该 profile 里 `pnpm install`，再重启面板（`dsh web` / 桌面壳）才生效。
- 若 profile 缺 `cordis.patch.yml`：仍迁移 `package.json`，并在 `warnings` 记一笔。
- 若 `cordis.patch.yml` 里找不到 `dsh-web-submit`/`dsh-dispatch-hub` 条目：跳过配置合并并在 `warnings` 注记。

## 实际使用(端到端)

按「是否需要盯进度」分三种用法。示例统一用 `BASE=http://127.0.0.1:3080`。

### A. 交互式:边跑边看

```bash
BASE=http://127.0.0.1:3080

# 1) 提交,拿会话号
SID=$(curl -s -X POST $BASE/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"总结 README 并给出改进建议","cwd":"/path/to/repo","preset":"coding"}' \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["sessionId"])')

# 2) 跟流(SSE;turn/end 后自动结束)
curl -sN "$BASE/x/headless/events?sessionId=$SID"

# 3) 随时查状态(非流式)
curl -s "$BASE/x/headless/status?sessionId=$SID"
```

也可以什么都不跟:任务提交后**打开 Web UI**,该会话就在侧栏对应 workspace 下,
实时流与思考计时和你手工输入的任务完全一样。
示例里的 `preset` 填你 profile 里实际配置的预设名,省略则用 profile 默认预设;
`cwd` 是任务的工作目录(也是沙箱写边界)。

### 指定模型(可选)

提交时可以带上 `provider` / `model` / `reasoningEffort`,任务就在该模型下运行:

| 字段 | 类型 | 含义 |
|---|---|---|
| `provider` | string | 供应商 id |
| `model` | string | 模型 id |
| `reasoningEffort` | string | 可选,如 `off` / `low` / `medium` / `high` / `max`;不传则由 harness 按模型自己的默认档位解析 |

只做类型校验(非空字符串),不维护模型白名单:名字不存在时由 harness 拒绝,并把它的报错原样带回来。
三个字段**任一存在**就要同时给 `provider` 与 `model`(只给 `reasoningEffort` 返回 `400`)。

```bash
# 在指定模型下跑这个任务
curl -s -X POST http://127.0.0.1:3080/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"总结 README 并给出改进建议","cwd":"/path/to/repo","permission":"danger-full-access",
       "provider":"your-provider","model":"your/model-id","reasoningEffort":"high"}'
# → {"ok":true,"sessionId":"session-...","agentPreset":null,"permission":"danger-full-access",
#    "model":{"provider":"your-provider","model":"your/model-id","reasoningEffort":"high"}}
```

响应里的 `model` 是实际生效的归一化选择(取自 harness 的返回值;返回值结构不符时回退请求值);
**未指定时为 `null`**。模型选择失败时返回 `500`,body 带 `error`(内含 harness 的 message)、
`sessionId` 与 `cleanup`,此时会话已建但**没有**派发任务:该 harness 没有删除/移除会话的 RPC,
所以会话会留在 Web UI 里,需要手工删掉。

> **副作用(harness 既有行为)**:指定模型时会同时**更新默认模型选择**——harness 的
> `session.selectModel` 会把这次选择写成全局默认,因此之后再提交不带模型字段的任务,也会用这次选的模型。
> **不传这三个字段 = 完全不调用它 = 零副作用**,现有调用方的行为与响应里的 `model: null` 之外的一切都不变。

### B. 无人值守:脚本 / CI

**关键**:提交时带 `permission`(或在插件配置里设 `defaultPermission`,见下节)。
否则遇到需要审批的操作会挂起等人点,而不是自动放行。

```bash
#!/usr/bin/env bash
# 无人值守提交 → 等待 → 判成败。退出码:0=完成,1=失败/被中止
set -euo pipefail
BASE=${DSH_WEB_SUBMIT_URL:-http://127.0.0.1:3080}
TASK=${1:?用法: run-task.sh "任务文本" [cwd]}
CWD=${2:-$PWD}

BODY=$(python3 -c 'import json,sys; print(json.dumps({"task":sys.argv[1],"cwd":sys.argv[2],"permission":"danger-full-access"}))' "$TASK" "$CWD")
SID=$(curl -s -X POST "$BASE/x/headless" -H 'content-type: application/json' -d "$BODY" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("sessionId","") if d.get("ok") else "")')
[ -n "$SID" ] || { echo "提交被拒" >&2; exit 1; }
echo "sessionId=$SID" >&2

while :; do
  REASON=$(curl -s "$BASE/x/headless/status?sessionId=$SID" | python3 -c '
import json,sys
ev=(json.load(sys.stdin).get("events") or [])
for e in reversed(ev):
    if e.get("type")=="turn/end":
        print(((e.get("data") or {}).get("reason") or {}).get("kind","")); break
')
  case "$REASON" in
    "") sleep 2 ;;
    completed) echo "完成 ✓"; break ;;
    *) echo "结束: $REASON" >&2; exit 1 ;;
  esac
done
```

### 取任务结果

任务产出的**最终文本**在 `assistant/message` 事件里(取最后一条):

```bash
curl -s "$BASE/x/headless/status?sessionId=$SID" | python3 -c '
import json,sys
ev=(json.load(sys.stdin).get("events") or [])
texts=[]
for e in ev:
    if e.get("type")!="assistant/message": continue
    m=(e.get("data") or {}).get("message") or {}
    t="".join(p.get("text","") for p in (m.get("content") or []) if p.get("type")=="text")
    if t.strip(): texts.append(t.strip())
print(texts[-1] if texts else "")'
```

判成败**看 `turn/end` 的 `reason.kind`**(`completed` 为正常;`aborted` / `failed` 为异常)——
不要只看提交时返回的 HTTP 200(那只说明任务被接受了)。

### 排障自查

| 想确认 | 怎么看 |
|---|---|
| 任务真的走了插件? | 会话应出现在 Web UI 侧栏对应 workspace 下;落到"未分组"说明走的是裸 `dsh headless` CLI(独立进程) |
| 插件是否加载、凭证模式 | `GET /x/headless/health` → `credential: session-cookie`(首次成功调用后) |
| 有没有弹审批 / 挂起 | 会话事件流里 `approval` 出现次数应为 0(带 `permission` 时) |
| 点了重启按钮没用 / 提示不受托管 | `GET /x/headless/health` 先看 **`restartMode`**:`systemd` = 单元重启,`desktop` = Windows 桌面版整壳重启(端口会变),`none` = 没有托管方,端点 `409`,只能手动;是任务在跑时也会 `409`,先看 `/active` 的 `count` |
| 现在有没有任务在跑 | `GET /x/headless/active` → `{ok,count,active[]}`(重启 `dsh web` 前先确认 count=0) |

## 权限预设与无人值守(`permission`)

`permission` 是**每个新会话**在 `session/prompt` 之前套用的权限预设名,任务从第一步起就在该预设下运行:

| `permission` | 沙箱模式 | 审批策略 | 效果 |
|---|---|---|---|
| 省略 | 跟随 profile 默认(`workspace-write` + `ask`) | 需要审批的操作弹 Web UI 审批卡 | 没人点就挂起,浏览器没连时为 `unavailable` 直接失败 |
| `workspace-write` | `workspace-write` | `ask` | 同上,显式版 |
| `danger-full-access` | `danger-full-access` | `never` | 不发任何审批请求:写沙箱外路径直接成功;沙箱外写入不再要求升级 |

```bash
# 无人值守:不会向 Web UI 发任何审批请求
curl -s -X POST http://127.0.0.1:3080/x/headless \
  -H 'content-type: application/json' \
  -d '{"task":"跑一遍测试并汇报结果","cwd":"/path/to/repo","permission":"danger-full-access"}'
```

验证(新会话开头的三个事件):

```bash
zstdcat ~/.dsh/sessions/<workspace>/<sessionId>/session.v4.jsonl*.zstd |
  grep -E '"type":"(permission/preset|sandbox/mode|approval/policy)"' | head -6
# permission/preset {"preset":"danger-full-access"}
# sandbox/mode      {"mode":"danger-full-access"}
# approval/policy   {"policy":"never"}
```

预设名必须是 profile 里 `@deepseek-ai/dsh-permission-presets` 配置的键;名字不存在时端点返回
`500 cannot apply permission preset '<name>'`,任务不会被提交。

**注意**:`danger-full-access` 同时关掉该会话(及其派生子代理)的文件沙箱边界。若只需要"不弹审批"
而想保住沙箱,应改用别的办法(例如把任务产物放在会话工作区内),而不是这个预设。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `routePrefix` | `/x` | 所有端点的路由前缀 |
| `maxBodyBytes` | `1048576` | 请求体上限 |
| `pollIntervalMs` | `1500` | SSE 背后的轮询间隔 |
| `defaultPermission` | `""`(不套用) | 提交的会话默认套用的权限预设名;请求体带 `permission` 时以请求体为准 |
| `allowUnsupportedDsh` | `false` | 宿主 dsh 超出支持范围时仍允许提交(默认拒绝,`409`);环境变量 `DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED=1` 等价 |
| `transport` | `"auto"` | **废弃项,0.7.0 起被忽略**。字段保留只为老 profile(`transport: gateway` / `auto`)能通过 schemastery 校验:接受任意字符串、不改行为,非 `api` 时打一条 warn(同进程只打一次)。环境变量 `DSH_WEB_SUBMIT_TRANSPORT` 同样接受但忽略 |
| `a2aListenHost` | `"0.0.0.0"` | 独立 A2A 监听地址 |
| `a2aListenPort` | `19912` | 独立 A2A 监听端口;`0` = 关闭独立监听(同时 `/approvals` 前缀也不存在) |
| `a2aToken` | `""` | 独立监听的 Bearer token;空则读 `DSH_A2A_TOKEN`。**两者都为空则不启动监听**;这套 token 同时管 `/a2a` 与 `/approvals` |
| `a2aPeers` | `{}` | `a2a_call` 的对端表:`{ name: { url, token?, tokenFile? } }` |
| `a2aPeerTimeoutMs` | `600000` | 单次对端调用超时(毫秒) |
| `approval.enabled` | `true` | 审批回传开关；`false` = 不接管 `approval/request`（宿主行为不变） |
| `approval.serviceName` | `"webSubmitApprovals"` | 注册给其它插件的 cordis 服务名（沿用旧名，兼容消费方） |
| `approval.timeoutMs` | `120000` | 待决审批超时兜底：到点判 `rejected`（`decidedBy=timeout`） |
| `approval.retentionMs` | `600000` | 终态记录保留时长（区分「过期回填」与「未知请求」） |
| `approval.notifyUrl` | `""` | 新待决时的通知地址（只推不批、绝不自动放行；失败不阻塞） |
| `approval.notifyToken` | `""` | `notifyUrl` 的 Bearer 凭据（只进 Authorization 头，不写日志） |
| `approval.notifyTimeoutMs` | `5000` | 单次通知超时（毫秒） |
| `eventPush.enabled` | `true` | 会话事件外推开关；缺 url/token 时静默关闭并 warn 一次 |
| `eventPush.url` | `"http://127.0.0.1:9902/internal/event"` | 桥的事件接收端点 |
| `eventPush.token` | `""` | 外推 Bearer 凭据；空则读约定环境变量 `DSH_EVENT_PUSH_TOKEN`（不得写死） |
| `eventPush.maxResultChars` | `32768` | `turn/end` 附带正文的字符上限；超出按字符截断并在末尾标注「（已截断，原 N 字符）」 |
| `eventPush.maxResultSessions` | `256` | 会话正文缓冲的会话表上限（有界，超限淘汰最旧；`turn/end` 后释放） |

## 独立 A2A 监听 + `a2a_call` 工具

宿主的 `ctx.webServer` 只绑 loopback(`dsh web --host` 也只接受单个具体地址),
所以跨机 A2A **不能**借道 Web UI 的端口。v0.5.0 起插件自己开一个只跑 A2A
的监听,并在 agent 侧注册一个工具,替代 `ask-peer.sh` / `ask-peer.py` 这类外壳脚本。

### 独立监听

这个监听上**最多两个前缀**：`/a2a`（JSON-RPC）与 `/approvals`（审批回传）。
其余路径一律 404 —— `/`、`/x/*`、Web UI 都不在这个端口上。

`/approvals` 由本插件自己承担（1.0.0 起原 `dsh-approval-rt` 的审批回传并入 hub）：
`apply()` 注册 cordis 服务 `webSubmitApprovals`（可用 `approval.serviceName` 覆盖）并把
待决登记表挂到 `/approvals` 前缀上，复用**同一份** Bearer 校验与伪造闸。
独立监听没起来（`a2aListenPort=0` 或 token 为空）时完全不接管 `approval/request`，
`/approvals/*` 全 404（行为与未启用一致）。

```bash
# 健康检查（不需要 token：这是存活探针，只回 listen 地址与版本，不含会话数据）
curl -s http://127.0.0.1:19912/a2a/health
# {"ok":true,"plugin":"dsh-dispatch-hub","listen":{"host":"0.0.0.0","port":19912},"prefix":"/a2a","version":"1.0.0"}

# 消息（要带 token）
curl -s -X POST http://127.0.0.1:19912/a2a \
  -H 'Authorization: Bearer <token>' \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"role":"ROLE_USER","parts":[{"text":"只回 收到"}]}}}'
```

要点:

- **只暴露 A2A 前缀。** 同端口访问 `/`、`/x/headless/health` 一律 `404` ——
  Web UI 不随 A2A 一起暴露到局域网。这条与是否带 token 无关：前缀外的路径
  根本不在路由表里。
- **鉴权是 Bearer token,不是 Host 头。** `/a2a` 这个 JSON-RPC 端点无 token /
  错 token 一律 `401 {"ok":false,"error":"unauthorized"}`。因为 token 已承担
  访问控制,该监听内部把 `a2a.js` 的 `isTrustedHost` 换成恒真(源文件未改动),
  否则跨机请求会在 `a2a.js` 里被判 `403`。
- **`/a2a/health` 不需要 token。** 它是存活探针：监控要先能问「监听还活着吗」，
  而答案只有 `{ok, plugin, listen, prefix, version}`——没有 sessionId、没有
  任务数、没有消息正文。端口本身可不可达早已由 TCP 握手公开,给探针加锁挡不住
  任何东西,只会让唯一一个文档化的健康检查不可用。
- **没有 token 就不启动。** 端口对 LAN 可达,接受任意请求比不监听更糟,所以
  插件在这种情况下 fail closed,只打印一条 warn。
- **失败不影响 `/x`。** 端口被占用、token 缺失等只产生一条 `console.warn`,
  Web UI 与 `/x` 面照常服务。端口被占用时请改 `a2aListenPort`,不要换成一个
  "今天恰好空闲"的号写死。
- **Windows 防火墙**需要放行该端口,这一步要管理员权限,由用户执行:
  ```powershell
  New-NetFirewallRule -DisplayName 'dsh A2A' -Direction Inbound -Protocol TCP -LocalPort 19912 -Action Allow
  ```

### `a2a_call` 工具

在 dsh 会话里直接调用,不需要 shell:

```jsonc
// 参数
{ "peer": "miao", "message": "看一下这个构建失败", "contextId": "<可选>", "cwd": "<可选>" }
// 返回
{ "text": "<对端正文>", "state": "TASK_STATE_COMPLETED", "taskId": "task-…", "contextId": "ctx-…" }
```

对端表由配置驱动(`a2aPeers`),改配置即可增删,不再有脚本里的硬编码 token;
`tokenFile` 允许把 token 放在仓库外,每次调用现读,轮换后无需重载插件。同
`contextId` 的多次调用在对端是同一段对话。

工具从 `ctx.get("tools")` 取注册表,因此**没有**改动本插件的 `inject`;宿主
没有工具注册表时只告警,`/x` 与 A2A 面不受影响。

## 按请求指定 Agent 预设(`agentPreset`)

A2A 派来的每一条任务都可以指定跑在哪个 agent preset 上,因此同一个对端既能
收到「青羽」身份的活,也能收到普通身份的活,不必为此改配置文件或重启。

三个来源,由具体到宽泛:

| 位置 | 用途 |
|---|---|
| `params.agentPreset` | JSON-RPC 字段,调用方首选 |
| `message.metadata.agentPreset` | A2A 原生位置,标准 A2A 客户端只认这个 |
| 配置 `a2aAgentPreset` | 部署级默认;留空 = 交给 harness 自己的 registry 默认 |

```jsonc
// message/send
{ "jsonrpc": "2.0", "id": "1", "method": "message/send",
  "params": {
    "contextId": "ctx-xxx",
    "agentPreset": "qingyu",          // ← 按请求选预设
    "message": { "role": "user", "parts": [{ "kind": "text", "text": "改一下这个 bug" }] }
  } }
```

显式传 `""` 表示「这一条用 harness 默认」,可以抵掉部署级 `a2aAgentPreset`。

任务状态的 `status.agentPreset` 报的是**实际生效**的预设,不是请求值。当两者
不一致时(`status.requestedAgentPreset` 出现),原因只有一个:**复用了已有会话**。
harness 不允许给已经开过 turn 的会话重新 compose,所以复用会话永远沿用它的
原预设——想让新预设生效,换一个 `contextId` 开新会话。

预设 id 只接受 `[A-Za-z0-9._-]`,非法值在创建会话之前就返回 `-32602`。

> 这条通路只对**处在 Web 宿主里的会话**有效。headless 一次性 CLI(`dsh --profile
> headless`)的 `run()` 不 compose 预设,也没有传预设的命令行参数;那条路径上
> 预设由 profile 的 `agent-preset-registry` 默认值决定。

## 审批回传（`/approvals`）与会话事件外推（`eventPush`）

**审批回传**挂在独立监听（默认 19912）的 `/approvals` 前缀下，鉴权与伪造闸复用 `/a2a` 那一份：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/approvals` | `{ok, pending[], pendingCount, retained[], retainedCount, stats}`；`retained` 带 `sessionId/callId/decidedBy/settledAt/outcome/toolName` |
| `POST` | `/approvals/decide` | `{id, outcome, decidedBy?}`；`outcome` 只准 `allowed-once` / `rejected`；已收尾回填 `409` |

- 超时兜底：`approval.timeoutMs` 到点判 `rejected`（`decidedBy=timeout`）；`approval.retentionMs` 到期清理 `retained`。
- `approval.notifyUrl` 非空时，新挂起会 POST 通知（Bearer 取 `approval.notifyToken`）；**只推不批，绝不自动放行**，失败不阻塞会话，日志不打印 token。

**会话事件外推**：hub 订阅宿主 `session/event` 总线，覆盖 `turn/end`（`data.reason.kind` 原样带出）、
`session/end-seed`、`approval/asked`、`approval/decided`、`step/end`，逐条 POST 到 `eventPush.url`：

```json
{ "event": "<事件名>", "sessionId": "<sid>", "contextId": "<ctx 可空>", "seq": 7,
  "at": "<ISO 可空>", "data": { "...": "..." } }
```

- `turn/end` 的 `data` 保留原字段（`turn`/`reason`）并新增 `resultText`（字符串，本轮纯 text 块拼接）
  与 `resultTurn`（整数，取自那次累计的 turn）；没有可用正文时不加这两个字段（旧桥忽略新字段）。
- 正文来源：hub 内部记录每个会话最近一条 `assistant/message` 的 `content[].type=="text"` 文本
  （**排除 reasoning 块**），按 `(turn, step)` 取最大（同 turn 取 step 最大，跨 turn 取 turn 最大）。
  `assistant/message` 本身**不外推**，只进本地正文缓冲；缓冲有界（`eventPush.maxResultSessions`），
  超限淘汰最旧，`turn/end` 发完/淘汰/`close()` 均释放。
- 超长截断：正文超 `eventPush.maxResultChars` 按字符截断（不切碎 UTF-16 代理对），末尾标注
  「（已截断，原 N 字符）」。
- 带 `Authorization: Bearer <token>`（`eventPush.token` 或 `DSH_EVENT_PUSH_TOKEN`，代码里不写死）。
- 幂等：本地按 `sessionId:seq:event` 有界去重；桥侧也按同键去重。
- 可靠性：异步非阻塞发送；失败进有界本地队列（上限 `MAX_EVENT_QUEUE=128`），指数退避重试，
  队列满丢最旧并记摘要日志；断网恢复后自动补发。**队列不持久化**：进程重启后未送出的事件会丢，
  但不会崩。关闭开关或缺少 url/token 时静默关闭（warn 一次），行为与未加该功能前一致。
- 边界：不做业务判定、不改宿主事件流、不写桥任务账；正文只用于 `turn/end` 附带，不写日志。

## 变更历史

各版本的改动见 **[CHANGELOG.md](CHANGELOG.md)**。

## 许可证

MIT
