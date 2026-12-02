# 官方路径 vs 自研 shim：实测结论

> 2026-12-02 实测。作者：喵。
> 结论：**自研 shim（2875 行）是在重实现官方已有的能力，且缺 cancel 等关键功能。**
> 本文件记录证据与迁移路径，供后续决策。

---

## 1. 官方已有的三个表层（都已装在本机）

| 表层 | 入口 | 能力 | 实测状态 |
|---|---|---|---|
| headless CLI | `dsh --profile headless` | 一次性任务、`--json` 事件流、`--session-id` 续跑、`--permission-mode`、`--add-dir` | **可用** |
| ACP server | `dsh --profile acp` | 持久会话 create/list/resume/close、`session/cancel`、模型与推理强度切换、MCP 挂载、语义更新、权限应答 | initialize/session-new **可用**，派工需配路由 |
| SDK app | `dsh-sdk-app` | JSON-RPC stdio runtime | 未测 |

安装位置：

```
$(npm root -g)/@deepseek-ai/dsh/node_modules/@deepseek-ai/
├── dsh-acp/          0.2.2-rc.5   Automation-only ACP server
├── dsh-acp-app/
├── dsh-sdk-app/
└── dsh-sdk-jsonrpc-server/
```

即 `dsh` 本体已经带了 ACP，不需要额外安装。

## 2. 真 CLI 实测（`runs/probes/realcli-probe.py`）

```
$ dsh --profile headless --json "只回两个字：pong"
{"type":"session","sessionId":"session-3c293b7c-..."}
{"type":"status",...}
{"type":"text","text":"pong"}
{"type":"final","text":"pong"}
EXIT=0    # 耗时 6 秒
```

| 断言 | 结果 |
|---|---|
| R1 基本派工，退出 0 | PASS |
| R2 事件流有 final | PASS |
| R2b `final.reason.kind == completed` | PASS |
| R2c `text == "pong"` | PASS |
| R2d 首事件带 sessionId | PASS |
| **R3 `--session-id` 续跑** | **FAIL** |
| R4 空任务退出 1 | PASS |

**R3 失败的原文**：

```
dsh: session "session-3c293b7c-..." runs under agent preset "qingyu",
     which the one-shot runner does not compose
```

### 根因：我们自己的 `preset-mount` 补丁破坏了官方续跑

`~/.dsh/profiles/headless/plugins/preset-mount.mjs` 是本地写的桥接插件，作用是在
headless 的 `run()` 里补一次 `presets.mount(agentCtx, "qingyu")` —— 因为 headless
的 run() 只调 `installModelSelection`，没人读 registry 的 default。

后果：会话被记录为「跑在 qingyu 预设下」，而官方 one-shot runner **不支持组合
qingyu 这类需要通过 mount 注入的预设**，于是 `--session-id` 被拒。

**这是「自研补丁绕过官方限制 → 弄坏官方能力」的典型例子，与 shim 同源。**

## 3. ACP 实测（`runs/probes/acp-client-probe.py`）

| 断言 | 结果 | 说明 |
|---|---|---|
| A1 `initialize` | **PASS** | protocolVersion=1，caps: mcpCapabilities / promptCapabilities / sessionCapabilities |
| A2 `session/new` | **PASS** | 返回 sessionId |
| A3 `session/prompt` | FAIL | `turn failed: Not Found` |
| A4 `session/cancel` | **FAIL（方法不存在）** | `-32601 "Method not found": session/cancel` |

### 坑 1：默认模型路由不可用

acp 的 bundle 默认 `provider: deepseek-official, model: deepseek-v4-flash`。
本机没有该路由的可用凭据 → `turn failed: Not Found`。

用 `--patch` overlay 覆盖（见 `runs/probes/acp-overlay.yml`）：

```yaml
- id: agent-default-model
  config:
    provider: commandcode
    model: deepseek/deepseek-v4.1-flash
    reasoningEffort: max

- id: llm-pi-ai
  config:
    providers:
      commandcode:
        apiKeyEnv: COMMANDCODE_API_KEY
        api: openai-completions
        baseURL: https://api.commandcode.ai/provider/v1
        models:
          - id: deepseek/deepseek-v4.1-flash
            input: [text, image]
            reasoningEfforts: {off: null, low: low, medium: medium, high: high, max: max}
```

**两个都必须做**：只改 `agent-default-model` 不改适配器 → `session/new` 直接报
`no adapter registered for provider "commandcode"`。

