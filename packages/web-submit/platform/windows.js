/**
 * dsh Desktop shell supervision facts (Windows).
 *
 * The Desktop shell owns a crash-recovery dialog: a non-zero host exit pops up
 * "startup failed" instead of relaunching, so a restart must be driven from
 * outside the process tree — see {@link spawnDesktopRestart}.
 *
 * @author 喵
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The Desktop shell executable when this process is the shell's own host child
 * (the shell's own executable, spawned with ELECTRON_RUN_AS_NODE + an IPC
 * channel).
 *
 * @param options - Overridable platform facts; every field defaults to the live
 *   process so tests can exercise the Windows branch on Linux.
 */
export function desktopShellExe(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const ipcConnected = options.ipcConnected ?? typeof process.send === "function";
  if (platform !== "win32") return void 0;
  if (env.ELECTRON_RUN_AS_NODE !== "1") return void 0;
  if (ipcConnected !== true) return void 0;
  if (typeof execPath !== "string" || !execPath.toLowerCase().endsWith(".exe")) return void 0;
  return execPath;
}

/**
 * PowerShell helper: wait for the HTTP 202 to flush, kill every process of the
 * shell executable (parent shell, this host child, renderers), then relaunch
 * the shell so it comes up on a fresh random port.
 *
 * ASCII-only on purpose — Windows PowerShell 5.1 reads script files with the
 * ANSI code page, so any non-ASCII byte (even in a comment) breaks the parse.
 *
 * `$Exe` is matched through `Get-CimInstance Win32_Process.ExecutablePath`
 * rather than `Get-Process.Path`: both work on 5.1, but the CIM field is the
 * documented one and also works when the process object cannot be opened.
 */
const WINDOWS_RESTART_SCRIPT = `param([string]$Exe, [string]$Log, [string]$Task)
$ErrorActionPreference = 'Continue'
function W([string]$m) { try { Add-Content -LiteralPath $Log -Value ((Get-Date).ToString('s') + ' ' + $m) -Encoding UTF8 } catch {} }
W "start exe=$Exe pid=$PID"
Start-Sleep -Milliseconds 1200
# Match on the executable path only, never on an image name: the shell's image
# name is a product detail that can change between releases, while $Exe is read
# from this process's own execPath.
function Targets() { @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ExecutablePath -eq $Exe }) }
$targets = Targets
W ("found=" + $targets.Count)
foreach ($p in $targets) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; W ("stop " + $p.ProcessId) }
  catch { W ("stop-fail " + $p.ProcessId + " " + $_.Exception.Message) }
}
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  if ((Targets).Count -eq 0) { break }
  Start-Sleep -Milliseconds 250
}
W ("left=" + (Targets).Count)
Start-Sleep -Milliseconds 800
try { Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -Parent $Exe); W "relaunched" }
catch { W ("relaunch-fail " + $_.Exception.Message) }
if ($Task -ne '') { try { schtasks /Delete /TN $Task /F | Out-Null; W "task-removed" } catch { W "task-remove-fail" } }
W "done"
`;

/**
 * Extra spawn facts for the Windows restart helper. `DSH_WEB_SUBMIT_RESTART_DRYRUN=1`
 * writes the helper script and answers 202 without relaunching anything — the
 * safe first check before letting a live Desktop shell be torn down.
 */
export function restartSpawnOptions() {
  const dryRun = ["1", "true", "yes", "on"].includes(
    String(process.env.DSH_WEB_SUBMIT_RESTART_DRYRUN || "").trim().toLowerCase(),
  );
  return dryRun ? { dryRun: true } : {};
}

