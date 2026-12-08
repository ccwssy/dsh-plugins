// LSP 强判据 fixture —— Go。
//
// 断言「goToDefinition 返回的行号 == TARGET_LINE」，不是「返回非空」。
// 弱判据拦不住 server 把定义跳回引用点自身的情况。
//
// 需要有 go.mod 才是有效包；本目录自带一份，server 才能正常索引。

package fixture

// TARGET_LINE 是 target 函数定义所在行（1-based），改本文件须同步。
const TARGET_LINE = 4

const intermediate = "indirect"

func target() string {
	return intermediate
}

func Probe() string {
	return target()
}
