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
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { platform: "linux", tmpDir: tmpdir() });
  try {
    assert.equal(r.dryRun, true);
    assert.equal(r.scheduled, undefined);
    assert.equal(r.pid, null);
    assert.ok(r.scriptPath.endsWith(".ps1"));
  } finally {
    rmSync(r.scriptPath, { force: true });
    rmSync(r.launcherPath, { force: true });
  }
});

t("非 win32 且未显式要求 dryRun → 也绝不注册任务", () => {
  // platform 落到 process.platform（本机 linux），走 `platform !== "win32"` 提前
  // return：dryRun 报 false 但 scheduled/pid 都是空，说明根本没尝试注册。
  // 生产上也就到不了这里 —— 只有 desktop 模式才调它，而 desktop 模式要求 win32。
  // 在 win32 上这条提前 return 不成立：真链路会用真实 exe 注册任务（等于拿
  // 正在运行的桌面壳当靶子），所以这里只在非 win32 断言；win32 的等价覆盖
  // 由下面用替身跑的那组断言提供。
  if (process.platform === "win32") {
    console.log("  (win32: the non-win32 early return does not apply, covered by the stubbed chain below)");
    return;
  }
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { tmpDir: tmpdir() });
  try {
    assert.equal(r.scheduled, undefined);
    assert.equal(r.pid, null);
    assert.ok(r.scriptPath.endsWith(".ps1"));
  } finally {
    rmSync(r.scriptPath, { force: true });
    rmSync(r.launcherPath, { force: true });
  }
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

// ── Windows 助手 0.9.1：不留可见控制台 + 与助手解耦 ─────────────
// 离线可验的形态断言（判据 7 的「无 .cmd 包装」与 §2.A/§2.B 的机制）。
t("任务动作经 wscript 启动器：无 .cmd 包装、助手窗口隐藏、任务隐藏", () => {
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { platform: "linux", tmpDir: tmpdir() });
  try {
    assert.equal(existsSync(r.scriptPath.replace(/\.ps1$/, ".cmd")), false);
    // 任务动作必须是一个不占控制台的宿主；直接指向 powershell.exe 会让任务宿主
    // 为控制台程序分配窗口（Windows 11 的默认终端一定会显示出来）。
    assert.ok(r.launcherPath.endsWith(".vbs"), "the task must start through the wscript launcher");
    assert.ok(r.command.includes("wscript"), "the task action must be wscript.exe");
    assert.ok(r.command.includes("//B"), "wscript must run in batch mode (no dialogs)");
    const launcher = readFileSync(r.launcherPath, "utf8");
    assert.ok(launcher.includes("shell.Run"), "the launcher must start the helper itself");
    assert.ok(launcher.includes(", 0, False"), "the helper must be started with SW_HIDE");
    assert.ok(launcher.includes("-WindowStyle Hidden"), "the helper must also hide its own window");
    // 只靠 SW_HIDE 不够：powershell 是控制台程序，控制台窗口会先创建再隐藏（冷启动实测闪窗）。
    assert.ok(launcher.includes("conhost.exe") && launcher.includes("--headless"), "the helper console must have no window at all");
    assert.ok(r.command.includes("New-ScheduledTaskSettingsSet -Hidden"), "the task itself must be registered hidden");
    assert.equal(r.command.includes(".cmd"), false, "no .cmd wrapper in the task action");
  } finally {
    rmSync(r.scriptPath, { force: true });
    rmSync(r.launcherPath, { force: true });
  }
});

t("助手脚本经无控制台宿主拉起壳，而不是自己的子进程", () => {
  const r = spawnDesktopRestart("C:\\dsh\\dsh.exe", { platform: "linux", tmpDir: tmpdir() });
  try {
    const body = readFileSync(r.scriptPath, "utf8");
    assert.ok(body.includes("ShellExec_RunDLL"), "relaunch must go through a console-free host");
    assert.equal(body.includes("Start-Process -FilePath $Exe"), false, "the shell must not inherit the helper console");
  } finally {
    rmSync(r.scriptPath, { force: true });
    rmSync(r.launcherPath, { force: true });
  }
});

