# dsh-plugins

DeepSeek Harness（dsh）**自研插件**的 monorepo。所有包都是 dsh 生态里可直接安装的分发单元，
各自保留完整 git 历史（合并前在 `dsh-tools` / 独立仓里的提交，`git log packages/<包名>/` 可查）。

> 本仓只放**插件**（含 agent 预设——它同样通过 `dsh plugin add` 安装）。
> 独立进程类工具（A2A 桥等）不在本仓——本仓只放插件。

## 包一览

| 包 | 插件名 | 语言 | 定位 | 安装到 |
|---|---|---|---|---|
| `packages/agent-preset` | `dsh-agent-preset-qingyu`（青羽模式） | JS/ESM，零构建 | Agent 预设：极简 persona + 会话级工具呈现（`ptc` 单工具面）+ `mcp__*` 分页，为长任务与派工压静态上下文 | `~/.dsh/profiles/{headless,web}` |
| `packages/plugin-turn-guard` | `dsh-guard-turn-complete`（完工守卫） | JS/ESM | 堵假完成：turn 即将判 completed 但最后一步无 `tool call` 时注入续跑消息 | `~/.dsh/profiles/{headless,web}` |
| `packages/web-submit` | `dsh-web-submit`（headless 派工通道） | JS/ESM | 把 CLI 提交的任务跑进**正在运行的** dsh web 进程（`/x/headless` + status + SSE），UI 实时可见 | `~/.dsh/profiles/web` |

三个包都做了插件管理器卡片的中文本地化（`locale/en.json` + `locale/zh.json`）。

> **插件卡片支持双语，预设显示名不支持。** `dsh-agent-preset-registry` 的 `list()`
> 直接把 `preset.yml` 的 `name` 当字符串传给 UI（`dsh-agent-preset-registry/lib/index.js`），
> 没有 locale 通道，所以预设选择器里的「青羽模式」在英文界面下仍是中文。
> 同理，任何非英文预设名都有这个问题，属于 dsh 上游限制，不是本仓可改的。

## 安装

单仓多包用 pnpm 的 `#path:` 子目录语法，`dsh plugin` 只是 pnpm 转发器所以直接支持：

```bash
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"

dsh plugin --profile web add 'github:<owner>/dsh-plugins#path:/packages/agent-preset'
dsh plugin --profile web add 'github:<owner>/dsh-plugins#path:/packages/plugin-turn-guard'
dsh plugin --profile web add 'github:<owner>/dsh-plugins#path:/packages/web-submit'
```

本地开发时用 `file:` 更省事（注意：`file:` 是**拷贝副本不是软链**，改源码后必须
`rm -rf node_modules/<pkg> && pnpm install` 才会生效）：

```bash
dsh plugin --profile web add 'file:/path/to/dsh-plugins/packages/agent-preset'
```

**代价**：三个包指向同一个仓，pnpm 按 commit 取 tarball，所以任一个包发版会让其余包的 lock
指向同一快照。好处是版本天然对齐，坏处是不能只更新一个而不动其它。

## 目录约定

```
dsh-plugins/
├── AGENTS.md                 # 全局规则（git root 自动注入给 dsh）
├── packages/<包名>/           # 各包，结构与合并前完全一致
│   ├── package.json          # name 决定装出来的目录名，不是子目录名
│   ├── cordis.patch.yml      # dsh 插件行声明
│   ├── locale/{en,zh}.json   # 插件管理器卡片文案
│   └── README.md / AGENTS.md / VERSION
└── docs/                     # 跨包文档
```

每个包**独立可读**：包内自带 `README.md` / `AGENTS.md` / `VERSION`，脱离本仓也能单独发布。

## 常用操作

```bash
# 查某包合并前的历史
git log --oneline packages/plugin-turn-guard/

# 从旧仓并入某包的新提交
git subtree pull --prefix=packages/<包名> <外部仓路径> main -s

# 把本仓某包推回独立仓（若该包仍需单独发布）
git subtree push --prefix=packages/<包名> <外部仓路径> main
```

## 相关

- 独立进程类 dsh 工具（A2A 桥等）不在本仓
