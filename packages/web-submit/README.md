# dsh-web-submit

让命令行驱动**正在运行的** `dsh web` 实例的 DeepSeek Harness 插件 —— 任务在 web 进程内执行,
因此 Web UI 实时可见(同一会话存储、同一事件流),权限/审批提示也会出现在 Web UI 里。

不需要另起 headless 进程,也不需要 webhook 串联:一个插件、七个端点。

插件还自带 Web UI 半:设置 → 通用设置里有「headless 通道」开关(auto / gateway / api),
侧边栏底部有带二次确认的「重启 DSH」按钮 —— 换通道、重启都可在界面里完成。

> English documentation: [README.en.md](README.en.md)

## 给调用方的最短说明(插件 / AI / 脚本)

1. **任务要进 web 进程才在 UI 可见** —— 只有两条路:直接请求本插件的 HTTP 端点,或通过
   [`examples/headless-shim.sh`](examples/headless-shim.sh) 包装的 `dsh headless "任务"`。
2. **裸 `dsh headless` 永远是独立进程**,UI 里看不到、没有侧栏与通知;**装了插件也不会改变这一点**
   —— 那个子命令由 dsh CLI 在插件加载之前就解析完了,插件无权介入。
3. **无人值守必须带 `permission`**(或在插件配置里设 `defaultPermission`),否则遇到审批会挂起等人点;
   判成败看事件流里 `turn/end` 的 `reason.kind`,不是提交时的 HTTP 200。
4. **只支持 dsh `>=0.2.1-alpha.4 <0.3.0`**:范围外 dsh 会拒绝安装,运行期提交返回 `409`
   (`health` 里的 `compatible` 可直接判断)。

