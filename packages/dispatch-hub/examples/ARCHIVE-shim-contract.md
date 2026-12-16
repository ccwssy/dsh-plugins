# headless shim 行为契约

本文件是 `examples/` 下三个 shim 实现的**唯一判据**。任何实现改动都要先改这里，
再让三个实现各自对齐；实现与本文冲突时，以本文为准。

## 为什么需要契约

三个实现不是同一件东西，但它们必须**在各自适用的场景里给出等价结论**。没有契约
时，改动只会落在当时能跑的那个实现上——已经发生过一次：

- `headless-shim.sh` 1.0.1 补了「插件不可用时回退真 CLI」，
- `headless-shim.py` 和 `headless-shim.go` 至今没有这条路径，插件不可达时直接失败。

于是 Linux 有降级能力、Windows 没有，而 Windows 恰恰是最需要的（桌面版宿主不常驻）。

## 两个形态，不是三个实现

先分清形态，再要求等价。**跨形态等价是错的**，会逼着实现互相污染。

| 形态 | 实现 | 怎么被调用 | 参数风格 | 判据 |
|---|---|---|---|---|
| **A. 冒充 `dsh`** | `headless-shim.sh` | 装成 PATH 里靠前的 `dsh`，用户/脚本当它是 dsh | dsh 风格：`--profile headless`、`-C`、`--preset`、位置参数 | 对**插件的调用形态**等价于 `dsh --profile headless` |
| **B. 独立工具** | `headless-shim.py` / `.go` | 直接调用 `headless-shim.py -task …` | 单横线长选项：`-task`、`-preset`、`-cwd` | 与**形态 A 在插件侧的语义**等价（同样提交、同样等待、同样退出码） |

形态 A 必须是 bash（它要拦截 `dsh` 这个命令本身）；形态 B 存在的原因是
Windows 上没有 bash+python3，所以 B 提供零依赖二进制（`.go`）与纯 Python 备选（`.py`）。

## 契约条款

编号用于代码注释与测试引用，不要重排。

### C1 参数集

形态 B 的两个实现必须接受**完全相同**的选项集与默认值：

| 选项 | 类型 | 默认 | 含义 |
|---|---|---|---|
| `-task` | string | `""` | 任务文本 |
| `-prompt-file` | string | `""` | 从文件读任务（UTF-8）；给了就不用 `-task` |
| `-cwd` | string | 当前目录 | 工作目录，也是沙箱写边界 |
| `-preset` | string | `""` | agent 预设名；空 = 插件/profile 的默认 |
| `-permission` | string | `""` | `read-only` / `workspace-write` / `danger-full-access` |
| `-provider` | string | `""` | 供应商 id，须与 `-model` 同时给 |
| `-model` | string | `""` | 模型 id，须与 `-provider` 同时给 |
| `-effort` | string | `""` | `off` / `low` / `medium` / `high` / `max` |
| `-timeout` | int | `3600` | 等 `turn/end` 的上限秒数 |
| `-wait-done` | int | `0` | 完工信封协议：`>0` 开启，值即等信封的上限秒数 |
| `-done-dir` | string | `$DONE_DIR` 或 `~/.dsh/completions` | 完工信封目录 |
| `-base-url` | string | `$DSH_WEB_SUBMIT_URL` 或自动探测 | 插件基地址 |
| `-quiet` | bool | `false` | 不把 sessionId 打到 stderr |
| `-version` | bool | `false` | 打印 shim 版本后退出 |

- 支持 `-name value` 与 `-name=value` 两种写法，`--` 之后全部是位置参数。
- 位置参数按空格连接成为一个任务文本（对齐 `dsh headless "a b c"`）。
- 位置参数为空且 stdin 不是终端时，从 stdin 读任务。
- 形态 A 额外接受 dsh 自己的选项（`-C`/`--cwd`/`--effort`/`--reasoning-effort`），
  并**透传**它无法等价支持的形态（见 C5）。

