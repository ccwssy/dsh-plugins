# 打包与检查目标。
#
# 早先这里还有 dsh-shim 的 Go 交叉编译目标（build/all/windows/linux/darwin），
# 那套 in-house shim 已整体退役（0.6.11 起官方 `dsh --profile headless --json`
# 覆盖同等能力），构建目标随之删除。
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

# 单测入口：测试全部在 test/（1.0.0 合并后统一迁入），node --test 自动发现。
# （Go 版的 `go vet` 目标随 shim 一起删除。）
test:
	node --test
