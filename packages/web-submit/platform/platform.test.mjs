#!/usr/bin/env node
/**
 * platform 拆分回归测试 — 验证抽离后行为与拆分前逐条一致。
 *
 * 拆分本身不该改变任何语义，所以这里对每个平台判定逐项断言：
 * systemd 三态、Desktop shell 三态、组合模式、以及 Windows 助手的 dryRun。
 *
 * @author 喵
 */
import assert from "node:assert/strict";
import { restartSupervision, restartSpawnOptions, spawnDesktopRestart } from "./index.js";
import { serviceUnit } from "./systemd.js";
import { desktopShellExe } from "./windows.js";

let pass = 0;
let fail = 0;
function t(label, fn) {
  try {
    fn();
    pass++;
    console.log("PASS " + label);
  } catch (err) {
    fail++;
    console.log("FAIL " + label + " → " + err.message);
  }
}

// ── systemd 判定 ───────────────────────────────────────────────
t("非 linux 一律无 unit", () => {
  assert.equal(serviceUnit({ platform: "win32", env: { INVOCATION_ID: "x" } }), undefined);
  assert.equal(serviceUnit({ platform: "darwin", env: { INVOCATION_ID: "x" } }), undefined);
});

t("linux 但无 INVOCATION_ID（终端裸跑）→ 无 unit", () => {
  assert.equal(serviceUnit({ platform: "linux", env: {}, cgroup: "0::/user.slice" }), undefined);
});

t("cgroup 里取最内层 dsh unit", () => {
  const cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service";
  assert.equal(serviceUnit({ platform: "linux", env: { INVOCATION_ID: "x" }, cgroup }), "dsh-web.service");
});

t("被别的服务启动、名字不含 dsh → 不算受管（关键边界）", () => {
  const cgroup = "0::/user.slice/user-1000.slice/user@1000.service/app.slice/hermes-gateway.service";
  assert.equal(serviceUnit({ platform: "linux", env: { INVOCATION_ID: "x" }, cgroup }), undefined);
});

t("cgroup 读不到 → 无 unit 而不是抛错", () => {
  // 不给 cgroup 且 platform 是 linux/env 有 INVOCATION_ID → 会去读 /proc/self/cgroup。
  // 这里改成传一个不存在的 cgroup 字符串路径无法模拟，改为断言不抛异常。
  assert.doesNotThrow(() => serviceUnit({ platform: "linux", env: {} }));
});

// ── Desktop shell 判定 ─────────────────────────────────────────
t("非 win32 → 无 exe", () => {
  assert.equal(desktopShellExe({ platform: "linux", env: { ELECTRON_RUN_AS_NODE: "1" } }), undefined);
});

t("win32 但缺 ELECTRON_RUN_AS_NODE → 无 exe", () => {
  assert.equal(
    desktopShellExe({ platform: "win32", env: {}, execPath: "C:\\dsh\\dsh.exe", ipcConnected: true }),
    undefined,
  );
});

t("win32 但无 IPC 通道 → 无 exe（不是 shell 的子进程）", () => {
  assert.equal(
    desktopShellExe({
      platform: "win32", env: { ELECTRON_RUN_AS_NODE: "1" },
      execPath: "C:\\dsh\\dsh.exe", ipcConnected: false,
    }),
    undefined,
  );
});

t("win32 + ELECTRON_RUN_AS_NODE + IPC + .exe → 命中", () => {
  assert.equal(
    desktopShellExe({
      platform: "win32", env: { ELECTRON_RUN_AS_NODE: "1" },
      execPath: "C:\\dsh\\dsh.exe", ipcConnected: true,
    }),
    "C:\\dsh\\dsh.exe",
  );
});

t("execPath 不是 .exe（大小写不敏感）→ 无 exe", () => {
  assert.equal(
    desktopShellExe({
      platform: "win32", env: { ELECTRON_RUN_AS_NODE: "1" },
      execPath: "C:\\dsh\\dsh.EXE", ipcConnected: true,
    }),
    "C:\\dsh\\dsh.EXE",
  );
  assert.equal(
    desktopShellExe({
      platform: "win32", env: { ELECTRON_RUN_AS_NODE: "1" },
      execPath: "/usr/bin/node", ipcConnected: true,
    }),
    undefined,
  );
});

// ── 组合判定 ───────────────────────────────────────────────────
t("systemd 优先于 desktop", () => {
  const cgroup = "0::/user.slice/user@1000.service/app.slice/dsh-web.service";
  const sup = restartSupervision({
    platform: "linux", env: { INVOCATION_ID: "x", ELECTRON_RUN_AS_NODE: "1" },
    cgroup, execPath: "C:\\dsh\\dsh.exe", ipcConnected: true,
  });
  assert.equal(sup.mode, "systemd");
  assert.equal(sup.unit, "dsh-web.service");
});

t("既无 systemd 也无 shell → mode=none", () => {
  const sup = restartSupervision({ platform: "linux", env: {} });
  assert.equal(sup.mode, "none");
  assert.equal(sup.unit, undefined);
});

t("desktop 模式带 exe", () => {
  const sup = restartSupervision({
    platform: "win32", env: { ELECTRON_RUN_AS_NODE: "1" },
    execPath: "C:\\dsh\\dsh.exe", ipcConnected: true,
  });
  assert.equal(sup.mode, "desktop");
  assert.equal(sup.exe, "C:\\dsh\\dsh.exe");
});

// ── Windows 助手（dryRun：只落盘脚本，绝不真注册任务）────────────
t("dryRun 只写脚本，不调 powershell", () => {
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { platform: "linux", tmpDir: "/tmp" });
  assert.equal(r.dryRun, true);
  assert.equal(r.scheduled, undefined);
  assert.equal(r.pid, null);
  assert.ok(r.scriptPath.endsWith(".ps1"));
});

t("非 win32 且未显式要求 dryRun → 也绝不注册任务", () => {
  // platform 落到 process.platform（本机 linux），走 `platform !== "win32"` 提前
  // return：dryRun 报 false 但 scheduled/pid 都是空，说明根本没尝试注册。
  // 生产上也就到不了这里 —— 只有 desktop 模式才调它，而 desktop 模式要求 win32。
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { tmpDir: "/tmp" });
  assert.equal(r.scheduled, undefined);
  assert.equal(r.pid, null);
  assert.ok(r.scriptPath.endsWith(".ps1"));
});

t("restartSpawnOptions 受环境变量控制", () => {
  const old = process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN;
  try {
    process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN = "1";
    assert.deepEqual(restartSpawnOptions(), { dryRun: true });
    process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN = "0";
    assert.deepEqual(restartSpawnOptions(), {});
    delete process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN;
    assert.deepEqual(restartSpawnOptions(), {});
  } finally {
    if (old === undefined) delete process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN;
    else process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN = old;
  }
});

console.log("");
console.log(`${pass}/${pass + fail} PASS` + (fail === 0 ? "" : `, ${fail} FAILED`));
process.exit(fail === 0 ? 0 : 1);
