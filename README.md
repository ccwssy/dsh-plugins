# dsh-plugins

DeepSeek Harness（dsh）**自研插件**的 monorepo。所有包都是 dsh 生态里可直接安装的分发单元，
各自保留完整 git 历史（`git log packages/<包名>/` 可查）。

> 本仓只放**插件**（含 agent 预设——它同样通过 `dsh plugin add` 安装）。
> 独立进程类工具（A2A 桥等）不在本仓。

## 包一览

| 包 | 插件名 | 版本 | 定位 | 安装到 |
|---|---|---|---|---|
| `packages/agent-preset` | `dsh-agent-preset-qingyu`（青羽模式） | **1.1.7** | Agent 预设「青羽模式」：原生工具面（`ptc` 可选）+ 持久化 shell + 高扇出工具分页；1.1.x 起含交互式终端 `terminal_*`、会话搜索与后台作业唤醒上限 | 任意 profile；`headless` 需额外两步（见包内 README） |
| `packages/plugin-turn-guard` | `dsh-guard-turn-complete`（完工守卫） | **0.4.3** | 堵假完成：turn 即将判 completed 但最后一步无 `tool call` 时注入续跑消息 | `~/.dsh/profiles/{headless,web}` |
| `packages/dispatch-hub` | `dsh-dispatch-hub`（派工枢纽） | **1.1.3** | 宿主侧派工链唯一服务插件：`/x/headless` 入站派工面 + 实例登记（`dispatch-hub-instances`）+ 独立 A2A 监听（默认 19912，`/a2a` 与审批面 `/approvals` 同端口）+ `a2a_call` 出站 + 会话事件外推（`/internal/event`）+ cancel 与凭据 | `~/.dsh/profiles/web` |
| `packages/workspace-bump` | `dsh-workspace-bump`（工作区自动置顶） | **0.1.3** | Web 侧边栏：有新会话的工作区自动移到工作区列表最顶端并打开该新会话；多工作区按新会话时间最新在前 | `~/.dsh/profiles/web`（只对 Web UI 有意义） |

`dsh-dispatch-hub` 1.0.0（breaking）把原 `dsh-web-submit` 0.9.7 与 `dsh-approval-rt` 0.3.4
合并改名（`packages/web-submit` → `packages/dispatch-hub`，`packages/approval-rt` 已删除）。
审批面的 `/approvals` 前缀现在由 hub 自己承担（同一台独立监听的 Bearer token 与伪造闸，
无新增端口），`a2aListenPort` ≠ 0 且 token 非空时才接管，否则行为与未启用一致。
迁移：profile 依赖从 `path:/packages/web-submit` 改为 `path:/packages/dispatch-hub`，并移除
`dsh-approval-rt`。

四个包都做了插件管理器卡片的中文本地化（`locale/en.json` + `locale/zh.json`）。

> **插件卡片支持双语，预设显示名不支持。** `dsh-agent-preset-registry` 的 `list()`
> 直接把 `preset.yml` 的 `name` 当字符串传给 UI（`dsh-agent-preset-registry/lib/index.js`），
> 没有 locale 通道，所以预设选择器里的「青羽模式」在英文界面下仍是中文。
> 同理，任何非英文预设名都有这个问题，属于 dsh 上游限制，不是本仓可改的。

## 兼容性

各包在 `package.json` 的**顶层 `engines.dsh`** 钉宿主范围（`dsh-app-boot` 的
`evaluatePluginCompatibility` 只读这一处，没有该字段才回落到 `peerDependencies`）；
范围外 dsh 拒绝安装与激活。**写在 `dsh.engines.dsh` 里不会被读取**。

| 包 | dsh | Node |
|---|---|---|
| `agent-preset` | `>=0.4.0-rc.1 <0.5.0` | — |
| `plugin-turn-guard` | `>=0.4.0-rc.1 <0.5.0` | `>=22.19` |
| `dispatch-hub` | `>=0.4.0-rc.1 <0.5.0` | `>=22.19` |
| `workspace-bump` | `>=0.4.0-rc.1 <0.5.0` | `>=20` |

### 旧 dsh 用旧插件，不为旧运行时做兼容分支

新插件不改实现去迁就旧 dsh：版本对应关系由 `engines.dsh` 与 tag 共同表达，
旧 dsh 钉旧插件版本，升 dsh 后按表升插件。跨代回退要**同时**回 dsh 与插件。

| dsh 运行时 | 各包可用版本 |
|---|---|
| `0.2.2-rc.5` ~ `0.2.x` | `agent-preset` **≤ 1.0.3**（1.0.4 起 preset 行换成 `tool-registry-*`，该包 0.2.2 及更早不存在）；其余包同下行 |
| `0.3.0-rc.1` ~ `0.3.x` | `agent-preset` ≥ 1.0.4；`dispatch-hub` ≥ 1.0.0（合并后统一范围 `>=0.2.2-rc.5 <0.4.0`；凭据走 `webserver/entry-url` 启动令牌）；`turn-guard` 声明上限 `<0.3.0`，正式版 0.3.0 发布前需同步放宽 |
| `0.4.0-rc.1` ~ `0.4.x` | `agent-preset` **1.1.0** 起（移除 0.4 已不存在的 workflow 两行）；`dispatch-hub` **1.1.1** 起（历史读取改 `session/events`）；`plugin-turn-guard` **0.4.1** 起、`workspace-bump` **0.1.1** 起（仅范围对齐，无代码改动）；范围统一 `>=0.4.0-rc.1 <0.5.0` |