/**
 * Start the Windows restart helper so that it outlives this process.
 *
 * Why a scheduled task and not a plain spawn: the Desktop shell puts itself and
 * every descendant into one Job Object, and killing the shell (which is exactly
 * what this restart has to do) terminates that whole Job. Measured on the real
 * machine — `spawn` with `detached: true` + `stdio: "ignore"` never even runs
 * PowerShell 5.1 (invalid stdio handles), and with real file handles or
 * `cmd /c start` it runs but dies with the parent. A process owned by Task
 * Scheduler is outside the Job, so it survives.
 *
 * Two details that made earlier attempts fail silently:
 * - The task must be registered for the *interactive* desktop user (SID +
 *   `LogonType Interactive`). An SSH session runs as a different account, and a
 *   task bound to that account never starts because it has no desktop session.
 * - It must be started with `Start-ScheduledTask`, not left to a trigger.
 *
 * @param exe - Desktop shell executable to kill and relaunch.
 * @param options - Overridable spawn/platform facts (tests run this off-Windows;
 *   `dryRun` only writes the script).
 * @returns The helper's script/log/task names, for the HTTP reply and triage.
 */
export function spawnDesktopRestart(exe, options = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = options.tmpDir ?? tmpdir();
  const scriptPath = join(dir, `dsh-web-submit-restart-${stamp}.ps1`);
  const logPath = join(dir, `dsh-web-submit-restart-${stamp}.log`);
  const taskName = `dsh-web-submit-restart-${stamp}`;
  writeFileSync(scriptPath, WINDOWS_RESTART_SCRIPT, "utf8");
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true || options.platform !== void 0;
  // Off Windows there is no powershell.exe; writing the script is the whole
  // contract for tests, and production never reaches this on another platform.
  if (platform !== "win32" || dryRun) return { scriptPath, logPath, taskName, pid: null, dryRun };

  const env = options.env ?? process.env;
  const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // A .cmd wrapper keeps the task action short (schtasks truncates long ones)
  // and gives the PowerShell exit a stable parent.
  const cmdPath = join(dir, `dsh-web-submit-restart-${stamp}.cmd`);
  writeFileSync(
    cmdPath,
    [
      "@echo off",
      `"${powershell}" -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}" -Exe "${exe}" -Log "${logPath}" -Task "${taskName}"`,
      "",
    ].join("\r\n"),
    "utf8",
  );

  // Register + start the task through one PowerShell invocation.
  //
  // The interactive account is this process's own user: the Desktop shell spawns
  // this host child inside the signed-in desktop session, so no user name is
  // hard-coded and no process needs to be guessed. A scheduled task registered
  // for anything other than that session (e.g. an SSH account) silently never
  // runs, which is exactly the failure this avoids.
  const launcher = [
    "$ErrorActionPreference='Stop'",
    "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
    `$a=New-ScheduledTaskAction -Execute '${cmdPath.replace(/'/g, "''")}' -WorkingDirectory '${dir.replace(/'/g, "''")}'`,
    // RunLevel must mirror this process's own elevation. Registering a
    // `Highest` task needs an elevated token; a Desktop shell launched by an
    // Interactive+Limited scheduled task is NOT elevated, and the register
    // fails with E_ACCESSDENIED (0x80070005) — silently, because the failure
    // is only a nonzero spawnSync status. Worse, the relaunched shell inherits
    // the task's level, so asking for `Highest` from a Limited shell is not
    // merely impossible, it is the wrong target state. Read the live token.
    "$elevated=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "$lvl=if($elevated){'Highest'}else{'Limited'}",
    "$p=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel $lvl",
    `Register-ScheduledTask -TaskName '${taskName}' -Action $a -Principal $p -Force | Out-Null`,
    `Start-ScheduledTask -TaskName '${taskName}'`,
    "Write-Output ('OK sid=' + $sid + ' level=' + $lvl)",
  ].join("; ");

  const registered = spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", launcher], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
    cwd: dir,
  });
  const out = String((registered.stdout || "") + (registered.stderr || "")).trim();
  const started = out.includes("OK sid=");
  if (!started) {
    console.warn("dsh-web-submit: could not schedule the restart helper: " + (out || "(no output)"));
  }
  return { scriptPath, logPath, taskName, pid: null, dryRun: false, scheduled: started, detail: out };
}