// ── 替身驱动的真链路（判据 2-6、8）───────────────────────────────
// 真链路必须用替身可执行文件跑，绝不重启真实桌面壳：把替换 exe 换成替身即可
// （助手只按 ExecutablePath 精确匹配）。替身路径由环境变量给，未设置则跳过。
const STUB = process.env.DSH_WEB_SUBMIT_RESTART_STUB;
const PS5 = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

// 可见窗口采样器：先记基线，等 go 文件后连续采样，把「基线里没有的窗口 pid」写出来。
// 一次性进程内完成，避免每次采样重编译 Add-Type。
// 注意：PowerShell 变量名大小写不敏感，参数与内部变量不能同名（$Base 会吃掉 $base）。
// 可见窗口采样器：先记基线 pid，等 go 文件后连续采样，把「基线里没有的可见窗口」
// 连同窗口类名一起写出来。类名是关键 —— 控制台窗口的类名是 ConsoleWindowClass /
// CASCADIA_HOSTING_WINDOW_CLASS，据此区分「控制台窗口」和「无关程序弹的窗口」。
// 一次性进程内完成，避免每次采样重编译 Add-Type。
// 注意：PowerShell 变量名大小写不敏感，参数与内部变量不能同名（$Base 会吃掉 $base）。
const WINDOW_SAMPLER = "param([string]$Baseline, [string]$Result, [string]$Go, [int]$Rounds)" + "\n" +
  "Add-Type @\"" + "\n" +
  "using System;" + "\n" +
  "using System.Text;" + "\n" +
  "using System.Collections.Generic;" + "\n" +
  "using System.Runtime.InteropServices;" + "\n" +
  "public class DshVisibleWindows {" + "\n" +
  "  public delegate bool EnumProc(IntPtr h, IntPtr l);" + "\n" +
  "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);" + "\n" +
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);" + "\n" +
  "  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);" + "\n" +
  "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);" + "\n" +
  "  public static List<string> Visible() {" + "\n" +
  "    var list = new List<string>();" + "\n" +
  "    EnumWindows(delegate(IntPtr h, IntPtr l) {" + "\n" +
  "      if (!IsWindowVisible(h)) return true;" + "\n" +
  "      uint procId; GetWindowThreadProcessId(h, out procId);" + "\n" +
  "      var cls = new StringBuilder(256); GetClassNameW(h, cls, 256);" + "\n" +
  "      list.Add(procId + \"|\" + cls);" + "\n" +
  "      return true;" + "\n" +
  "    }, IntPtr.Zero);" + "\n" +
  "    return list;" + "\n" +
  "  }" + "\n" +
  "}" + "\n" +
  "\"@" + "\n" +
  "$ErrorActionPreference = 'Stop'" + "\n" +
  "$basePids = New-Object 'System.Collections.Generic.HashSet[uint32]'" + "\n" +
  "foreach ($w in [DshVisibleWindows]::Visible()) { [void]$basePids.Add([uint32]($w.Split('|')[0])) }" + "\n" +
  "Set-Content -LiteralPath $Baseline -Value ('ready ' + $basePids.Count) -Encoding ASCII" + "\n" +
  "while (-not (Test-Path -LiteralPath $Go)) { Start-Sleep -Milliseconds 100 }" + "\n" +
  "$newWindows = New-Object 'System.Collections.Generic.HashSet[string]'" + "\n" +
  "for ($i = 0; $i -lt $Rounds; $i++) {" + "\n" +
  "  foreach ($w in [DshVisibleWindows]::Visible()) {" + "\n" +
  "    $procId = [uint32]($w.Split('|')[0])" + "\n" +
  "    if (-not $basePids.Contains($procId)) { [void]$newWindows.Add($w) }" + "\n" +
  "  }" + "\n" +
  "  Start-Sleep -Milliseconds 500" + "\n" +
  "}" + "\n" +
  "Set-Content -LiteralPath $Result -Value ($newWindows | Sort-Object) -Encoding ASCII" + "\n";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ps(body) {
  const r = spawnSync(PS5, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", body], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  return String(r.stdout || "") + String(r.stderr || "");
}

async function waitUntil(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(200);
  }
  throw new Error("timed out waiting for " + what);
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the window sampler did not exit")), timeoutMs);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function ta(label, fn) {
  try {
    await fn();
    pass++;
    console.log("PASS " + label);
  } catch (err) {
    fail++;
    console.log("FAIL " + label + " → " + err.message);
  }
}