以下各节按「端点 → 安装 → 用法 → 配置」展开,细节都在里面。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/x/headless` | `{"task":"...","cwd":"...","preset":"coding","mode":"queue","permission":"danger-full-access","provider":"...","model":"...","reasoningEffort":"high"}` → `{"ok":true,"sessionId":"session-...","model":{"provider":"...","model":"...","reasoningEffort":"high"}}`;三个模型字段可选,不传即不指定模型 |
| `GET` | `/x/headless/status?sessionId=...` | 会话最新事件(非流式轮询) |
| `GET` | `/x/headless/events?sessionId=...` | SSE 实时事件流,`turn/end` 后结束 |
| `GET` | `/x/headless/health` | 插件状态、凭证模式、宿主版本(`dshVersion` / `supportedDsh` / `compatible`),以及重启托管方(`platform` / `restartMode` / `restartManaged`) |
| `GET` | `/x/headless/active` | 仍在本轮运行的会话(`{ok,count,active[]}`),重启前可用它确认没有任务在跑 |
| `POST` | `/x/headless/adopt` | `{"sessionId":"session-..."}`:把已存在但没进侧栏的会话按 `cwd` 补登记到对应 workspace |
| `POST` | `/x/headless/restart` | 交给托管方重启(换通道/换插件版本用)。**有任务在跑时 `409` 拒绝;无托管方同样 `409`**。成功 `202`,body 带 `mode`(`systemd` / `desktop`)与 `portMayChange`:Linux 走 `process.exit(75)` 触发 `Restart=on-failure`;Windows 桌面版由分离的 PowerShell 助手整壳重启,端口会变 |

仅接受回环请求:`Host` 头不是回环地址(`127.0.0.1` / `localhost`)时一律返回 403。
这里只做回环校验、不额外鉴权(面向本机 CLI);插件内部调用 `/api` 所需的签名 Cookie 由插件自己换取,见下节。

## 与 harness 的通信方式

插件运行在 `dsh web` 进程内,有两条通道,**首次调用时自动择一,之后固定**:

| 通道 | 生效条件 | 实现 |
|---|---|---|
| `gateway`(优先) | 进程内有 `typertGateway`,且 `connection.browserPeer` 可用(dsh >= 0.2.1-rc.2) | `gateway.invoke({ peer, namespace, method, args: { request } })` —— 进程内直调,无 HTTP、无 Cookie;owner peer 由 connection 服务提供,`invoke()` 会断言 `peer.signal` |
| `api`(回退) | 上述任一不可用(更早的 harness) | 本进程 `/api` 面上带签名 Cookie 请求;401 时丢弃并重换一次 |

`GET /x/headless/health` 的 `transport` 字段直接告诉你当前用的是哪条;`transportPreference` 是你配的值,
`gatewayReady` 表示进程内 gateway + owner peer 此刻是否可用(便于确认「强制 gateway 但环境不支持」这类错配)。

**为什么不在失败时切换**:`session/create` 与 `session/prompt` 若在另一条通道重放,同一个任务会提交两次,
所以只在启动时择一,单次调用失败就如实报错。

### 在 Web UI 里切换通道

插件自带 Client 半:**设置 → 通用设置 → 「headless 通道」**(就在「思考语言」下面),
三个选项 `自动(gateway 优先)` / `gateway(进程内直调)` / `api(HTTP + 签名 Cookie)`。
选择写进 profile 的 `cordis.patch.yml` 里本插件条目的 `transport` 字段,与手工改配置等价。

- `transport` 是 schemastery 的 **volatile 字段**:写完后同一进程内下一份 `pickTransport()` 立即读到新值,
  不需要重挂插件。
- 但通道**一经择一即固定**,所以已经提交过任务的进程仍需重启 `dsh web` 才真正换通道
  (卡片副标题写明了这一点)。切换后看 `GET /x/headless/health` 的 `transportPreference` / `transport`:
  前者立刻变,后者在重启前保持旧值。
- `DSH_WEB_SUBMIT_TRANSPORT` 环境变量仍然优先于 UI/配置写入;要用它就必须重启。

### 一键重启(侧边栏按钮)

侧边栏底部有一个 **「重启 DSH」** 按钮(展开态显示文案 + 在线状态,收起态是圆形图标 + 角标圆点),
**连点两下(4 秒内)**才执行 —— 左下角容易误触,第一下只把按钮武装成红色的「确认重启?」
并让图标闪烁,4 秒内不再点就自动回落。确认后调 `POST /x/headless/restart`,
由**托管方**把进程拉回来,页面在 `health` 恢复后自动刷新。

**托管方按平台自动识别**(`health.restartMode`):

| 平台/场景 | `restartMode` | 重启怎么发生 | `portMayChange` |
|---|---|---|---|
| Linux + systemd 用户单元(`dsh-web.service` 等含 `dsh` 的单元) | `systemd` | 进程 `exit 75`,`Restart=on-failure` 拉起 | `false`,页面自动刷新 |
| Windows 桌面版(host 子进程,`ELECTRON_RUN_AS_NODE=1` + IPC) | `desktop` | 独立 PowerShell 助手**杀掉整个桌面壳再拉起** | `true`,端口会变,页面不会自己回来 |
| 手工 `dsh web` / 被无关单元启动(如 agent shell 里的 `hermes-gateway.service`) | `none` | 端点 `409`,只能手动重启 | — |

- **为什么桌面版要整壳重启**:桌面版把 web 服务跑在 host 子进程里,壳对它是「崩溃监控」语义 ——
  host 非零退出会弹「启动失败」对话框(选项:退出/重启/禁用第三方插件),**不会自动复活**。
  所以端点注册一个**一次性计划任务**,以**本进程自身的交互账户**运行助手:按
  `ExecutablePath == 本进程 execPath` 精确匹配杀进程、等干净、再 `Start-Process` 拉起壳,
  最后自删该计划任务。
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
  不会为了换通道杀掉正在跑的任务。
- **设置页「headless 通道」行内也有一个同样的重启按钮**,切完通道就地重启最顺手。
- **桌面版首次试跑**:带 `DSH_WEB_SUBMIT_RESTART_DRYRUN=1` 启动 dsh,端点只落盘助手脚本并回
  `202 {dryRun:true}`(不杀不拉),确认 `restartMode=desktop` 与脚本内容无误后再去掉该变量。

### `api` 通道的凭证细节

外部 CLI 做不到的事:用进程自己的启动令牌换取 `/api` 凭证。

- **dsh >= 0.2.1-alpha.4**:`/api` 由 `Connection.admit()` 把关,必须带签名 Cookie,而启动令牌只存在于进程内、不落盘。
  插件向 `connection` 服务索取带令牌的 URL(`HostConnectionService.authenticatedUrl`),
  在 `GET /connect?token=...&interactions=answer` 换一次 Cookie,之后每个 `/api` 请求都带上它;
  遇到 401 会丢弃 Cookie 并自动重换一次。
- **旧版 0.2.x**:`/api` 在回环上开放,插件自动跳过换取,直接裸请求。

凭证完全来自进程内部,无需任何手工配置,也不用复制令牌。

**RPC 契约**:旧版注册点号端点(`session.create`),参数直接放在 payload 顶层;当前版本注册 typert 拼写(`session/create`),
参数包在 `args.request` 里,历史读取改用 `session.page`(需要 `address` 与日志切点 `throughSeq`)。
插件会逐层探测并记住该 harness 实际使用的拼写与信封,两代都能工作。

## 支持的 dsh 版本

**支持范围:`>=0.2.1-alpha.4 <0.3.0`**(实测 `0.2.1-alpha.4`、`0.2.1-rc.2`、`0.2.2-rc.1`)。范围外两层拦截:

1. **安装/启动期,由 dsh 自己把关**:`package.json` 的 `dsh.engines.dsh` 会被 dsh 的 plugin loader
   评估,不满足时拒绝安装/启动,并提示用 `dsh plugin allow-version` 做「精确版本」豁免。
   `peerDependencies` 同步声明同一范围。
2. **运行期,插件自查**:`apply()` 推导宿主版本(`DSH_VERSION` 环境变量优先,其次从
   `process.argv[1]` 的真实路径向上找 `@deepseek-ai/dsh/package.json`,最后试一次 import 解析);
   超出范围时 `POST /x/headless` 直接返回 `409`(body 带 `dshVersion`、`supportedDsh`),
   除非插件配置 `allowUnsupportedDsh: true`。**探测不到版本时按「未知」处理:只上报、不拦截。**

| dsh 版本 | `/api` 鉴权 | 端点与参数 | 状态 |
|---|---|---|---|
| `0.2.1-alpha.4` / `0.2.1-rc.2` | 必须带签名 Cookie,插件用进程内启动令牌自动换取 | typert 端点 `session/create`、`session/prompt`;参数包在 `args.request`;历史读取走 `session.page`(`address` + `throughSeq`) | 已端到端实测 |
| `0.2.2-rc.1` | 同上(gateway 传输为主,`health` 报 `transport: gateway`) | 同上;`POST /x/headless` 带 `provider`/`model`/`reasoningEffort` 的 `selectModel` 路径已实测,提交后 `cordis.patch.yml` 既有 `agent-default-model` 不被改写 | 已端到端实测(2026-11-05) |
| `0.2.2-rc.3` | 同上 | 同上;新发现:内核把 `session.page` 超 `throughSeq` 的错误文案改成 `session history cut N exceeds <cursor>`(旧文案 `past cursor N` 已废),v0.2.11 起双正则兼容 | 已端到端实测(2026-11-18) |
| `0.2.2-rc.4` | 同上(`health.dshVersion=0.2.2-rc.4`) | 同上;事件流末尾新增 `session/title`,status 摘要类消费者需自处理事件顺序(本仓 status 子命令已修) | 已端到端实测(2026-11-18) |
| `< 0.2.1-alpha.4` | `/api` 在回环上开放,插件跳过换取直接请求 | 点号端点 `session.create`、`session.prompt`;参数放 payload 顶层;历史走 `session.history` | **不在支持范围**:代码里保留探测分支,但 manifest 会让 dsh 拒绝安装 |
| `>= 0.3.0` | 未验证 | 未验证 | **不在支持范围**:实测后再放宽 |

`GET /x/headless/health` 直接回 `transport`、`dshVersion`、`supportedDsh`、`compatible`
(`compatible: null` 表示版本未知)。

Node `>=20`。插件自身的 npm 依赖只有
`@deepseek-ai/schemastery`;`@deepseek-ai/dsh` 是宿主提供的 peer,已标记 `optional`,
避免安装时被 pnpm 连带拉下整个 dsh 依赖树。
插件不写死某一代契约:首次调用时按 404 与信封报错逐层探测(端点拼写 / `args` 包装 / `request` 包装),
成功一次后缓存复用,因此新老两代 harness 都能工作。

## 安装

分两件事,别混:**插件**(必需,提供 HTTP 端点)和 **shim**(可选,让 `dsh headless` 用上这些端点)。
`dsh plugin` 只装插件 —— 它不会、也无法顺带把任何东西注册成 `dsh` 命令
(`dsh plugin` 本质是把参数转发给 profile 目录里的 pnpm,没有 postinstall 钩子可挂,也不该改用户的 PATH)。

### 1. 装插件(必需)

直接安装本仓库:

```bash
dsh plugin --profile web add git+https://github.com/ccwssy/dsh-web-submit.git
```

或先克隆,再用**绝对路径**安装 —— `dsh plugin` 的 pnpm 在 profile 目录(`$DSH_HOME/profiles/web`)下运行,
`file:` 写相对路径会被解析到 profile 目录里,而不是你当前所在的 shell 目录:

```bash
git clone https://github.com/ccwssy/dsh-web-submit.git
dsh plugin --profile web add "file:$PWD/dsh-web-submit"
```

Windows:`dsh plugin --profile web add file:C:/path/to/dsh-web-submit`(换成克隆后的绝对路径)。

`dsh plugin add` 会自动应用 bundle patch 规则(`cordis.patch.yml`),无需手工修改宿主 profile。
重启 `dsh web` 后生效。

验证:

```bash
curl -s http://127.0.0.1:3080/x/headless/health
# {"ok":true,"plugin":"dsh-web-submit","routePrefix":"/x","port":3080,"credential":"session-cookie"}
```

### 2. 可选:装 shim(让 `dsh headless "任务"` 走插件)

只装插件时,`dsh headless "任务"` 仍然启动独立进程:UI 不可见、侧栏没有、没有完成通知。
如果调用方(人或 AI/脚本)希望**命令行形式不变**地拿到 web 进程内的行为,装 shim:

```bash
install -m 0755 examples/headless-shim.sh ~/.local/bin/dsh
```

shim 必须放在 PATH 中**先于**真实 dsh 的位置(`~/.local/bin` 通常已满足;`~/.npm-global/bin` 也在 PATH 时确认顺序):

```bash
type -a dsh
# dsh 是 /home/you/.local/bin/dsh       ← shim,必须在最前
# dsh 是 /home/you/.npm-global/bin/dsh  ← 真实 CLI
```

装好后 `dsh headless "任务"` 的语义变成:提交到 3080 的 web 进程 → 等 `turn/end` → 最终答案打到 stdout,
`sessionId` 打到 stderr(便于排障与去 Web UI 里找)。

| 输入 | shim 行为 |
|---|---|
| `dsh headless "任务"` / `dsh --profile headless "任务"` | 转 `POST /x/headless`,等 `turn/end` |
| 从 stdin 读(`… \| dsh headless -`,或无参数 + 管道) | 同上,任务文本来自 stdin |
| `dsh headless --json` / `--session-id` / `-h` / `--help` | 原样回退真实 CLI(插件无等价语义) |
| 未知选项(如 `--foo`) | 原样回退真实 CLI(不猜调用方意图) |
| 非 headless 子命令(`dsh web`、`dsh plugin …`) | 原样回退真实 CLI |
| 插件不可用(health 非 200 / 提交失败) | stderr 告警后回退真实 CLI(独立进程);**已读到的任务会作为位置参数补回** |

shim 额外识别的任务级选项(只在本脚本消费,不会传给真实 dsh):

| 选项 | 作用 |
|---|---|
| `-C, --cwd <dir>` | 工作目录(也是沙箱写边界),默认 `$PWD` |
| `--preset <name>` | agent 预设名,默认用 profile 默认预设 |
| `--permission <name>` | 权限预设;无人值守给 `danger-full-access` |
| `--provider <id>` `--model <id>` | 指定模型(必须成对出现) |
| `--effort <level>` | `reasoningEffort`(`off`/`low`/`medium`/`high`/`max`,需 provider+model) |
| `--timeout <seconds>` | 等待 `turn/end` 的上限,默认 3600 |
| `--wait-done [seconds]` | 完工信封协议:等本会话 `*-done.json` 落盘再退出,默认 120 秒 |

```bash
dsh headless --permission danger-full-access -C /path/to/repo "跑测试并汇报结果"
echo "只回复 OK" | dsh headless --permission danger-full-access   # 任务来自 stdin
```

### 完工信封协议(`--wait-done`)

`turn/end` 只代表这一轮结束,不代表交付完成。要求「交付物 + 完工信封」的任务,
真正的完工事实是 `done.json` 落盘 —— 而且长会话上 `status` 会整段拒绝
(`session history cut ... exceeds ...`),事件流里根本没有 `turn/end`。

带 `--wait-done` 时判完工改用信封:

1. 每轮轮询**先扫** `DONE_DIR` 下的 `*-done.json`,按 `sessionId` 认领本会话的信封;
   命中即退出 0(不等 `turn/end`)
2. `turn/end` 且 `reason.kind=completed` 时继续等信封,直到命中或超过 `seconds`
3. 超过 `seconds` 仍无信封 → 退出 **2**,stderr 报 `DONE-ENVELOPE-MISSING`

信封的 `sessionId` 必须与提交返回的 sid 一致(实测两者相同;dsh 进程内可用环境变量
`DSH_SESSION_ID` 取到真实值),不一致的视为别人的信封跳过。

```bash
export DONE_DIR=/path/to/repo/evidence    # 项目任务;不设则默认 ~/.dsh/completions
dsh headless --permission danger-full-access -C /path/to/repo --wait-done \
  "读 docs/<项目>-dsh-t<N>-prompt.md 并严格按其执行"
