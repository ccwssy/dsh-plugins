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
 *
 * Two hosts are involved, both on purpose:
 * 1. Task Scheduler starts `wscript.exe` (a GUI-subsystem host) which starts
 *    this helper with SW_HIDE. A console program started straight from a task
 *    gets a console window, and on Windows 11 the default terminal host shows
 *    one for it even with `-WindowStyle Hidden`.
 * 2. The helper relaunches the shell through `rundll32.exe` + `ShellExec_RunDLL`.
 *    Starting the shell as the helper's own child would give it the helper's
 *    console: the shell then holds the console open (its window outlives the
 *    restart) and a close event on that console terminates it.
 * Both hosts are GUI-subsystem processes that own no console, so nothing in
 * this chain can hand a console to the shell or keep one alive.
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
$targets = @(Targets)
W ("found=" + $targets.Count)
foreach ($p in $targets) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; W ("stop " + $p.ProcessId) }
  catch { W ("stop-fail " + $p.ProcessId + " " + $_.Exception.Message) }
}
$deadline = (Get-Date).AddSeconds(15)
while ((Get-Date) -lt $deadline) {
  if (@(Targets).Count -eq 0) { break }
  Start-Sleep -Milliseconds 250
}
W ("left=" + @(Targets).Count)
Start-Sleep -Milliseconds 800
# Relaunch through a console-free host (see the header comment). The pid of that
# host is logged: it is the new shell's parent, which is what makes "the shell is
# not a console host's child" checkable after the fact.
$hostExe = Join-Path $env:SystemRoot 'System32\\rundll32.exe'
W ("launch-host exe=" + $hostExe + " exists=" + (Test-Path -LiteralPath $hostExe))
$launcher = $null
try {
  $launcher = Start-Process -FilePath $hostExe -ArgumentList ('shell32.dll,ShellExec_RunDLL "{0}"' -f $Exe) -WorkingDirectory (Split-Path -Parent $Exe) -PassThru -ErrorAction Stop
  if ($launcher -eq $null) { W "relaunch-fail start-process returned no process (working directory missing?)" }
  else { W ("launch-host rundll32 pid=" + $launcher.Id) }
}
catch { W ("relaunch-fail " + $_.Exception.Message) }
if ($launcher -ne $null) {
  $deadline = (Get-Date).AddSeconds(15)
  $live = @()
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 250
    $live = @(Targets)
    if ($live.Count -gt 0) { break }
  }
  if (@($live).Count -gt 0) { W ("relaunched pid=" + ((@($live) | ForEach-Object { $_.ProcessId }) -join ',')) }
  else { W "relaunch-fail no process appeared" }
}
try { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction Stop; W "script-removed" }
catch { W ("script-remove-fail " + $_.Exception.Message) }
if ($Task -ne '') {
  try { Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction Stop; W "task-removed" }
  catch { W ("task-remove-fail " + $_.Exception.Message) }
}
W "done"
`;

/**
 * Launcher in front of {@link WINDOWS_RESTART_SCRIPT}, generated per restart.
 *
 * Task Scheduler runs it with `wscript.exe`, which is a GUI-subsystem process: it
 * owns no console, so the helper started from here with SW_HIDE never allocates
 * a console window. Starting the helper straight from the task does — on Windows
 * 11 the default terminal host opens a window for it even when the helper asks
 * for `-WindowStyle Hidden`. The launcher deletes itself once the helper is up.
 *
 * ASCII-only, like the helper (Windows Script Host reads it with the ANSI code
 * page).
 */
const WINDOWS_RESTART_LAUNCHER = `Option Explicit
Dim shell, fso
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
' Errors are handled here: under //B a failure must not pop a dialog, and it must
' still leave a line in the helper log -- otherwise a restart that never started
' looks exactly like one that is still starting.
On Error Resume Next
' 0 = SW_HIDE: the helper is a console program, keep its window out of sight.
shell.Run "COMMAND", 0, False
If Err.Number <> 0 Then
  fso.OpenTextFile("LOGPATH", 8, True, 0).WriteLine Now & " launcher-fail " & Err.Number & " " & Err.Description
  Err.Clear
End If
On Error GoTo 0
WScript.Sleep 2000
On Error Resume Next
fso.DeleteFile WScript.ScriptFullName, True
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

