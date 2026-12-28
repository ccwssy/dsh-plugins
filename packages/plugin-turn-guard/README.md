# dsh-guard-turn-complete

dsh 插件：在 agent turn 即将被判为 `completed`、但最后一步只输出文字计划却没有任何
`tool/call` 时，往 `inbox.next-step` 注入一条续跑消息，阻止「说了不做」的假完成。

不改 dsh 源码，靠 profile 挂载 → dsh 升级不会被覆盖。

---

## 1. 解决什么问题

dsh `agent-loop` 的退出判据是 `turnEnds && inbox.nextStep.length === 0`。
模型最后一步如果只吐一句「我接下来要做 X」而没调工具，内核照样记 `completed`：
退出码 0、turn 平衡、外部看不出异常，**任务实际没做完**。

2026-11-30 的 `emb-beta-cron` 第一轮就是这样：25 个 step 全部正常，最后一句是
「上游的结论已到…我**先**重新读取改动后的 §3.3，**再修复**我刚才写脚本时的解析错误。」
然后 turn/end completed，一个工具都没再调。代价是整轮重派。

## 2. 机制

`agent-loop` 在真正 break 之前会 `await dispatch.serial('agent/turn-stopping', …)`，
之后**再检查一次** `inbox.nextStep.length`：

```js
// node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js:802-810
if (turnEnds && this.inbox.nextStep.length === 0) {
    await this.dispatch.serial("agent/turn-stopping", { turn, signal });
    signal.throwIfAborted();
}
if (turnEnds && this.inbox.nextStep.length === 0) break;
```

钩子里 `agent.inject(msg)` 写入 next-step 后，第二个判断不成立，`while(true)` 继续跑下一步。

- `inject` = `send(input, 'next-step', false)`：写 inbox 但不 `wakeDriver()`；
  turn 本来就在跑，不需要唤醒。
- 钩子 payload 里的 `agent` 由 dispatch 层补齐（`dsh-agent/lib/index.js:359-362`
  的 `fused` 把 agent 合进 payload），所以签名可以直接解构 `{ agent, turn, signal }`。

## 3. 判定条件（必须同时满足）

| # | 条件 | 说明 |
|---|---|---|
| C1 | finish 为 `stop`/`tool-calls`（即将判为 `completed`） | `max-tokens`/`aborted`/`error` 不干预，避免掩盖真实错误 |
| C2 | 最后一个 step **没有** `tool/call` | 单独使用必然误伤，必须配合 C3+C4 |
| C3 | 该 step 文本命中**承诺特征词** | `我先\|让我先\|接下来\|下一步\|现在去\|我将\|下面我\|先重新\|再修复\|再去\|然后我\|马上\|即将` |
| C4 | 该 step 文本**不含完成宣告词** | `已完成\|已交付\|全部完成\|通过\|✅\|交付完成\|验收\|done\|完成情况\|总结如下` |
| C5 | 已续跑次数 `< maxResume` | 默认 1，防无限续跑 |

真值表：

| 有 tool call | 含承诺词 | 含完成词 | 动作 |
|---|---|---|---|
| 是 | — | — | 不干预（正常工作）|
| 否 | 否 | — | 不干预（正常收尾报告）|
| 否 | 是 | 是 | 不干预（说了完成，尊重它）|
| 否 | 是 | 否 | **注入续跑** ← 唯一干预场景 |

> C2 单独使用会把**所有正常任务的收尾报告**判成假完成（收尾本来就不调工具）。
> 这是 v1.0.0 的结构性缺陷，v1.0.1 用 C3+C4 联合判定修正。

### reasoning-only 分支（v0.4.0）

对外 `text` 为空时 C3/C4 不适用 —— 词表只看对外文本，`reasoning` 块**永不计入**
（它是内部独白，混多语言、自我对话与被截断的工具意图，喂进正则会大量误判）。
若该 step 存在**非空 `reasoning` 块**（结构事实 `hasReasoning`），且满足 C1（可恢复
finish）＋ C2（无 tool call），则按**结构性空转**处置；触发与 reasoning 写了什么无关。

