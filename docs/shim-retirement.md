# 自研 shim 退役记录（2026-12-04）

> 作者：喵
> 依据：`docs/migration-plan-shim-to-official.md`（2026-12-02 方案）+ 本次实测
> 状态：**已完成**（P1–P4 全部落地）

---

## 为什么退役

自研 shim 是「把 `dsh headless "任务"` 转成 `POST /x/headless`」的一层包装，共 2875 行三实现
（`.sh` / `.py` / `.go`），外加 802 行契约探针与 192 行自造契约。它是**重实现官方已有能力**，
且缺一个关键功能：**没有 cancel** —— 派工停不掉，只能干等烧额度。

官方路径对照（实测细节见 `docs/official-paths-vs-shim.md`）：

| 能力 | 自研 shim | 官方路径 |
|---|---|---|
| 一次性执行 | `dsh headless "任务"` | `dsh --profile headless --json`（6 秒返回、退出码可靠） |
| 进 UI 可见 | 转 `POST /x/headless` | 直接调 `POST /x/headless` |
| 续轮 | 自造信封协议 | `--session-id`（前提：摘掉 `preset-mount.mjs`） |
| 取消 | ❌ 无 | ✅ CLI / SDK |

`sdk` profile + 常驻 SDK 进程已于 2026-12-02 投产，常驻/续轮/青羽三件一起解决，
shim 唯一「不可替代」的那一点也随之消失。

## 落地的四处改动

### 1. 代码（本仓 `packages/web-submit`，v0.6.10 → v0.6.11）

| 文件 | 处置 |
|---|---|
| `examples/headless-shim.sh` (341) | 删除 |
| `examples/headless-shim.py` (987) | 删除 |
| `examples/headless-shim.go` (745) | 删除 |
| `examples/headless-shim_unix.go` (111) | 删除 |
| `examples/headless-shim_windows.go` (89) | 删除 |
| `examples/shim-contract-probe.py` (802) | 删除 |
| `examples/SHIM-CONTRACT.md` (192) | 改名 `ARCHIVE-shim-contract.md`，条款作废、仅存证据 |
| `Makefile` | 删 Go 交叉编译目标，只留 `packcheck` / `test` |
| `package.json` `files` | 去掉 5 条 shim 条目，补 `examples/usage.mjs` |
| `README.md` / `README.en.md` | 删「装 shim」「Go/Python 版」「完工信封」三节 + 排障 2 行；安装节改「只需装插件」 |

插件本体（`index.js` / `a2a*.js` / `client.js` / `platform/`）**一行未动**，
能力零变化。单测 5 suites / 28 断言全绿，`packcheck` 通过（包内 22 文件）。

### 2. 本机部署位

`~/.local/bin/dsh`（shim 1.2.0，15.2 KB）已移为 `~/.local/bin/dsh.shim-archive`。
`type -a dsh` 现在首位是 npm 全局的真 CLI（`~/.npm-global/bin/dsh`，0.2.2-rc.5）。

`/x/headless` 端点近 14 天内调用量为 **0**（`journalctl --user -u dsh-web` 计数），
确认无存活依赖后再摘，不是凭推测。

### 3. 归档副本

`.internal/web-submit/shim-archive-20261204/`（`.internal/` 在 `.gitignore`，
**不进公开仓、不随包发布**）保存：三个实现 + 两个平台文件 + 契约 + 探针 + Makefile 原版
+ 本机部署的 `dsh.local-bin-archive`。要恢复直接 `cp` 回 `examples/` 并把
`package.json` `files` 与 README 段落还原。

### 4. 技能库

`dsh-administration` 已同步：`references/headless-shim-contract.md` 标为归档、
`references/shim-deployment.md` 标为归档、`SKILL.md` 的执行层选型段落改为官方三层。

## 行数对比

| 项 | 退役前 | 退役后 |
|---|---|---|
| `examples/` 下 shim 相关代码 | 2875 行（三实现 + 平台文件） | 0 |
| 契约探针 | 802 行 | 0 |
| 自造契约 | 192 行 | 0（归档保留） |
| `Makefile` | 75 行（Go 交叉编译） | 24 行（packcheck + test） |
| **合计删除** | **3870 行** | — |

## 调用方迁移

| 旧写法 | 新写法 |
|---|---|
| `dsh headless --permission danger-full-access -C /repo "任务"` | `~/.npm-global/bin/dsh --profile headless --json "任务"`，或 `curl -X POST 127.0.0.1:3080/x/headless -d '{...}'` |
| `dsh headless --wait-done 600 ...`（信封协议） | 官方 CLI 退出码即判据；或读 `/x/headless/status` 的 `turn/end.reason.kind` |
| `dsh-shim.exe -task ...`（Windows） | 同上 + 显式 `-base-url`；或官方 Windows CLI 全路径 |

cron / 脚本里若写死 `~/.local/bin/dsh` 而该文件已移走，会直接 `command not found` ——
这比静默走错路径好。已核过的调用点：`commandcode-key-sync.sh`（只改注释）、
`dsh-a2a-bridge.service`（用 `dsh-a2a` 二进制，不经过 shim）均不受影响。

## 回滚

```bash
cp /path/to/dsh-plugins/.internal/web-submit/shim-archive-20261204/headless-shim.sh \
   ~/.local/bin/dsh && chmod +x ~/.local/bin/dsh
```

仓内回滚：`git revert <本次 commit>`（v0.6.11 的改动全在一个 commit 里）。

---

落款：喵