**形态 A 的 `--wait-done` 是可选值选项**（`--wait-done` 或 `--wait-done 600`）。
「可选值」不等于「贪婪取值」：`--wait-done "帮我改代码"` 里的下一 token 是任务，
不是秒数。判据是**下一 token 是否为纯十进制整数**——是才消费它当秒数，否则
`--wait-done` 自身按默认 120 秒开启且不消费下一 token。这条不写清就会静默吞掉
任务的第一个词，表现为 `empty task`（2026-12-02 实测）。

### C2 任务来源的优先级

1. `-prompt-file`（非空时）
2. `-task`
3. 位置参数连接
4. 非终端 stdin

四者都拿不到非空白文本 → 失败，退出码 `1`，stderr 报 `empty task`。

**stdin 只能被读一次。** 读完之后再回退（C4）必须把已读到的文本作为任务补回，
否则下游拿到的是空 stdin。

### C3 插件可用性判定

`GET {base}/x/headless/health`：

| 结果 | 判定 | 动作 |
|---|---|---|
| HTTP 200 且 `ok:true` | 可用 | 提交 |
| HTTP 404 | 未知（旧版插件没有 health） | **仍提交**，由提交结果判定 |
| 其它（含连接失败/超时） | 不可用 | 走 C4 |
| 提交返回非 `ok:true` 且 C3 判定为「未知」 | 不可用 | 走 C4 |

显式 `-base-url` 探活失败时**不直接失败**，转为自动探测（桌面版端口随机）。

自动探测顺序：本机 dsh/Harness 进程的监听端口 → 常见端口 `3080, 3000, 5000, 5173`。

**`DSH_HEADLESS_NO_DISCOVER=1` 关闭自动探测**：显式地址不可用就直接按 C4 回退，
不再扫本机端口。用途有两个——测试要确定性地模拟「插件不可用」，运维要把流量
锁死在指定的一个实例上（本机同时跑多个 dsh 时，扫到的可能不是你想要的那个）。

### C4 回退真实 CLI

**形态 B 的两个实现都必须在 C3 判定「不可用」时回退真实 CLI**，这是当前 `.py` 与
`.go` 都缺的一条。

回退规则：

1. 找不到真实 dsh → 失败，退出码 `1`，报 `plugin unavailable (<原因>) and real dsh not found`。
2. stderr 先告警：`plugin unavailable (<原因>); falling back to dsh headless CLI`。
3. 有任务文本 → 以**位置参数**传给真实 CLI，工作目录用 `cd` 表达：
   `dsh --profile headless "<task>"`
4. 没有任务文本 → 原样透传收到的参数。
5. **不转发插件专属选项**（`-preset`/`-permission`/`-provider`/`-model`/`-effort`/
   `-timeout`/`-wait-done`/`-done-dir`/`-base-url`/`-quiet`）：真实 CLI 不认这些，
   转过去只会把「插件不可用」变成「未知参数」，掩盖真正的原因。

真实 CLI 的定位顺序（形态 B）：
`$DSH_HEADLESS_CLI` → `i:\dsh\resources\runtime\cli\bin\dsh.cmd` /
`~/.npm-global/bin/dsh` / `/usr/local/bin/dsh` / `/opt/homebrew/bin/dsh` / `/usr/bin/dsh`
→ `command -v dsh`（排除自身）。

### C5 透传（仅形态 A）

形态 A 冒充 `dsh`，所以这些必须**原样交给真实 CLI**，不走插件：

| 形态 | 原因 |
|---|---|
| `--json` / `--json=*` | 插件不产生等价的运行事件流 |
| `--session-id` / `--session-id=*` | 插件按 `contextId` 粘滞，语义不同 |
| `-h` / `--help` | 帮助文本问的是 dsh 本体 |
| `--version` | 版本号问的是 dsh 本体 |
| 任何未识别的 `-*` | 不认识就不猜，交给真 CLI |
| 非 headless 调用（第一个参数不是 `headless` 或 `--profile headless`） | 不是本 shim 的职责 |