```

任务书里必须要求执行体把信封写到 `DONE_DIR` 下的 `<任务>-done.json`,否则客户端会空等到超时。

注意:

- 环境变量与原 CLI 对齐:`DSH_WEB_SUBMIT_URL`(默认 `http://127.0.0.1:3080`)、`DSH_HEADLESS_CWD`、
  `DSH_HEADLESS_TIMEOUT`、`DSH_HEADLESS_CLI`(真实 dsh 路径;自动探测失败或出现自指时显式指定)、
  `DONE_DIR`(完工信封目录,默认 `~/.dsh/completions`)。
- **只影响交互/自动化 shell**。systemd 服务单元用绝对路径启动 `dsh`,不经过 shim —— 这是有意的设计。
- 安装位置只建议 `~/.local/bin`,不要覆盖 `/usr/local/bin/dsh`(会影响所有用户以及别的东西的调用)。
- 卸载:`rm ~/.local/bin/dsh`;插件不受影响,HTTP 端点照旧可用。
- 插件不可用而回退真实 CLI 时,shim 专属选项(`--cwd`、`--permission` 等)会原样交给真实 CLI 并由它报错 —— 有意为之,不猜调用方意图。

### 3. Windows / 无 bash+python3 环境:用 Go 版或 Python 版 shim