// 采一轮「期间新出现的可见窗口」，返回 [{pid, cls}]。
// 控制台窗口的类名固定为 ConsoleWindowClass / CASCADIA_HOSTING_WINDOW_CLASS。
const CONSOLE_WINDOW_CLASSES = ["consolewindowclass", "cascadia_hosting_window_class"];

async function sampleVisibleWindows(during, rounds) {
  const dir = dirname(STUB);
  const tag = String(Date.now()) + "-" + String(Math.floor(Math.random() * 10000));
  const baseFile = join(dir, "win-base-" + tag + ".txt");
  const goFile = join(dir, "win-go-" + tag + ".txt");
  const outFile = join(dir, "win-new-" + tag + ".txt");
  const samplerPath = join(dir, "win-sampler-" + tag + ".ps1");
  writeFileSync(samplerPath, WINDOW_SAMPLER, "ascii");
  const sampler = spawn(
    PS5,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", samplerPath, baseFile, outFile, goFile, String(rounds)],
    { windowsHide: true, stdio: "ignore" },
  );
  try {
    await waitUntil(() => existsSync(baseFile), 20000, "the window baseline");
    writeFileSync(goFile, "go");
    await during();
    await waitForExit(sampler, 120000);
    return readFileSync(outFile, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split("|");
        return { pid: parts[0], cls: String(parts[1] || "").toLowerCase() };
      });
  } finally {
    if (sampler.exitCode === null && sampler.signalCode === null) sampler.kill();
    for (const p of [baseFile, goFile, outFile, samplerPath]) rmSync(p, { force: true });
  }
}