`--shim-version`（形态 A 自有）与 `-version`（形态 B 自有）都只打印 shim 版本，
**不**回答 dsh 本体的版本。

### C6 退出码

| 码 | 含义 |
|---|---|
| `0` | `turn/end` 完成，或带完工协议时见到本会话信封 |
| `1` | 失败 / 被中止 / 超时未等到 `turn/end` / 提交被拒 / 参数错误 |
| `2` | 带 `-wait-done` 时超时未见本会话 `done.json` |

**信封等待的上限是 `-wait-done` 的值，不是 `-timeout`。** `-timeout` 管的是
「等 `turn/end`」；一旦 `turn/end` 已到、或信封等待窗口已过，就不能再拿
`-timeout` 的 3600 秒继续耗。三个实现都必须有独立于 `-timeout` 的信封截止时间：
超时即退出 `2` 并报 `DONE-ENVELOPE-MISSING`（2026-12-02 实测 `.sh` 缺这条，
`--wait-done 1` 会一直挂到 `--timeout` 默认 3600 秒才返回）。

### C7 输出契约

| 流 | 内容 |
|---|---|
| stdout | 最终 assistant 文本（只有这个） |
| stderr | `sessionId=…` 提示（`-quiet` 时省略）、回退告警、诊断 |

**「只有这个」有两层意思，三个实现都要满足：**

1. **不重复。** `status` 每轮都重放同一批事件，所以「见到 `turn/end` 就打印」
   会变成每轮一份。必须以「第一次见到本会话 `turn/end` 且 `reason=completed`」
   为唯一的输出时机。
2. **与信封是否命中无关。** 带 `-wait-done` 时即使信封最终没落（退出 `2`），
   agent 已经说出口的文本仍要打到 stdout —— 退出码才是「交付是否完成」的判据，
   stdout 只负责「它说了什么」。（2026-12-02 实测：`.py` / `.go` 在信封超时
   路径上把已拿到的文本丢了，`.sh` 有；同一输入三个实现的 stdout 必须一致。）

### C8 版本

三个实现的版本号独立于 dsh 本体，但**同一批改动必须同步三个实现的版本号**。
`.sh` 的版本在头部 `SHIM_VERSION` 常量，`.py` 在 `VERSION` 常量，`.go` 在 `version` 常量。
本文件的版本号表是**唯一权威**，改实现前先在这里改，实现需与表一致。

| 实现 | 常量位置 | 当前版本 |
|---|---|---|
| `headless-shim.sh` | `SHIM_VERSION` | `1.2.0` |
| `headless-shim.py` | `VERSION` | `0.3.0` |
| `headless-shim.go` | `version` | `0.3.0` |

版本号只写数字，不加 `v` 前缀（`VERSIONING.md`）。

## 已知的平台不对称（不是缺陷，不要「修」成一样）

| 项 | 形态 A | 形态 B |
|---|---|---|
| 运行环境 | 需 bash + python3 | `.go` 零依赖；`.py` 需 python3 |
| 伪终端判断 | `[ -t 0 ]` | `os.Stdin.Stat()` 的 `ModeCharDevice`（Go）/ `isatty`（Python） |
| 进程/端口探测 | 不需要（端口固定或显式给） | Windows 桌面版端口随机，必须探测 |
| 真实 CLI 定位 | 必定存在（本脚本就是替代品） | 需要按 C4 的顺序找 |

## 改动流程

1. 改本文件（新增/修改条款，说明为什么）
2. 三个实现各自对齐；版本号一起升
3. 跑 `shim-contract-probe.py`（覆盖 C2/C3/C4/C6/C7 的行为差异），全绿才算完成
4. 只改了一个实现 → 不算完成，明确报告差异
