# 打包与检查目标。
#
# 早先这里还有 dsh-shim 的 Go 交叉编译目标（build/all/windows/linux/darwin），
# 那套 shim 已随自研派工链路整体退役（见 docs/migration-plan-shim-to-official.md），
# 构建目标随之删除；归档副本在 .internal/web-submit/shim-archive-20261204/。
#
# 用法：
#   make packcheck        # 真打一次包，核对 files 清单
#   make test             # 跑单测（node --test）

.PHONY: packcheck test

# 打包清单防回归：files 漏一项，插件装到别的机器就 import 失败，
# 而所有单测照样全绿（它们直连源码，不走打包产物）。
# v0.6.5 就是因为 files 缺 platform/ 出的这类事故。
packcheck:
	node packcheck.mjs

# 单测入口：*.test.mjs 全在包根，node --test 自动发现。
# （Go 版的 `go vet` 目标随 shim 一起删除。）
test:
	node --test