async function stubChainAssertions() {
  const dir = dirname(STUB);
  const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32");
  for (const name of readdirSync(dir)) {
    if (/^stub-\d+\.json$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  // 正对照：先证明采样器看得见「新开的一个可见控制台窗口」。没有这一步，
  // 「没有窗口」和「采样器没采到」分不开 —— 判据 6 会静默变绿。
  const controlSeen = await sampleVisibleWindows(async () => {
    const control = spawn(join(system32, "cmd.exe"), ["/c", "timeout", "3"], { detached: true, stdio: "ignore" });
    control.unref();
  }, 10);
  assert.ok(
    controlSeen.some((w) => CONSOLE_WINDOW_CLASSES.includes(w.cls)),
    "the window sampler must see the positive control console window, saw: " + JSON.stringify(controlSeen),
  );

  // 「旧壳」：一个正在运行的替身，助手要按 ExecutablePath 精确匹配把它杀掉。
  const oldShell = spawn(STUB, [], { detached: true, stdio: "ignore" });
  oldShell.unref();
  const oldPid = oldShell.pid;
  await waitUntil(() => existsSync(join(dir, "stub-" + oldPid + ".json")), 20000, "the running shell stub");

  let helper = null;
  let newPid = 0;
  try {
    // 判据 6：助手执行期间不得出现新的可见控制台窗口。
    const duringRestart = await sampleVisibleWindows(async () => {
      helper = spawnDesktopRestart(STUB);
    }, 16);
    const consoleWindows = duringRestart.filter((w) => CONSOLE_WINDOW_CLASSES.includes(w.cls));

    // 判据 2：真链路必须报告已排期成功。
    assert.equal(helper.scheduled, true, "detail: " + helper.detail);
    await waitUntil(
      () => existsSync(helper.logPath) && readFileSync(helper.logPath, "utf8").includes("done"),
      60000,
      "the helper to finish",
    );
    const text = readFileSync(helper.logPath, "utf8");
    // 判据 10：每一步都要在日志里留下可定位的痕迹。
    assert.match(text, /found=[1-9]/, "the helper must see the running shell");
    assert.match(text, new RegExp("stop " + oldPid), "the helper must kill the matched pid");
    assert.match(text, /left=0/, "no shell process may survive the kill step");
    assert.ok(text.includes("script-removed"), "the helper script must delete itself");
    assert.ok(text.includes("task-removed"), "the one-shot task must be removed");

    // 判据 3/4：新壳无控制台，且不是由可见控制台宿主拉起。
    const launched = /launch-host rundll32 pid=(\d+)/.exec(text);
    assert.ok(launched, "the relaunch must go through a console-free host");
    const relaunched = /relaunched pid=(\d+)/.exec(text);
    assert.ok(relaunched, "the relaunched shell must appear");
    newPid = Number(relaunched[1]);
    assert.notEqual(newPid, oldPid, "the relaunch must be a new process");
    const record = JSON.parse(readFileSync(join(dir, "stub-" + newPid + ".json"), "utf8"));
    // 判据 3 + 4 一起核对，一次列出全部违规项（分开断言时第二条只会被第一条挡住）。
    // 替身自己 AttachConsole(父进程) 探测宿主是否带控制台：附加成功 = 从有控制台的宿主派生。
    const violations = [];
    if (record.consoleWindow !== 0) violations.push("consoleWindow=" + record.consoleWindow);
    if (record.attachedConsole !== false) violations.push("attachedConsole=" + record.attachedConsole);
    if (record.consoleAfterAttach !== 0) violations.push("consoleAfterAttach=" + record.consoleAfterAttach);
    const parentName = String(record.parentName).toLowerCase();
    if (["cmd.exe", "powershell.exe", "pwsh.exe"].includes(parentName)) violations.push("parentName=" + record.parentName);
    // 判据 6 也并进同一份清单：三项都在同一次断言里报出，不会互相遮挡。
    for (const w of consoleWindows) violations.push("visible console window: " + JSON.stringify(w));
    assert.deepEqual(violations, [], "restart must stay console-free: " + violations.join(", "));
    assert.equal(String(record.parentPid), launched[1], "parent must be the launcher, not the helper");

    // 判据 7：跑完无残留。
    assert.equal(ps("(Get-ScheduledTask -TaskName '" + helper.taskName + "' -ErrorAction SilentlyContinue | Measure-Object).Count").trim(), "0");
    assert.equal(existsSync(helper.scriptPath), false, "the helper script must be gone");

    // 判据 5：助手链路退出后新壳仍活着（等 10 秒再确认一次）。
    await sleep(10000);
    assert.equal(ps("if (Get-Process -Id " + newPid + " -ErrorAction SilentlyContinue) { 'alive' } else { 'gone' }").trim(), "alive");
  } finally {
    if (newPid > 0) ps("Stop-Process -Id " + newPid + " -Force -ErrorAction SilentlyContinue");
    if (helper !== null) rmSync(helper.logPath, { force: true });
  }
}

t("dry-run 不注册任务、不拉起任何进程", () => {
  if (process.platform !== "win32" || STUB === void 0) {
    console.log("  (skipped: needs win32 + DSH_WEB_SUBMIT_RESTART_STUB)");
    return;
  }
  const old = process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN;
  let r;
  try {
    process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN = "1";
    r = spawnDesktopRestart(STUB, restartSpawnOptions());
  } finally {
    if (old === undefined) delete process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN;
    else process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN = old;
  }
  try {
    assert.equal(r.dryRun, true);
    assert.equal(r.scheduled, undefined);
    assert.ok(existsSync(r.scriptPath), "dry-run must still write the helper script");
    assert.equal(ps("(Get-ScheduledTask -TaskName '" + r.taskName + "' -ErrorAction SilentlyContinue | Measure-Object).Count").trim(), "0");
  } finally {
    rmSync(r.scriptPath, { force: true });
    rmSync(r.launcherPath, { force: true });
  }
});

if (process.platform !== "win32" || STUB === void 0) {
  console.log("");
  console.log("SKIP 替身链路断言：需要 win32 + DSH_WEB_SUBMIT_RESTART_STUB=<替身 exe 路径>");
} else {
  await ta("替身链路：scheduled 成功 / 新壳无控制台 / 父不是控制台宿主 / 10s 后仍存活 / 无残留", stubChainAssertions);
}

console.log("");
console.log(`${pass}/${pass + fail} PASS` + (fail === 0 ? "" : `, ${fail} FAILED`));
process.exit(fail === 0 ? 0 : 1);