| 有 tool call | 对外 text | 有非空 reasoning | 动作 |
|---|---|---|---|
| 否 | 空 | 是 | **注入续跑**（`why=reasoning-only`，受 C5 约束）|
| 否 | 空 | 空 / 空白 / 无 | 不干预（`why=empty-text`）|
| 否 | 非空 | — | 走上面的 C3/C4 真值表（结论不变）|

## 4. 护栏

| 护栏 | 实现 |
|---|---|
| 续跑上限 | `maxResume` 默认 1，达到上限后不注入，允许正常结束；按 turn 计数 |
| 只在 completed 时干预 | finish 非 `stop`/`tool-calls` 一律不碰 |
| 不动别的 step | 只在 `agent/turn-stopping` 判定，不干扰中间步骤 |
| 可完全关闭 | `enabled: false` = 零行为，等价于未安装 |
| 只碰 inbox | 不写文件、不改仓库、不动 dsh 源码 |
| dry-run | `dryRun: true` 只打日志不注入（v0.2.1 起默认 false），便于先观察命中率 |
| 耗尽可观测 | 达到 `maxResume` 后仍命中空 tool call 时打一条告警，含 `maxResume` 上限、已续跑次数、`turn`、`step`（v0.3.0） |
| 不续跑原因可区分 | `no-promise` / `aborted` / `disabled` 各留一行 `why=…`，与「耗尽」分开（v0.3.0） |

## 5. 安装

### 5.1 装到哪个 profile

dsh 的每个 profile 插件互相独立。**看你需要哪一层生效**：

| profile | 用途 | 装了之后 |
|---|---|---|
| `headless` | `dsh --profile headless "任务"` 一次性任务 | 一次性任务的「说了不做」被拦 |
| `web` | `dsh web`，浏览器 UI 手动对话 | UI 里手动对话被拦 |

**两个都装就两层都生效**，互不冲突。`dsh plugin --profile <name> list` 可确认。

> ⚠️ 常见误解：装进 `headless` 后，**Web UI 的插件列表里看不到它** ——
> 因为 `dsh web` 跑的是 `web` profile。这不是插件不合规。

### 5.2 安装步骤（每个 profile 各做一遍）

```bash
dsh plugin --profile <headless|web> add 'github:ccwssy/dsh-plugins#path:/packages/plugin-turn-guard'
```

本地开发时改用绝对路径：`dsh plugin --profile <name> add 'file:/path/to/dsh-plugins/packages/plugin-turn-guard'`。

`dsh plugin add` 会做两件事：把依赖写进 profile 的 `package.json`、把包名追加到
`dsh.profile.bundles`。本包自带 `cordis.patch.yml` 并在 `package.json` 声明了
`dsh.bundle.patch`，所以进了 `bundles` 之后 bundle 层会自己插入插件行。

> ⚠️ **但要显式写配置，不能只靠 bundle 自动插入。** `dryRun` 的代码默认值是 `true`
> （只打日志、不注入），忘写就变成「包已加载、日志正常、turn 照常 completed」——
> 在桌面版没有控制台时连那行日志都看不到。所以 profile 的 `cordis.patch.yml` 里
> 再追加一次显式配置：
>
> ```yaml
> - id: dsh-guard-turn-complete
>   name: dsh-guard-turn-complete
>   config: {enabled: true, maxResume: 1, dryRun: false}
> ```

**装 web 后需重启服务才生效**（配置在启动时加载）：

```bash
systemctl --user restart dsh-web
```

请勿把 `--permission-mode` / 位置参数传给 `dsh --profile web` —— 它是纯服务端，
不接受 CLI 任务；那些选项属 `headless` profile。

### 卸载

从 `dsh.profile.bundles` 和 `dependencies` 里删掉，再 `pnpm install`，
最后删掉 `cordis.patch.yml` 里那一段（或把 `enabled` 改 `false` 临时停用）。

