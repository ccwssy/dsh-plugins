// LSP 强判据 fixture —— TypeScript。
//
// 断言「goToDefinition 返回的行号 == TARGET_LINE」，不是「返回非空」。
// 弱判据拦不住 server 把定义跳回引用自身那一行的情况，那样也会返回非空。
//
// 调用链做一层间接：probe() 里引用 target()，定义在 TARGET_LINE。

export const TARGET_LINE = 4;

export function target(): string {
  return INTERMEDIATE;
}

const INTERMEDIATE = 'indirect';

export function probe(): string {
  return target();
}