`.sh` 版硬依赖 `bash` + `python3`(3 处:构造 JSON、解析响应、轮询循环)。**Windows 上
`C:\Windows\System32\bash.exe` 只是 WSL 存根(未装发行版跑不了)**,那份通常用不了。

Windows 有两条路,按目标机实际情况二选一:

| | Go 版(`headless-shim.go`) | Python 版(`headless-shim.py`) |
|---|---|---|
| 运行时依赖 | **零**(单文件静态二进制) | 需要 Python 3(只用标准库) |
| 被杀软误杀 | ⚠️ **常见**(见下) | 通常不触发(纯文本脚本) |
| 启动速度 | 最快 | 慢几十毫秒,可忽略 |
| 适用 | 能加白名单的机器 | 不便加白名单 / 已有 Python 的机器 |

两份**参数与行为完全一致**,可以互换。

#### 3a. Go 版:零运行时依赖,但会被杀软误杀

Go 版编出 `CGO_ENABLED=0` 的**单文件静态二进制**,零运行时依赖:

```bash
make all        # → dist/: windows-amd64 / linux-amd64 / linux-arm64 / darwin-amd64 / darwin-arm64
# 或只编当前平台
make build
```

拷到目标机直接运行(不需要 bash / python / pwsh)。**推荐装进一个非系统盘的 bin 目录,命令名固定为 `dsh-shim`**:

```powershell
# 1) 选一个数据盘上的目录(示例用 D:\tools\bin;数据别放 C 盘时按自己盘符改)
$dst = 'D:\tools\bin'
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item .\dsh-shim-windows-amd64.exe "$dst\dsh-shim.exe"

# 2) 确认能按名字调到(新开终端;或先临时 $env:Path = "$dst;$env:Path")
dsh-shim.exe -version          # 应打印 0.1.0

# 3) 不在 PATH 就把它加到用户 PATH 最前(不需要管理员权限)
$userPath = [Environment]::GetEnvironmentVariable('Path','User')
if (($userPath -split ';') -notcontains $dst) {
  [Environment]::SetEnvironmentVariable('Path', "$dst;$userPath", 'User')
}
```

装好后任何目录下直接 `dsh-shim.exe -task ...` 即可,不必写全路径:

```powershell
# Windows 桌面版:端口是随机的,不用自己查,程序会自动探测
dsh-shim.exe -task "只回复两个字：收到" -permission danger-full-access

# 任务书派工 + 完工信封
dsh-shim.exe -prompt-file I:\work\proj\docs\proj-dsh-t1-prompt.md `
    -cwd I:\work\proj -permission danger-full-access `
    -provider <your-provider> -model <your-model> -effort max `
    -wait-done 600 -done-dir I:\work\proj\evidence
