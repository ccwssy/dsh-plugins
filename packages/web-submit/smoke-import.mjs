// 门禁：index.js 内部调用的平台函数，必须在本模块作用域真正绑定。
//
// 为什么需要它：`export { x } from "./m.js"` 是**转发导出**，外部 import 能拿到 x，
// 但本模块作用域里没有 x 这个绑定 —— 本文件调用 x() 会抛
// `ReferenceError: x is not defined`。单测直连 platform/ 全绿也发现不了。
//
// 两个已知假绿陷阱（都实测踩过）：
//   1. 用 `import * as m from "./index.js"; m.x()` 验 —— 那是外部视角，转发导出
//      照样可见，门禁会绿。必须做静态绑定分析。
//   2. 正则直接扫原文 —— 会匹配到**注释里**的示例 `export { x } from "./m.js"`。
//      必须先剥注释与字符串，再分析。
//
// @author 喵
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(here, "index.js"), "utf8");

/**
 * 剥掉注释与字符串字面量，只留可执行代码。
 * 顺序要紧：先块注释，再行注释，最后字符串（否则字符串里的 `//` 会被当注释）。
 */
function stripNonCode(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      out += " ";
      continue;
    }
    if (c === "/" && d === "/") {
      const end = src.indexOf("\n", i + 2);
      i = end < 0 ? n : end;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === quote) { i += 1; break; }
        i += 1;
      }
      out += '""';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

// 分析用：已剥注释/字符串的代码
const code = stripNonCode(raw);
// 声明/导入用：同样用剥过的副本，避免注释里的示例污染
const decl = code;

const failures = [];

// 1) 转发导出名：export { a, b } from "..." —— 不创建本地绑定
const reExportNames = new Set();
for (const m of decl.matchAll(/export\s*\{([^}]*)\}\s*from\s*""/g)) {
  for (const part of m[1].split(",")) {
    const name = part.trim().split(/\s+as\s+/)[0].trim();
    if (name) reExportNames.add(name);
  }
}

// 2) 本模块真正 import 进来的名字
const importedNames = new Set();
for (const m of decl.matchAll(/import\s*\{([^}]*)\}\s*from\s*""/g)) {
  for (const part of m[1].split(",")) {
    const bits = part.trim().split(/\s+as\s+/);
    const name = (bits[1] || bits[0] || "").trim();
    if (name) importedNames.add(name);
  }
}
for (const m of decl.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from\s*""/g)) importedNames.add(m[1]);

// 3) 本模块内声明的绑定
const declared = new Set();
for (const m of decl.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of decl.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of decl.matchAll(/(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);

// 4) 逐个转发导出名：本地没绑定却被当函数调用 → ReferenceError
for (const name of reExportNames) {
  if (importedNames.has(name) || declared.has(name)) continue;
  const call = new RegExp(`(^|[^.\\w$])${name}\\s*\\(`, "m");
  if (call.test(code)) {
    failures.push(
      `${name}：只做了转发导出（export { ... } from），本模块作用域无绑定，但内部调用了它 → 运行时 ReferenceError`,
    );
  }
}

console.log(`扫描：转发导出 ${reExportNames.size} 个 / 本地 import ${importedNames.size} 个 / 本地声明 ${declared.size} 个`);

if (failures.length === 0) {
  console.log("PASS 转发导出的符号在本地都有真绑定");
  process.exit(0);
}
for (const f of failures) console.log("FAIL " + f);
console.log(`\n${failures.length} 项失败`);
process.exit(1);