按版本回退（钉 tag，实测 pnpm 12.21 解析到对应 commit；别写 `#refs/tags/…`，那样拿到的是
annotated tag 对象而不是 commit）：

```bash
dsh plugin --profile headless add \
  'github:ccwssy/dsh-plugins#dsh-agent-preset-qingyu@1.0.3&path:/packages/agent-preset'
```

## 安装

单仓多包用 pnpm 的 `#path:` 子目录语法，`dsh plugin` 只是 pnpm 转发器所以直接支持：

```bash
export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"

dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/agent-preset'
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/plugin-turn-guard'
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/dispatch-hub'
dsh plugin --profile web add 'github:ccwssy/dsh-plugins#path:/packages/workspace-bump'
```

装 `headless` profile 时把 `--profile web` 换成 `--profile headless`（`dispatch-hub`
只对 web 进程有意义，装进 headless 不会生效）。

本地开发时用 `file:` 更省事（注意：`file:` 是**拷贝副本不是软链**，改源码后必须
`rm -rf node_modules/<pkg> && pnpm install` 才会生效）：

```bash
dsh plugin --profile web add 'file:/path/to/dsh-plugins/packages/agent-preset'
```

**代价**：四个包指向同一个仓，pnpm 按 commit 取 tarball，所以任一个包发版会让其余包的 lock
指向同一快照。好处是版本天然对齐，坏处是不能只更新一个而不动其它。

## 目录约定

```
dsh-plugins/
├── packages/<包名>/           # 各包，结构与合并前一致
│   ├── package.json          # name 决定装出来的目录名，不是子目录名
│   ├── cordis.patch.yml      # dsh 插件行声明（bundle patch）
│   ├── locale/{en,zh}.json   # 插件管理器卡片文案
│   ├── icon.svg              # 插件管理器图标
│   └── README.md / CHANGELOG.md / VERSION
└── .gitignore
```

每个包**独立可读**：包内自带 `README.md` / `CHANGELOG.md` / `VERSION` / `cordis.patch.yml`，
脱离本仓也能单独发布。`dispatch-hub` 另有中英双份文档（`README.en.md` / `CHANGELOG.en.md`）
与 `LICENSE`。

## 测试

各包自带 `node --test` 用例，在包目录内直接跑（用例文件自动发现）：

```bash
cd packages/plugin-turn-guard && npm test     # 各 JS 包预设 scripts.test（workspace-bump 含单测）
node --test packages/dispatch-hub/test/       # dispatch-hub 的测试统一在包内 test/（仓根亦可复跑）
cd packages/dispatch-hub && make test         # 或走 Makefile 目标
```

## 版本与发布

单仓多包 ≠ 单版本。每个包各自独立发版。

| 规矩 | 要求 |
|---|---|
| 版本源头 | `packages/<pkg>/VERSION` 与 `package.json` 的 `version` 必须**同值**，纯 `x.y.z`（禁 `v` 前缀） |
| tag 形态 | `<包名>@<x.y.z>`，如 `dsh-dispatch-hub@1.0.0` |
| **禁止** | 打裸 `v1.x.y` 仓库级 tag |
| 历史 tag | `v1.0.1` / `v1.0.2` 保留不动，语义等同 `dsh-agent-preset-qingyu@1.0.1` / `@1.0.2` |

**为什么禁止仓库级 tag**：单仓多包时它会被下游当成**每个包**的目标版本。实测后果——插件页曾把
`dsh-guard-turn-complete 0.2.1` 与 `dsh-dispatch-hub 1.0.0` 全部标成「可升级到 v1.0.2」（那是
`dsh-agent-preset-qingyu` 的版本号）。按其升级会把包跳级装成错的东西，且三份包撞成同一个
版本号，事后无法从版本号判断装的是哪一版。

发版：push 到 `main` 后由 `.github/workflows/auto-tag.yml` 自动补 tag——它读每个包的
`package.json` 版本，只打**远端还没有**的 tag，**绝不移动已发布的 tag**。本地可先预览：

```bash
node scripts/auto-tag.mjs            # dry-run
node scripts/auto-tag.mjs --apply    # 手动补（CI 之外）
```

它只覆盖当前 `HEAD` 的版本；发版跳过的中间版本（如 1.0.3 直接到 1.0.5，1.0.4 无 tag）人工补：

```bash
PKG=dsh-dispatch-hub                     # 包名，非目录名
DIR=$(python3 -c "import json,glob;print([f.split('/')[1] for f in glob.glob('packages/*/package.json') if json.load(open(f))['name']=='$PKG'][0])")
V=$(cat "packages/$DIR/VERSION")
git tag -a "$PKG@$V" -m "$PKG $V"
git push origin "$PKG@$V"
```

## 许可证

各包均为 MIT。