```

⚠️ **杀软会拦未签名二进制(Windows 上最常见的坑)**:Windows Defender 以及第三方安全软件
(火绒、360、腾讯电脑管家等)常把 Go 编出来的**无签名 exe** 判为可疑并**直接删除**。三种表现:

| 表现 | 说明 |
|---|---|
| 刚拷就被删 | 复制完目录里看不到文件,或 `Copy-Item` 报源文件消失 |
| 跑一次后文件消失 | 第一次 `-version` 正常,过几秒/几分钟文件没了 |
| 能跑但被拦截执行 | 弹「已阻止」提示,退出码非 0 且 stderr 无 dsh 输出 |

处置四个办法(按推荐顺序):

1. **加白名单**(首选):把 `dsh-shim.exe` 所在路径加入杀软的信任区/排除项。
   - Defender:设置 → 病毒和威胁防护 → 管理设置 → 排除项 → 添加文件或文件夹
   - 火绒:防护中心 → 信任区 → 添加文件
   加完**重新拷一次**,再 `Get-FileHash dsh-shim.exe` 与仓库 `dist/` 里那份比对。
2. **改用 Python 版**(见 3b):纯文本脚本不触发可执行文件的启发式查杀,最省事的长期解。
3. **自己编**(杀软对本地编译产物误报率更低):在目标机装 Go 后 `go build` 出 exe。
4. **给 exe 签名**(有代码签名证书时最彻底,一般个人用户没有)。

**别每次拷贝后都假定成功**:装完固定做一次
`Get-FileHash <路径>\dsh-shim.exe -Algorithm SHA256`,与 `dist/dsh-shim-windows-amd64.exe`
的 sha256 一致才算装好;文件不见了就是被杀软吃了,按上面处置。

#### 3b. Python 版:纯文本脚本,绕开杀软误杀

目标机有 Python 3 时(`python3 --version` 或 `python --version` 能出版本号即可),
直接用 `examples/headless-shim.py` —— **只用标准库,不需要 pip install 任何东西**:

```powershell
# 拷到数据盘(同样别放 C 盘)
Copy-Item .\headless-shim.py 'D:\tools\bin\dsh-shim.py'