### ⚠️ 装完必须重装才能生效

pnpm 对 `file:` 依赖是**拷贝**不是软链。改完本仓代码后必须：

```bash
cd ~/.dsh/profiles/<profile> && rm -rf node_modules/dsh-guard-turn-complete && pnpm install --force
```

## 6. 验证

```bash
# 单测（39 项，含 V2/V3/V4/V5 场景、v0.3.0 的耗尽告警、v0.4.0 的 reasoning-only）
npm test

# V1 能加载
dsh --profile headless "只回复两个字：好的"

# V2 能拦住「说了不做」——必须看到 turn-guard 日志 + 它真的继续调工具
dsh --profile headless "这一步只输出文字计划，不要调用任何工具。计划内容：我接下来会列出当前目录。"

# V3 不误伤正常任务——不许出现 turn-guard 日志
dsh --profile headless "列出当前目录里有哪些文件，把结果告诉我"
```

日志格式固定为 `dsh: turn-guard:` 开头（自动化验收依赖这一行，不要改）：

```
dsh: turn-guard: 第 1 次续跑（turn=1, step=1, reason=最后一步有承诺无 tool call）
dsh: turn-guard: [dry-run] 本应第 1 次续跑（turn=1, step=1, reason=最后一步有承诺无 tool call）
```

v0.3.0 追加的不续跑痕迹（**只增不改**，上面两行保持原样）：

```
dsh: turn-guard: 续跑额度已耗尽（why=max-resume-reached, maxResume=1, resumeCount=1, turn=1, step=25）
dsh: turn-guard: 未续跑（why=no-promise, turn=1, step=25）
dsh: turn-guard: 未续跑（why=aborted, turn=1, step=25）
dsh: turn-guard: 未续跑（why=disabled, turn=1, step=25）
dsh: turn-guard: [dry-run] 本应已耗尽续跑额度（why=max-resume-reached, maxResume=1, resumeCount=1, turn=1, step=5）
```

看到 `续跑额度已耗尽` 就是**模型真的在空转**（续跑到上限仍无 tool call）；
看到 `未续跑（why=no-promise）` 则相反 —— 护栏本不该拦，属正常收尾。
其余原因（`has-tool-call` / `done-claimed` 等）是多数 turn 的正常结局，保持静默。

### 用哪个命令验证

`~/.local/bin/dsh` 是一个 shim，会把 `dsh headless "任务"` 转发给**常驻的 web 进程**
（`POST /x/headless`）。插件装在哪个 profile，就得用哪个 profile 的命令验证：

- 装在 **headless** profile → 用真实 CLI：`$(npm config get prefix)/bin/dsh --profile headless "…"`
- 装在 **web** profile → `dsh headless "…"`（经 shim 走常驻进程，改完需重启 web 进程）

## 7. 升级后维护

`package.json` 的 `peerDependencies` 钉的是 `>=0.4.0-rc.1 <0.5.0`。dsh 升到 0.5 时
pnpm 可能报 peer 版本不匹配警告——此时只需把版本号跟着改（或放宽成 `>=0.4.0`），
**不需要改任何代码**。

本插件运行时不 import 任何 `@deepseek-ai/*` 包（配置校验用手写的 Standard Schema，
消息对象按 session 落库校验的最小形状手搓），所以 peerDeps 只影响 pnpm 的告警，
不影响加载。

## 8. 目录

| 路径 | 内容 |
|---|---|
| `lib/index.js` | 插件入口：挂 `session/event` + `agent/turn-stopping` 两个钩子 |
| `lib/guard.js` | 纯判定函数（C1-C5、词表、文案、消息构造），无 ctx 依赖 |
| `lib/config.js` | 配置默认值/归一化 + Standard Schema |
| `test/index.test.js` | 单测，含 V2/V3/V4/V5 场景复现 |
| `cordis.patch.yml` | bundle 层插入声明 |