/** Wrap a value for a PowerShell command line (tasks and paths may hold spaces). */
function quote(value) {
  return '"' + value + '"';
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
  const scriptPath = join(dir, `dsh-dispatch-hub-restart-${stamp}.ps1`);
  const logPath = join(dir, `dsh-dispatch-hub-restart-${stamp}.log`);
  const taskName = `dsh-dispatch-hub-restart-${stamp}`;
  writeFileSync(scriptPath, WINDOWS_RESTART_SCRIPT, "utf8");
  const platform = options.platform ?? process.platform;
  const dryRun = options.dryRun === true || options.platform !== void 0;
  const env = options.env ?? process.env;
  const systemRoot = env.SystemRoot || env.windir || "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const wscript = join(systemRoot, "System32", "wscript.exe");
  const conhost = join(systemRoot, "System32", "conhost.exe");
  // The task action is wscript.exe running the launcher, which starts the helper
  // as a *headless* console: conhost --headless allocates a console with no window
  // at all. Pointing the task straight at powershell.exe (0.9.0) or at a .cmd
  // wrapper (before that) makes the task host allocate a console for a console
  // program: on Windows 11 the default terminal host opens a visible window for
  // it. SW_HIDE alone is not enough either — powershell is a console program, so a
  // console window gets created and then hidden, which still flashes on a cold
  // start (measured: 1 of 3 runs showed a visible console window).
  const helperCommand = [
    quote(conhost), "--headless",
    quote(powershell),
    "-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass",
    "-File", quote(scriptPath),
    "-Exe", quote(exe),
    "-Log", quote(logPath),
    "-Task", quote(taskName),
  ].join(" ");
  const launcherPath = join(dir, `dsh-dispatch-hub-restart-${stamp}.vbs`);
  const launcherBody = WINDOWS_RESTART_LAUNCHER.replace("COMMAND", helperCommand.replace(/"/g, '""')).replace(
    "LOGPATH",
    logPath.replace(/"/g, '""'),
  );
  writeFileSync(launcherPath, launcherBody, "utf8");
  const taskArguments = "//B //Nologo " + quote(launcherPath);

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
    "$a=New-ScheduledTaskAction -Execute '" + wscript.replace(/'/g, "''") +
      "' -Argument '" + taskArguments.replace(/'/g, "''") +
      "' -WorkingDirectory '" + dir.replace(/'/g, "''") + "'",
    // RunLevel must mirror this process's own elevation. Registering a
    // "Highest" task needs an elevated token; a Desktop shell launched by an
    // Interactive+Limited scheduled task is NOT elevated, and the register
    // fails with E_ACCESSDENIED (0x80070005) — silently, because the failure
    // is only a nonzero spawnSync status. Worse, the relaunched shell inherits
    // the task's level, so asking for "Highest" from a Limited shell is not
    // merely impossible, it is the wrong target state. Read the live token.
    "$elevated=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
    "$lvl=if($elevated){'Highest'}else{'Limited'}",
    "$p=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel $lvl",
    // -Hidden keeps a one-shot helper out of the task list; the helper itself is
    // a console program, so its *window* is what -WindowStyle Hidden above
    // suppresses. The time limit bounds a wedged helper: a task stuck Running
    // would leave the task entry — and whatever it holds open — alive forever.
    "$s=New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)",
    "Register-ScheduledTask -TaskName '" + taskName + "' -Action $a -Principal $p -Settings $s -Force | Out-Null",
    "Write-Output ('OK register sid=' + $sid + ' level=' + $lvl)",
    "Start-ScheduledTask -TaskName '" + taskName + "'",
    "Write-Output 'OK start'",
  ].join("; ");

  // Off Windows there is no powershell.exe; writing the script is the whole
  // contract for tests, and production never reaches this on another platform.
  // "command" is what would be run, so dryRun can be checked without a task.
  if (platform !== "win32" || dryRun) {
    return { scriptPath, logPath, taskName, pid: null, dryRun, command: launcher, launcherPath };
  }

  const registered = spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", launcher], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
    cwd: dir,
  });
  const out = String((registered.stdout || "") + (registered.stderr || "")).trim();
  // Two markers rather than one: a task that registers but never starts is a
  // different failure (start step) from one that never registers, and the reply
  // has to point at the step that actually failed.
  const scheduled = out.includes("OK register") && out.includes("OK start");
  if (!scheduled) {
    console.warn("dsh-dispatch-hub: could not schedule the restart helper: " + (out || "(no output)"));
  }
  return { scriptPath, logPath, taskName, pid: null, dryRun: false, scheduled, detail: out, launcherPath };
}