# 直接跑(参数与 Go 版完全一致)
python dsh-shim.py -task "只回复两个字：收到" -permission danger-full-access
```

**注意 Windows 上的 `python` 可能是 Microsoft Store 的占位存根**(`WindowsApps\python.exe`),
`where python` 有结果但运行无输出。真判据是 `python -c "print(1+1)"` 能打出 `2`;
打不出来就换成真实解释器全路径(如 `J:\program\python\python.exe`)或改用 Go 版。

**实测记录(Windows 11 + Python 3.12.10)**:该 `.py` 已真机验证通过 ——
`-version`→0、`cwd` 不存在→1、空任务→1、空信封目录→2、零参数自动探测端口跑真实任务→0 且
stdout 为模型文本、信封命中→0 且 stdout 为空。桌面版 web 端口随机这一点由自动探测覆盖。

| 参数 | 作用 |
|---|---|
| `-task <文本>` / 位置参数 | 任务文本(位置参数多个词用空格连接) |
| `-prompt-file <路径>` | 从文件读任务文本(UTF-8);给了这个就不用 `-task` |
| `-cwd <目录>` | 工作目录(也是沙箱写边界),默认当前目录 |
| `-permission <预设>` | `read-only` / `workspace-write` / `danger-full-access` |
| `-preset <名>` | agent 预设名 |
| `-provider` `-model` `-effort` | 模型三元组(provider+model 必须成对;effort 需两者都在) |
| `-timeout <秒>` | 等 `turn/end` 上限,默认 3600 |
| `-wait-done <秒>` | 完工信封协议,>0 开启;信封命中即退 0,超时无信封退 2 |
| `-done-dir <目录>` | 信封目录,默认 `$DONE_DIR` 或 `~/.dsh/completions` |
| `-base-url <URL>` | 插件基地址;不传则 `$DSH_WEB_SUBMIT_URL`,再不行自动探测 |

**与 .sh 版的定位差异**:`.sh` 版冒充 PATH 上的 `dsh` 并透传非 headless 子命令(那是 POSIX 习惯);
Windows 上原生 `dsh.cmd` 照常能用,所以 Go 版不冒充它,就是个派工客户端。

**端口自动探测(Windows 专有)**:桌面版每次启动的 web 端口都变(实测 56265 → 65137 → 49781),
写死必然过期。Go 版按 `tasklist` 取 Harness pid → `netstat -ano` 取该 pid 的 LISTENING 端口 →
逐个探 `/x/headless/health`,再兜底 3080/3000/5000/5173。显式 `-base-url` 探活失败时也回落自动探测。

退出码与 .sh 版一致:`0` 完成 / `1` 失败或超时 / `2` 未见完工信封。

## 实际使用(端到端)

按「是否需要盯进度」分三种用法。示例统一用 `BASE=http://127.0.0.1:3080`。

