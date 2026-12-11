#!/usr/bin/env node
// packcheck.mjs —— 打包清单防回归检查。
//
// 为什么需要它：`files` 漏一项，插件装到别的机器就 import 失败，而所有单测
// 照样全绿（单测直连源码，根本不走打包产物）。
// v0.6.5 就是这么翻车的：`files` 缺 `platform/`，而 index.js:245 硬依赖它。
//
// 唯一可靠的判据是「真打一次包，看清单里有没有」。所以这里就调 npm pack --dry-run。
//
// 用法：node packcheck.mjs   （或 make packcheck）
import { execFileSync } from "node:child_process";

// 必须出现在包里的文件。凡是 index.js 直接 import 的模块都要列，
// 否则「源码能跑、装完就崩」的缺陷会从这道网漏过去。
const REQUIRED = [
  "index.js",
  "a2a.js",
  "a2a-server.js",
  "a2a-tool.js",
  "approvals-host.js",
  "security-gates.js",
  "client.js",
  "cordis.patch.yml",
  "platform/index.js",
  "platform/systemd.js",
  "platform/windows.js",
];

let out;
try {
  out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
} catch (e) {
  console.error("packcheck FAIL: npm pack 执行失败：" + e.message);
  process.exit(1);
}

let files;
try {
  files = JSON.parse(out)[0].files.map((f) => f.path);
} catch (e) {
  console.error("packcheck FAIL: 解析 npm pack 输出失败：" + e.message);
  process.exit(1);
}

const have = new Set(files);
const missing = REQUIRED.filter((r) => !have.has(r));
if (missing.length) {
  console.error("packcheck FAIL —— 以下文件不在打包清单里：");
  for (const m of missing) console.error("  缺 " + m);
  console.error("修法：在 package.json 的 files 里补上对应条目（目录会递归包含）。");
  process.exit(1);
}

// 顺带报一下 platform/ 实际进包了几个，便于人工确认没漏子文件。
const plat = files.filter((f) => f.startsWith("platform/"));
console.log(`packcheck OK —— 包内 ${files.length} 个文件，platform/ ${plat.length} 个：`);
for (const p of plat) console.log("  " + p);
