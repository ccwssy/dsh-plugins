"""LSP 强判据 fixture —— Python。

断言的不是「goToDefinition 返回非空」，而是「返回的行号 == 规格里的 expectLine」。
弱判据拦不住一种真实的坏情况：server 把定义跳回引用自身那一行（或跳到同名的
import 行）也会返回非空结果，弱断言照样通过。

行号一律 **0-based**（LSP 协议口径）。本文件当前布局：
    第 15 行  def target():          ← 定义（expectLine）
    第 22 行  return target()        ← 引用（探活的 from 坐标）
改本文件时，scripts/lsp-probe.mjs 里 py 的 from / expectLine 必须同步。
"""

INTERMEDIATE = 'indirect'


def target():
    """goToDefinition 应当跳到本函数名所在行（第 16 行）。"""
    return INTERMEDIATE


def probe():
    """调用点：对 target 的引用在下一行（第 26 行）。"""
    return target()