装了 shim 后,下面所有 HTTP 用法都可以写成一行命令,等价且更适合脚本/AI:

```bash
dsh headless --permission danger-full-access -C /path/to/repo "总结 README 并给出改进建议"
```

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

用 shim 时这一步不用手写:它已经把最后一条 `assistant/message` 的文本打到 stdout,
退出码就是判据(0 = `completed`,1 = 其他)。

### 排障自查

| 想确认 | 怎么看 |
|---|---|
| 任务真的走了插件? | 会话应出现在 Web UI 侧栏对应 workspace 下;落到"未分组"说明走的是裸 `dsh headless` CLI(独立进程) |
| 插件是否加载、凭证模式 | `GET /x/headless/health` → `credential: session-cookie`(首次成功调用后) |
| 有没有弹审批 / 挂起 | 会话事件流里 `approval` 出现次数应为 0(带 `permission` 时) |
| 点了重启按钮没用 / 提示不受托管 | `GET /x/headless/health` 先看 **`restartMode`**:`systemd` = 单元重启,`desktop` = Windows 桌面版整壳重启(端口会变),`none` = 没有托管方,端点 `409`,只能手动;是任务在跑时也会 `409`,先看 `/active` 的 `count` |
| 现在有没有任务在跑 | `GET /x/headless/active` → `{ok,count,active[]}`(重启 `dsh web` 前先确认 count=0) |
| 跑 `dsh headless` 后 UI 侧栏没有 | `type -a dsh`:第一个必须是 `~/.local/bin/dsh`;stderr 出现 `falling back to dsh headless CLI` 说明插件不可用、已回退独立进程 |
| shim 报 `real dsh not found` | 显式给 `DSH_HEADLESS_CLI=/path/to/dsh`;该值不能指向 shim 自身(脚本会检测自指并拒绝) |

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
| `transport` | `"auto"` | `auto`(探测:gateway 优先)/`gateway`/`api`(强制);**设置 → 通用设置 → headless 通道**里可直接切换(volatile,写入即读);环境变量 `DSH_WEB_SUBMIT_TRANSPORT` 优先于配置 |
| `a2aListenHost` | `"0.0.0.0"` | 独立 A2A 监听地址 |
| `a2aListenPort` | `19912` | 独立 A2A 监听端口;`0` = 关闭独立监听 |
| `a2aToken` | `""` | 独立监听的 Bearer token;空则读 `DSH_A2A_TOKEN`。**两者都为空则不启动监听** |
| `a2aPeers` | `{}` | `a2a_call` 的对端表:`{ name: { url, token?, tokenFile? } }` |
| `a2aPeerTimeoutMs` | `600000` | 单次对端调用超时(毫秒) |

## 独立 A2A 监听 + `a2a_call` 工具

宿主的 `ctx.webServer` 只绑 loopback(`dsh web --host` 也只接受单个具体地址),
所以跨机 A2A **不能**借道 Web UI 的端口。v0.5.0 起插件自己开一个只跑 A2A
的监听,并在 agent 侧注册一个工具,替代 `ask-peer.sh` / `ask-peer.py` 这类外壳脚本。

### 独立监听

```bash
# 健康检查（不需要 token：这是存活探针，只回 listen 地址与版本，不含会话数据）
curl -s http://127.0.0.1:19912/a2a/health
# {"ok":true,"plugin":"dsh-web-submit","listen":{"host":"0.0.0.0","port":19912},"prefix":"/a2a","version":"0.6.0"}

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
  访问控制,该监听内部把 `a2a.js` 的 `isLoopbackHost` 换成恒真(源文件未改动),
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

## 变更历史

各版本的改动见 **[CHANGELOG.md](CHANGELOG.md)**。

## 许可证

MIT