### 坑 2：改默认值不够，会话的 currentValue 仍是老模型

`session/new` 返回的 `configOptions` 里，`model.currentValue` 仍是
`["deepseek-official","deepseek-v4-flash"]`。必须在建会话后显式切：

```json
{"method":"session/set_config_option",
 "params":{"sessionId":"...","configId":"model",
           "value":"[\"commandcode\",\"deepseek/deepseek-v4.1-flash\"]"}}
```

切换成功（currentValue 变为 commandcode）后才真正打到目标路由。

### 坑 3：cancel 的实际方法名不是 `session/cancel`

`-32601 Method not found`。README 里写的 `session/cancel` 在 `dsh-acp@0.2.2-rc.5`
里没有注册。**此项待查真实方法名**（下一步：翻 `dsh-acp/lib/index.js` 的 method 分发表）。

### 坑 4：CommandCode 5 小时额度

切换路由成功后的真实响应：

```
429 {"message":"You've reached your 5-hour usage limit for your plan.
     Your limit resets at 2026-12-02T07:24:11.819Z."}
```

即北京时间 **15:24** 重置。所有需要真实模型的验证都得等重置后。

## 4. 自研 shim 的重复劳动对照

| 自研部分 | 行数/内容 | 官方对应 | 判定 |
|---|---|---|---|
| `headless-shim.sh` | 341 行 | `dsh --profile headless` | 多余 |
| `headless-shim.py` | 987 行 | 同上（跨平台由 CLI 本身保证） | 多余 |
| `headless-shim.go` | 745 行 | 同上 | 多余 |
| `shim-contract-probe.py` | 802 行 | 官方 CLI 行为即契约 | 多余 |
| `--preset/--model/--provider/--effort` 解析 | 三实现各一套 | headless profile 的 `agent-default-model` + `preset-mount` 已配 | 多余 |
| `--wait-done` + `done.json` 信封协议 | 三实现各一套 | 官方 `final` 事件自带 `reason.kind` | 多余 |
| 轮询 `/x/headless/status` | 三实现各一套 | 官方 `--json` 直接推事件流 | 多余且低效 |
| **cancel 能力** | **完全没有** | ACP 有（方法名待确认） | **官方有，我们缺** |

唯一独有的价值：**把任务投进已运行的 web 进程 → Web UI 可见、可实时**。
这个能力官方在 ACP 里也有（持久会话 + 语义更新），但需要 Hermes 侧写一个 ACP 客户端。

## 5. 本轮唯一保留的产出

`examples/shim-contract-probe.py` 新增 `--live` 模式（+132 行）：

```bash
python3 shim-contract-probe.py            # mock，67/67
python3 shim-contract-probe.py --live     # 真实端点，4/4
```

价值：mock 的事件形状是手写推测的，与真实端点不一致时三个实现会按同一错误假设
解析，探针照样全绿。`--live` 的 L1/L2/L3 用来抓这种失真。

**但注意**：如果最终改用官方 CLI/ACP，这个探针也一并作废。

## 6. 待办（按优先级）

| # | 事项 | 阻断条件 |
|---|---|---|
| 1 | 确认 `dsh-acp` 的真实 cancel 方法名 | 无（可直接读源码） |
| 2 | 等 15:24 额度重置后，跑通 ACP 的 prompt + cancel | 额度 |
| 3 | 决定 `preset-mount` 去留：它换来青羽，但破坏 `--session-id` | 需用户裁决 |
| 4 | 若走 ACP：写 Hermes 侧 ACP 客户端（JSON-RPC stdio，约几十行） | 依赖 2 |
| 5 | 退役 shim：从 PATH 移除 `~/.local/bin/dsh` 伪装 | 依赖 4 |

## 7. 纪律教训

1. **先查官方文档再自研**。本次自研 2875 行的前提是「以为 CLI 不支持 preset/模型」，
   但官方早就有 ACP 和 profile 配置两条路。`dsh-acp` 就在已安装的包里。
2. **自研补丁绕过官方限制，通常会在别处打破官方能力**。`preset-mount` 让 headless
   用上青羽，代价是 `--session-id` 续跑失效。
3. **`pkill` 停不掉 shim 派工的 turn**。web 端 turn 由 dsh-web 进程持有，客户端被杀
   后仍会继续跑到 turn/end（2026-12-02 实测：客户端 11:31 被杀，turn 跑到 11:32:02）。
   要真停，只能走 ACP cancel 或在 Web UI 手点。

---

*—— 喵*
