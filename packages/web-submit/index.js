/**
 * dsh-web-submit — DeepSeek Harness plugin.
 *
 * Lets an external command line (or any HTTP client) run a task through the
 * LIVE dsh web process instead of a separate headless process:
 *
 *   POST /x/headless            { task, cwd?, preset?, mode?, permission?,
 *                                 provider?, model?, reasoningEffort?,
 *                                 sessionId? } -> { sessionId, model, reused }
 *
 *   `sessionId` 存在且该会话仍存活时，任务追加到这个已有会话（历史延续），
 *   返回 `reused: true`；会话已不存在则新建一个，并返回
 *   `replyToSession: "session-not-found"` 让调用方知道退化发生了。
 *   不传 `sessionId` 就是老行为：每次都新建会话。
 *   GET  /x/headless/status     ?sessionId=...  -> latest session events
 *   GET  /x/headless/events     ?sessionId=...  -> SSE live event stream
 *   GET  /x/headless/health                     -> plugin and credential state
 *
 * Because the session is created inside the web process itself, the Web UI
 * shows it in real time (same session store, same event stream), and
 * permission / approval questions appear in the Web UI for the user.
 *
 * Authentication. Since dsh 0.2.1-alpha.4 the /api RPC surface is fenced by
 * Connection.admit(), which requires the signed cookie minted from the
 * process launch token, and that token is process-local and never written to
 * disk. A plugin living inside the process therefore asks the connection
 * service for the tokenized URL (HostConnectionService.authenticatedUrl),
 * exchanges it once at /connect, and replays the resulting cookie on every
 * /api request. On harnesses whose /api is open on loopback the exchange is
 * skipped and requests go out bare, so the plugin keeps working there too.
 *
 * Loopback requests only (127.0.0.1 / localhost).
 */
import z from "@deepseek-ai/schemastery";
import { mountA2A } from "./a2a.js";
import { startA2AServer } from "./a2a-server.js";
import { registerA2ATool } from "./a2a-tool.js";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const name = "dsh-web-submit";

export const inject = ["webServer"];

/**
 * Verified dsh range. dsh's own plugin loader evaluates the same constraint
 * from this package's `dsh.engines.dsh` and refuses an incompatible install,
 * so this constant is the single source for both the manifest range and the
 * runtime check below (which catches a host that changed under an installed
 * plugin).
 */
export const SUPPORTED_DSH_RANGE = ">=0.2.1-alpha.4 <0.3.0";

/**
 * `.volatile()` makes a settings-card write take effect without re-mounting the
 * plugin (schemastery >= 3.18.3). Older hosts return the plain field, which
 * still works — the value is then only re-read when the plugin re-applies.
 */
export function applyVolatile(field) {
  return typeof field?.volatile === "function" ? field.volatile() : field;
}

/**
 * Read a config field that may be a volatile reference (`.get()`) or a plain
 * value. Any failure reads as undefined so callers fall back to their default.
 */
export function readVolatile(ref) {
  try {
    if (ref !== null && typeof ref === "object" && typeof ref.get === "function") return ref.get();
    return ref;
  } catch {
    return void 0;
  }
}

export const Config = z.object({
  routePrefix: z.string().default("/x"),
  maxBodyBytes: z.number().default(1_048_576),
  pollIntervalMs: z.number().default(1500),
  /** Permission preset applied to submitted sessions without a body override. */
  defaultPermission: z.string().default(""),
  /** Submit anyway when the host dsh is outside SUPPORTED_DSH_RANGE. */
  allowUnsupportedDsh: z.boolean().default(false),
  /**
   * Transport: "auto" (probe), "gateway", or "api". Volatile so the settings
   * card's write is visible to this process without re-mounting the plugin.
   */
  transport: applyVolatile(z.string().default("auto")),
  /** URL prefix of the A2A v1.0 surface mounted next to /x. */
  a2aPrefix: z.string().default("/a2a"),
  /** Mount the A2A surface at all; /x keeps working either way. */
  a2aEnabled: z.boolean().default(true),
  /** Permission preset for A2A sessions; empty means "use defaultPermission". */
  a2aDefaultPermission: z.string().default(""),
  /**
   * Default agent preset for A2A-submitted sessions.
   *
   * Empty = the harness applies its own registry default, which is the
   * behaviour this surface had before the field existed. A value names a preset
   * some plugin registered; individual messages can override it
   * (`params.agentPreset` or `message.metadata.agentPreset`) and an explicit
   * `""` there means "harness default for this one message".
   */
  a2aAgentPreset: z.string().default(""),
  /** Upper bound for one synchronous A2A wait, aligned with the bridge timeout. */
  a2aMaxWaitMs: z.number().default(1_700_000),
  /**
   * 独立 A2A 监听：host（默认 0.0.0.0，跨机可达）与 port（默认 19912，0 = 关闭）。
   * 宿主的 ctx.webServer 只绑 loopback，跨机 A2A 必须由插件自己开监听。
   */
  a2aListenHost: z.string().default("0.0.0.0"),
  a2aListenPort: z.number().default(19912),
  /** 独立监听的 Bearer token；空则读 DSH_A2A_TOKEN。都为空则不启动监听（fail closed）。 */
  a2aToken: z.string().default(""),
  /**
   * a2a_call 工具的对端表：{ name: { url, token?, tokenFile? } }。
   * 改这里即可增删对端，不再依赖任何 shell 脚本里的硬编码 token。
   */
  a2aPeers: z.dict(
    z.object({
      url: z.string(),
      token: z.string().default(""),
      tokenFile: z.string().default(""),
    }),
  ).default({}),
  /** 单次对端调用超时（毫秒）。一次 agent turn 可能跑几分钟，默认 10 分钟。 */
  a2aPeerTimeoutMs: z.number().default(600000),
});

/** Parse `1.2.3` / `v1.2.3-rc.4`; undefined when the text is not a version. */
export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(text ?? "").trim());
  if (match === null) return void 0;
  return {
    nums: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === void 0 ? [] : match[4].split("."),
  };
}

/** Semver ordering (numeric parts, then prerelease; a release outranks its prereleases). */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === void 0 || right === void 0) return void 0;
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] < right.nums[i] ? -1 : 1;
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;
  const length = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < length; i += 1) {
    const p = left.pre[i];
    const q = right.pre[i];
    if (p === void 0) return -1;
    if (q === void 0) return 1;
    const pNumeric = /^\d+$/.test(p);
    const qNumeric = /^\d+$/.test(q);
    if (pNumeric && qNumeric) {
      const delta = Number(p) - Number(q);
      if (delta !== 0) return delta < 0 ? -1 : 1;
      continue;
    }
    if (pNumeric) return -1;
    if (qNumeric) return 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** Whether a dsh version falls inside SUPPORTED_DSH_RANGE. */
export function satisfiesDsh(version) {
  const low = compareVersions(version, "0.2.1-alpha.4");
  const high = compareVersions(version, "0.3.0");
  return low !== void 0 && high !== void 0 && low >= 0 && high < 0;
}

function readManifest(file) {
  try {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    return typeof manifest.version === "string" ? manifest : void 0;
  } catch {
    return void 0;
  }
}

/**
 * Best-effort host dsh version. `DSH_VERSION` wins (containers, Desktop);
 * otherwise walk up from the launching entry point (the npm/pnpm `dsh` shim
 * resolves into `<...>/@deepseek-ai/dsh/lib/bin.js`), then try package
 * resolution. undefined means unknown — callers must not block on it.
 */
export function detectDshVersion() {
  const fromEnv = process.env.DSH_VERSION;
  if (typeof fromEnv === "string" && parseVersion(fromEnv) !== void 0) return fromEnv.trim();

  const starts = [];
  const entry = process.argv[1];
  if (typeof entry === "string" && entry !== "") {
    try {
      starts.push(realpathSync(entry));
    } catch {
      starts.push(entry);
    }
  }
  for (const start of starts) {
    let dir = dirname(start);
    for (let depth = 0; depth < 6; depth += 1) {
      const manifest = readManifest(join(dir, "package.json"));
      if (manifest !== void 0 && manifest.name === "@deepseek-ai/dsh") return manifest.version;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  try {
    const resolved = import.meta.resolve?.("@deepseek-ai/dsh/package.json");
    if (typeof resolved === "string" && resolved.startsWith("file:")) {
      const manifest = readManifest(decodeURIComponent(new URL(resolved).pathname));
      if (manifest !== void 0 && manifest.name === "@deepseek-ai/dsh") return manifest.version;
    }
  } catch {
    // not resolvable from a profile install — version stays unknown
  }
  return void 0;
}


/**
 * The systemd unit this process runs under, or undefined when nothing will
 * relaunch it. The restart endpoint kills the process, so it must first know
 * that something will bring it back — a bare `dsh web` in a terminal would
 * simply be gone.
 *
 * @param options - Overridable platform/env facts; defaults to the live process.
 */
export function serviceUnit(options = {}) {
  const platform = typeof options === "string" ? options : (options.platform ?? process.platform);
  const env = typeof options === "string" ? process.env : (options.env ?? process.env);
  if (platform !== "linux") return void 0;
  if (env.INVOCATION_ID === void 0) return void 0;
  let cgroup;
  try {
    cgroup = typeof options === "string" || options.cgroup === void 0
      ? readFileSync("/proc/self/cgroup", "utf8")
      : options.cgroup;
  } catch {
    return void 0;
  }
  // The innermost unit wins: the path also names the user manager
  // (user@1000.service) and every slice in between.
  const units = [...String(cgroup).matchAll(/([\w@.\-]+\.service)/g)];
  const unit = units.length === 0 ? void 0 : units[units.length - 1][1];
  // A process merely STARTED BY some other service (an agent shell running
  // `dsh web` inside hermes-gateway.service) is not supervised: that unit
  // never relaunches it. Only a unit that is about dsh counts.
  if (unit === void 0 || !/dsh/i.test(unit)) return void 0;
  return unit;
}

/**
 * The Desktop shell executable when this process is the shell's own host child
 * (the Desktop shell's own executable, spawned with ELECTRON_RUN_AS_NODE + an IPC
 * channel). The shell owns a crash-recovery dialog: a non-zero host exit pops up
 * "startup failed" instead of relaunching, so the restart must be driven from
 * outside the process tree — that is what `spawnDesktopRestart` does.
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
 * How a restart of this process is carried out:
 * - `systemd`  — Linux service unit; exit 75 trips `Restart=on-failure`.
 * - `desktop`  — Desktop shell child; a detached helper kills the whole shell
 *                and relaunches it (the only path that does not pop the
 *                shell's fatal-error dialog).
 * - `none`     — nothing supervises this process; restarting it by hand is the
 *                only option.
 *
 * @param options - Platform facts forwarded to {@link serviceUnit} and
 *   {@link desktopShellExe}; omit for the live process.
 */
export function restartSupervision(options = {}) {
  const unit = serviceUnit(options.platform ?? process.platform);
  if (unit !== void 0) return { mode: "systemd", unit };
  const exe = desktopShellExe(options);
  if (exe !== void 0) return { mode: "desktop", unit: "desktop", exe };
  return { mode: "none", unit: void 0 };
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

/** Exported so the A2A surface applies the exact same loopback rule (R8). */
export function isLoopbackHost(host) {
  if (!host) return false;
  try {
    const u = new URL("http://" + host);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

/** Exported so the A2A surface reads bodies with the same limits and errors. */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/** Exported so the A2A surface answers with the same JSON writer. */
export function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * Type-only check for an optional body string: present means a non-empty
 * string (surrounding blanks stripped). Anything else is a caller mistake.
 */
function optionalString(value) {
  if (value === void 0 || value === null) return { present: false, ok: true, value: "" };
  if (typeof value !== "string") return { present: true, ok: false, value: "" };
  const trimmed = value.trim();
  return { present: true, ok: trimmed !== "", value: trimmed };
}

/** Every Set-Cookie the response carries, across Node versions. */
function readSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single === null ? [] : [single];
}

export async function apply(ctx, config) {
  const prefix = config.routePrefix.replace(/\/+$/, "");
  const HEADLESS = prefix + "/headless";
  const STATUS = prefix + "/headless/status";
  const EVENTS = prefix + "/headless/events";
  const HEALTH = prefix + "/headless/health";
  const ACTIVE = prefix + "/headless/active";
  const HISTORY = prefix + "/headless/history";
  const ADOPT = prefix + "/headless/adopt";
  const RESTART = prefix + "/headless/restart";

  // Host version gate: dsh's loader already refuses an install outside
  // `dsh.engines.dsh`; this catches a host swapped underneath a working
  // install. Unknown versions are reported, never blocked.
  const dshVersion = detectDshVersion();
  const dshCompatible = dshVersion === void 0 ? void 0 : satisfiesDsh(dshVersion);
  if (dshCompatible === false) {
    console.warn(
      "dsh-web-submit: host dsh " + dshVersion + " is outside the supported range " +
        SUPPORTED_DSH_RANGE + "; submissions are refused unless allowUnsupportedDsh is enabled",
    );
  }

  /** Signed browser/API credential for this process's /api surface, once minted. */
  let credential;
  let credentialExchange;

  function baseUrl() {
    const protocol = ctx.webServer.protocol ?? "http:";
    return protocol + "//127.0.0.1:" + ctx.webServer.port;
  }

  /**
   * Mint the /api credential from this process's own launch token: ask the
   * in-process connection service for the tokenized /connect URL, then keep
   * the cookie it sets. Returns false when the harness does not need one
   * (older 0.2.x, where /api is open on loopback).
   */
  async function exchangeCredential() {
    const connection = ctx.get("connection") ?? ctx.root?.get?.("connection");
    if (connection === void 0 || typeof connection.authenticatedUrl !== "function") return false;
    const connect = new URL("/connect", baseUrl());
    connect.searchParams.set("interactions", "answer");
    const res = await fetch(connection.authenticatedUrl(connect.href), {
      method: "GET",
      redirect: "manual",
    });
    if (res.status < 300 || res.status >= 400) {
      throw new Error("credential exchange failed: HTTP " + res.status);
    }
    const cookies = readSetCookies(res.headers)
      .map((value) => value.split(";")[0].trim())
      .filter(Boolean);
    if (cookies.length === 0) throw new Error("credential exchange returned no session cookie");
    credential = cookies.join("; ");
    return true;
  }

  function credentialReady() {
    if (credentialExchange === void 0) {
      credentialExchange = exchangeCredential().catch((error) => {
        credentialExchange = void 0;
        throw error;
      });
    }
    return credentialExchange;
  }

  /** One call to the harness's own /api surface, re-authenticating at most once. */
  async function apiFetch(path, init, retried = false) {
    const headers = { ...(init && init.headers) };
    if (credential !== void 0) headers.cookie = credential;
    const res = await fetch(baseUrl() + path, { ...init, headers });
    if (res.status === 401 && !retried) {
      credential = void 0;
      credentialExchange = void 0;
      await credentialReady();
      return apiFetch(path, init, true);
    }
    return res;
  }

  /**
   * Endpoint spelling each logical method is served under on this harness.
   * Old builds register "session.create"; current builds register the typert
   * spelling "session/create". The first successful call wins and is reused.
   */
  const wireEndpoints = new Map();

  /** Payload envelope: current builds wrap method arguments in { args }. */
  let wrapArgs = true;

  /**
   * Parameter name per method: the typert descriptor is stable per method but
   * has changed between releases ("request" up to 0.2.1-alpha.4, "_request"
   * from alpha.5), so it is negotiated once on the first descriptor error.
   */
  const wireParams = new Map();

  /** One RPC attempt against one exact endpoint spelling and envelope. */
  async function rpcOnce(method, endpoint, payload) {
    const used = wireParams.has(method) ? wireParams.get(method) : "request";
    const wrapped = used === null ? payload : { [used]: payload };
    const res = await apiFetch("/api/" + endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method: endpoint,
        payload: wrapArgs === true ? { args: wrapped } : wrapped,
      }),
    });
    const text = await res.text();
    if (res.status === 404) return { missing: true };
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(
        "/api/" + endpoint + " returned HTTP " + res.status + ": " +
          (text.trim().slice(0, 200) || "(empty body)"),
      );
    }
    const result = body && body.result;
    if (!result || !result.ok) {
      const error = result && result.error;
      const message = error && error.message;
      if (typeof message === "string") {
        // Envelope rejected: the harness wants the bare payload, not {args}.
        if (message.includes("plain-object args field")) return { envelope: "bare" };
        // Param name rejected: "missing \"request\"" / "missing \"_request\"".
        const miss = message.match(/missing\s+"([\w$]+)"/);
        if (miss !== null) return { param: miss[1] };
      }
      throw new Error(
        message ? message : JSON.stringify(error || body || "rpc failed"),
      );
    }
    return { value: result.value, used };
  }

  /**
   * Two transports into the harness:
   * - "gateway": in-process typert gateway (dsh >= 0.2.1-rc.2) — no HTTP hop and
   *   no /api credential, but it needs the Host's owner Peer;
   * - "api": the process's own /api surface with the signed cookie minted from
   *   the launch token (older harnesses, or a gateway that is not ready).
   * The choice is made lazily, once, and then fixed: replaying create/prompt on
   * the other transport could run one task twice.
   */
  let transport;

  const connectionService = () => ctx.get("connection") ?? ctx.root?.get?.("connection");
  const gatewayService = () => ctx.get("typertGateway") ?? ctx.root?.get?.("typertGateway");

  /** Ops escape hatch: accept an out-of-range host without editing the profile. */
  const allowUnsupported =
    config.allowUnsupportedDsh === true ||
    ["1", "true", "yes", "on"].includes(
      String(process.env.DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED || "").trim().toLowerCase(),
    );

  /**
   * `DSH_WEB_SUBMIT_TRANSPORT` overrides the plugin config (ops escape hatch).
   * Re-read on every call: `transport` is a volatile field, so a settings-card
   * write must be visible here without re-mounting the plugin.
   */
  function transportPreference() {
    const configured = readVolatile(config.transport);
    return String(process.env.DSH_WEB_SUBMIT_TRANSPORT || configured || "auto")
      .trim()
      .toLowerCase();
  }

  function gatewayReady() {
    const gateway = gatewayService();
    return (
      gateway !== void 0 &&
      typeof gateway.invoke === "function" &&
      connectionService()?.browserPeer !== void 0
    );
  }

  function pickTransport() {
    if (transport !== void 0) return transport;
    const preference = transportPreference();
    if (preference === "api") transport = "api";
    else if (preference === "gateway") transport = "gateway";
    else transport = gatewayReady() ? "gateway" : "api";
    return transport;
  }

  /** "session.page" -> { namespace: "session", method: "page" }. */
  function splitRemote(method) {
    const separator = method.includes("/") ? "/" : ".";
    const at = method.indexOf(separator);
    if (at <= 0) throw new Error("unsupported remote method: " + method);
    return { namespace: method.slice(0, at), method: method.slice(at + 1) };
  }

  /**
   * One Remote call through the in-process gateway. The owner Peer comes from
   * the Host connection service: invoke() asserts `peer.signal` and reads
   * `peer.principal`, and only an owner principal skips remote-access checks.
   */
  async function gatewayCall(method, payload) {
    const gateway = gatewayService();
    const peer = connectionService()?.browserPeer;
    if (gateway === void 0 || peer === void 0) {
      throw new Error("typert gateway is unavailable in this process");
    }
    const remote = splitRemote(method);
    const invoke = (field) =>
      gateway.invoke({
        peer,
        namespace: remote.namespace,
        method: remote.method,
        args: { [field]: payload },
      });
    try {
      return await invoke("request");
    } catch (error) {
      // The descriptor's request field was renamed once already (`_request`).
      if (String((error && error.message) || error).includes('missing "_request"')) return invoke("_request");
      throw error;
    }
  }

  /** One harness RPC over the selected transport. */
  async function rpc(method, payload) {
    if (pickTransport() === "gateway") return gatewayCall(method, payload);
    const known = wireEndpoints.get(method);
    const candidates =
      known !== void 0
        ? [known]
        : method.includes(".")
          ? [method, method.replaceAll(".", "/")]
          : [method];
    for (const endpoint of candidates) {
      // A descriptor complaint is corrected in place and retried immediately;
      // the per-endpoint cap (envelope flip + param fix + one spare) guarantees
      // the loop terminates even if the harness keeps rejecting.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await rpcOnce(method, endpoint, payload);
        if (outcome.missing === true) break;
        if (outcome.envelope !== void 0) {
          wrapArgs = !wrapArgs;
          continue;
        }
        if (outcome.param !== void 0) {
          wireParams.set(method, outcome.param);
          continue;
        }
        wireEndpoints.set(method, endpoint);
        if (!wireParams.has(method)) wireParams.set(method, outcome.used);
        return outcome.value;
      }
    }
    throw new Error(
      "/api/" + candidates.join(" and ") + ": not found or unsupported payload envelope",
    );
  }

  /** Inclusive log cut: a value at or beyond the newest sequence returns the tail. */
  const MAX_SEQ = 9007199254740991;

  /**
   * The Web UI groups sessions per workspace, so a session created with a bare
   * cwd never appears in its sidebar. Ask the workspace registry for the
   * workspace owning this path (creating it when absent) and cache its id;
   * harnesses without the workspace RPC return undefined and keep cwd creation.
   *
   * The registry call is a best-effort side channel, so a transient failure
   * used to degrade silently into a sidebar-invisible session. It now gets
   * two retries with a fixed backoff and a single warning line on total
   * failure, which callers surface to the client as workspace "unresolved".
   */
  const workspaceByPath = new Map();
  const WORKSPACE_ATTEMPTS = 3;
  const WORKSPACE_RETRY_DELAY_MS = 200;

  async function ensureWorkspace(path) {
    if (workspaceByPath.has(path)) return workspaceByPath.get(path);
    let lastError;
    for (let attempt = 1; attempt <= WORKSPACE_ATTEMPTS; attempt += 1) {
      try {
        const created = await rpc("workspace.create", { path });
        const workspaceId = created && created.workspace ? created.workspace.workspaceId : void 0;
        if (workspaceId !== void 0) {
          workspaceByPath.set(path, workspaceId);
          return workspaceId;
        }
        lastError = new Error("workspace.create returned no workspaceId");
      } catch (err) {
        lastError = err;
      }
      if (attempt < WORKSPACE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, WORKSPACE_RETRY_DELAY_MS));
      }
    }
    const message = String((lastError && lastError.message) || lastError);
    console.warn(
      "dsh-web-submit: no workspace resolved for " + path + " after " + WORKSPACE_ATTEMPTS +
        " attempts (" + message + "); the session is created with a bare cwd and stays " +
        "invisible in the Web UI sidebar",
    );
    return void 0;
  }

  /**
   * Place an already-accounted session in the workspace order. The harness only
   * reorders existing members, so a session that was never accounted returns
   * false and the caller reports it instead of pretending success.
   */
  async function attachSession(sessionId, workspaceId) {
    try {
      await rpc("workspace.insertSessionBefore", { workspaceId, sessionId });
      return true;
    } catch {
      return false;
    }
  }

  /** The live Session instance for an id, through the in-process sessions service. */
  function liveSession(sessionId) {
    const sessions = ctx.get("sessions") ?? ctx.root?.get?.("sessions");
    return sessions !== void 0 && typeof sessions.get === "function"
      ? sessions.get(sessionId)
      : void 0;
  }

  /**
   * Apply one permission preset to a single live session. `danger-full-access`
   * carries approval=never, so unattended automation can run without sending
   * approval prompts to the Web UI.
   */
  function setSessionPermission(sessionId, preset) {
    const presets = ctx.get("permissionPresets") ?? ctx.root?.get?.("permissionPresets");
    const session = liveSession(sessionId);
    if (presets === void 0 || typeof presets.set !== "function" || session === void 0) return false;
    try {
      presets.set(session, preset);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read a session event page. Current harnesses page a durable address
   * ("session.page"); older ones returned "session.history" directly.
   */
  async function readHistory(sessionId, maxMessages) {
    const request = {
      address: { kind: "session", sessionId },
      throughSeq: MAX_SEQ,
      maxMessages,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const page = await rpc("session.page", request);
        return { events: page.records || [], hasMore: !!page.hasMore };
      } catch (error) {
        const message = String((error && error.message) || error);
        // The log cut may not sit past the live cursor; the Host reports the cursor.
        // Text drifted across harness versions: "past cursor N" (older) and
        // "session history cut N exceeds <cursor>" (dsh 0.2.2-rc.3, the number is
        // the live cursor, not the offending cut). Match both.
        const cursor = message.match(/past cursor (\d+)/) ?? message.match(/exceeds (\d+)/);
        if (cursor !== null) {
          request.throughSeq = Number(cursor[1]);
          continue;
        }
        if (!message.includes("HTTP 404")) throw error;
        const history = await rpc("session.history", { sessionId, maxMessages });
        return { events: history.events || [], hasMore: !!history.hasMore };
      }
    }
    throw new Error("session.page rejected every log cut");
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: "prefix",
      path: prefix,
      handler: async (req, res) => {
        if (!isLoopbackHost(req.headers.host)) {
          sendJson(res, 403, { ok: false, error: "forbidden" });
          return;
        }
        const url = new URL(req.url, "http://localhost");
        const path = url.pathname;

        // GET /x/headless/health : plugin and credential state.
        if (req.method === "GET" && path === HEALTH) {
          const supervision = restartSupervision();
          sendJson(res, 200, {
            ok: true,
            plugin: name,
            routePrefix: prefix,
            port: ctx.webServer.port ?? null,
            transport: pickTransport(),
            transportPreference: transportPreference(),
            gatewayReady: gatewayReady(),
            credential: credential === void 0 ? "pending" : "session-cookie",
            dshVersion: dshVersion ?? null,
            supportedDsh: SUPPORTED_DSH_RANGE,
            compatible: dshCompatible ?? null,
            platform: process.platform,
            restartManaged: supervision.unit ?? null,
            restartMode: supervision.mode,
          });
          return;
        }

        // POST /x/headless/restart : hand the process back to whatever supervises
        // it — systemd on Linux, the Desktop shell on Windows — so a new transport
        // or a new plugin version takes effect.
        if (req.method === "POST" && path === RESTART) {
          const supervision = restartSupervision();
          if (supervision.mode === "none") {
            sendJson(res, 409, {
              ok: false,
              managed: false,
              mode: supervision.mode,
              error:
                "this dsh process is supervised by neither systemd nor the Desktop shell; restart it manually",
            });
            return;
          }
          let running;
          try {
            const list = await rpc("session.list", {});
            running = ((list && list.items) || [])
              .filter((item) => item.running === true && item.parentSessionId === void 0).length;
          } catch (err) {
            // Without a confirmed idle state a restart could kill a live turn.
            sendJson(res, 500, {
              ok: false,
              managed: true,
              mode: supervision.mode,
              error: "cannot confirm the process is idle: " + String((err && err.message) || err),
            });
            return;
          }
          if (running > 0) {
            sendJson(res, 409, {
              ok: false,
              managed: true,
              mode: supervision.mode,
              active: running,
              error: running + " task(s) still running; refusing to restart",
            });
            return;
          }

          if (supervision.mode === "desktop") {
            // The Desktop shell watches this host child: a non-zero exit opens its
            // fatal-recovery dialog and never relaunches. So the whole shell is
            // torn down and brought back by a detached helper instead — this
            // process just answers and waits to be killed with its parent.
            let helper;
            try {
              helper = spawnDesktopRestart(supervision.exe, restartSpawnOptions());
            } catch (err) {
              sendJson(res, 500, {
                ok: false,
                managed: true,
                mode: supervision.mode,
                error: "cannot start the restart helper: " + String((err && err.message) || err),
              });
              return;
            }
            console.warn(
              "dsh-web-submit: restart requested over HTTP; task-scheduled helper will relaunch " +
                supervision.exe + " (log " + helper.logPath + ", task " + helper.taskName + ")",
            );
            sendJson(res, 202, {
              ok: true,
              // 试运行只落盘助手脚本，不真重启：调用方据此判断「识别对了没有」。
              restarting: helper.dryRun !== true,
              dryRun: helper.dryRun === true,
              // 计划任务没注册成功就等于没重启 —— 必须如实回给调用方，别让 UI 报「已触发」。
              scheduled: helper.scheduled !== false,
              // 失败时把 powershell 的原始报错带出去：只回 scheduled:false 时，
              // 现场只能看到「失败」，分不清是权限、路径还是超时。
              detail: helper.detail === void 0 ? null : helper.detail,
              managed: true,
              mode: supervision.mode,
              unit: supervision.unit,
              log: helper.logPath,
              task: helper.taskName,
              // The shell picks a fresh random port, so the caller must not assume
              // this URL still answers afterwards.
              portMayChange: helper.dryRun !== true && helper.scheduled !== false,
            });
            return;
          }

          const unit = supervision.unit;
          console.warn("dsh-web-submit: restart requested over HTTP; exiting for " + unit + " to relaunch");
          sendJson(res, 202, {
            ok: true,
            restarting: true,
            managed: true,
            mode: supervision.mode,
            unit,
            portMayChange: false,
          });
          // A non-zero exit is what Restart=on-failure reacts to; the short delay
          // lets this response flush before the process goes away.
          setTimeout(() => process.exit(75), 300);
          return;
        }

        // GET /x/headless/active : top-level sessions whose turn is still running.
        if (req.method === "GET" && path === ACTIVE) {
          try {
            const list = await rpc("session.list", {});
            const active = ((list && list.items) || [])
              .filter((item) => item.running === true && item.parentSessionId === void 0)
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
              .map((item) => ({
                sessionId: item.sessionId,
                cwd: item.cwd ?? null,
                updatedAt: item.updatedAt ?? null,
              }));
            sendJson(res, 200, { ok: true, count: active.length, active });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
          }
          return;
        }

        // POST /x/headless/adopt : register an existing session in its workspace.
        if (req.method === "POST" && path === ADOPT) {
          try {
            const body = await readBody(req, config.maxBodyBytes);
            const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
            if (!sessionId) {
              sendJson(res, 400, { ok: false, error: "missing 'sessionId'" });
              return;
            }
            const list = await rpc("session.list", {});
            const summary = ((list && list.items) || []).find((item) => item.sessionId === sessionId);
            const cwd = summary && summary.cwd;
            if (typeof cwd !== "string" || cwd === "") {
              sendJson(res, 404, { ok: false, error: "session not found or has no cwd" });
              return;
            }
            const workspaceId = await ensureWorkspace(cwd);
            if (workspaceId === void 0) {
              sendJson(res, 500, { ok: false, error: "cannot resolve a workspace for " + cwd });
              return;
            }
            const attached = await attachSession(sessionId, workspaceId);
            if (!attached) {
              sendJson(res, 409, {
                ok: false,
                sessionId,
                workspaceId,
                cwd,
                error: "session is not accounted in that workspace; the workspace API only reorders existing members",
              });
              return;
            }
            sendJson(res, 200, { ok: true, sessionId, workspaceId, cwd });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
          }
          return;
        }

        // POST /x/headless : create a session in the web process and prompt it.
        if (req.method === "POST" && path === HEADLESS) {
          if (dshCompatible === false && !allowUnsupported) {
            sendJson(res, 409, {
              ok: false,
              dshVersion,
              supportedDsh: SUPPORTED_DSH_RANGE,
              error:
                "host dsh " + dshVersion + " is outside the supported range " + SUPPORTED_DSH_RANGE +
                "; upgrade/downgrade dsh, install a matching plugin version, or set allowUnsupportedDsh=true to override",
            });
            return;
          }
          try {
            const body = await readBody(req, config.maxBodyBytes);
            const task = typeof body.task === "string" ? body.task.trim() : "";
            if (!task) {
              sendJson(res, 400, { ok: false, error: "missing 'task'" });
              return;
            }
            const providerField = optionalString(body.provider);
            const modelField = optionalString(body.model);
            const effortField = optionalString(body.reasoningEffort);
            const asked = providerField.present || modelField.present || effortField.present;
            if (asked && !(providerField.ok && modelField.ok && effortField.ok)) {
              sendJson(res, 400, {
                ok: false,
                error: "'provider', 'model' and 'reasoningEffort' must be non-empty strings",
              });
              return;
            }
            if (asked && (providerField.value === "" || modelField.value === "")) {
              sendJson(res, 400, {
                ok: false,
                error: "'provider' and 'model' are required once any of the three model fields is sent",
              });
              return;
            }
            const cwd = body.cwd || process.cwd();
            const workspaceId = await ensureWorkspace(cwd);

            // ---- 续轮：body.sessionId 存在时复用该会话，不再新建 ----
            // 历史包袱：早期实现完全忽略 body.sessionId（直接 session.create），
            // 所以「带 sessionId 也拿到新会话」。这里改成显式分支：
            //   · 会话存活 → 直接 session.prompt 追加到同一会话，历史自然延续
            //   · 会话已不存在 → 按新会话处理，并回 replyToSession: "missing"
            // 让调用方能区分「续轮成功」和「退化成新会话」，而不是默默换会话。
            let reused = false;
            let reuseFallback = null;
            let sessionId = "";
            let agentPreset = null;
            if (typeof body.sessionId === "string" && body.sessionId.trim() !== "") {
              const wanted = body.sessionId.trim();
              const live = liveSession(wanted);
              if (live === void 0) {
                reuseFallback = "session-not-found";
              } else {
                sessionId = wanted;
                reused = true;
                agentPreset = typeof live.agentPreset === "string" ? live.agentPreset : null;
              }
            }

            let created = null;
            if (!reused) {
              const createReq = workspaceId === void 0 ? { cwd } : { workspaceId };
              if (body.preset) createReq.agentPreset = body.preset;
              created = await rpc("session.create", createReq);
              sessionId = created.sessionId;
              agentPreset = created.agentPreset || null;
              if (workspaceId !== void 0) await attachSession(sessionId, workspaceId);
            }
            // Model selection is session-scoped and applies from the next request
            // on, so it must land between create and prompt. All three fields
            // absent means no call at all, and no side effect either.
            let model = null;
            if (asked) {
              const selection = { provider: providerField.value, model: modelField.value };
              // Absent reasoningEffort stays absent: the harness resolves its own
              // default per model instead of being handed a made-up value.
              if (effortField.value !== "") selection.reasoningEffort = effortField.value;
              let picked;
              try {
                picked = await rpc("session.selectModel", {
                  sessionId,
                  ...selection,
                });
              } catch (selectError) {
                const message = String((selectError && selectError.message) || selectError);
                // The harness exposes no session remove/delete RPC (its session
                // controller offers list/search/create/selectModel/modelCatalog/
                // rename/fork/prompt/updateQueue/cancel/attachment/page/
                // projections/openWorkspacePath only), so an orphan session is
                // returned to the caller instead of being cleaned up silently.
                sendJson(res, 500, {
                  ok: false,
                  sessionId,
                  model: null,
                  cleanup: "unavailable",
                  error:
                    "model selection failed for the new session; session was created in the Web UI " +
                    "but no task was sent and it was not cleaned up automatically (the harness " +
                    "offers no session delete/remove RPC): " + message,
                });
                return;
              }
              // rpc() hands back the remote value unwrapped; use the harness's
              // normalized selection when it has the shape we expect, and the
              // requested values otherwise.
              const selected = picked && picked.selected;
              model = selected && typeof selected.provider === "string" && typeof selected.model === "string"
                ? {
                    provider: selected.provider,
                    model: selected.model,
                    reasoningEffort: selected.reasoningEffort ?? null,
                  }
                : {
                    provider: selection.provider,
                    model: selection.model,
                    reasoningEffort: selection.reasoningEffort ?? null,
                  };
            }
            const requestedPermission = typeof body.permission === "string"
              ? body.permission
              : config.defaultPermission;
            let permission = null;
            if (requestedPermission.trim() !== "") {
              permission = requestedPermission.trim();
              if (!setSessionPermission(sessionId, permission)) {
                sendJson(res, 500, {
                  ok: false,
                  sessionId,
                  cleanup: "unavailable",
                  error:
                    "cannot apply permission preset '" + permission + "' to the new session; " +
                    "session was created in the Web UI but no task was sent and it was not " +
                    "cleaned up automatically (the harness offers no session delete/remove RPC)",
                });
                return;
              }
            }
            await rpc("session.prompt", {
              requestId: randomUUID(),
              sessionId,
              mode: body.mode === "steer" ? "steer" : "queue",
              content: [{ type: "text", text: task }],
              clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            });
            sendJson(res, 200, {
              ok: true,
              sessionId,
              agentPreset,
              permission,
              model,
              // reused=true 表示这次真的追加到了已有会话；调用方可据此判断历史是否延续。
              reused,
              // 仅在请求带了 sessionId 但会话已不存在时出现：本次退化为新建会话。
              ...(reuseFallback === null ? {} : { replyToSession: reuseFallback }),
              // Present only on the degraded path: no workspace id means the
              // session was created with a bare cwd and will not show up in the
              // Web UI sidebar, so the caller can tell it apart from success.
              ...(workspaceId === void 0 ? { workspace: "unresolved" } : {}),
            });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
          }
          return;
        }

        // GET /x/headless/status?sessionId=...
        // GET /x/headless/history?sessionId=...&max=... : the RAW records the
        // turn poller sees. A2A could not resolve a finished turn on a Desktop
        // host while /status on the same session showed it, and both go through
        // readHistory — so expose the underlying records verbatim (turn, step,
        // type, seq) instead of a mapped projection that drops them.
        if (req.method === "GET" && path === HISTORY) {
          const sid = url.searchParams.get("sessionId");
          if (!sid) {
            sendJson(res, 400, { ok: false, error: "missing sessionId" });
            return;
          }
          const maxRaw = Number(url.searchParams.get("max"));
          const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(maxRaw, 2000) : 400;
          try {
            const history = await readHistory(sid, max);
            const records = (history.events || []).map((e) => {
              const ev = e.event || e;
              const data = ev.data && typeof ev.data === "object" ? ev.data : {};
              return {
                type: ev.type,
                seq: ev.seq,
                turn: Number.isFinite(Number(ev.turn ?? data.turn)) ? Number(ev.turn ?? data.turn) : null,
                step: Number.isFinite(Number(ev.step ?? data.step)) ? Number(ev.step ?? data.step) : null,
                reason: data.reason === void 0 ? null : data.reason,
              };
            });
            const turns = records.filter((r) => r.type === "turn/end").map((r) => r.turn);
            sendJson(res, 200, {
              ok: true,
              sessionId: sid,
              count: records.length,
              hasMore: !!history.hasMore,
              maxTurn: turns.length > 0 ? Math.max(...turns) : 0,
              turns,
              records,
            });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
          }
          return;
        }

        if (req.method === "GET" && path === STATUS) {
          const sid = url.searchParams.get("sessionId");
          if (!sid) {
            sendJson(res, 400, { ok: false, error: "missing sessionId" });
            return;
          }
          try {
            const history = await readHistory(sid, 60);
            const events = (history.events || []).map((e) => {
              const ev = e.event || e;
              return { type: ev.type, seq: ev.seq, time: ev.time, data: ev.data };
            });
            sendJson(res, 200, {
              ok: true,
              sessionId: sid,
              events,
              hasMore: !!history.hasMore,
            });
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
          }
          return;
        }

        // GET /x/headless/events?sessionId=...  (SSE live stream, poll-based)
        if (req.method === "GET" && path === EVENTS) {
          const sid = url.searchParams.get("sessionId");
          if (!sid) {
            sendJson(res, 400, { ok: false, error: "missing sessionId" });
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write("retry: 2000\n\n");
          const seen = new Set();
          let sawEnd = false;
          let drain = 0;
          try {
            while (!res.writableEnded) {
              const history = await readHistory(sid, 40);
              for (const e of history.events || []) {
                const ev = e.event || e;
                if (seen.has(ev.seq)) continue;
                seen.add(ev.seq);
                const frame = { type: ev.type, seq: ev.seq, time: ev.time, data: ev.data };
                res.write("data: " + JSON.stringify(frame) + "\n\n");
                if (ev.type === "turn/end") {
                  sawEnd = true;
                  drain = 0;
                }
              }
              if (sawEnd) {
                drain += 1;
                if (drain >= 3) {
                  res.write("data: " + JSON.stringify({ type: "stream/end", sessionId: sid }) + "\n\n");
                  break;
                }
              }
              await new Promise((r) => setTimeout(r, config.pollIntervalMs));
            }
          } catch {
            // stream ends on error; client can fall back to /status
          } finally {
            res.end();
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: "not found" });
      },
    }),
    "dsh-web-submit routes",
  );

  // ---- A2A v1.0 surface ----
  // Mounted as its own prefix route so /x above stays byte-for-byte unchanged.
  // Every capability below already lives in this closure; a2a.js consumes them
  // instead of re-implementing session liveness, history paging or workspaces.
  const a2aPrefix = config.a2aPrefix.replace(/\/+$/, "");

  /**
   * One dependency set for every A2A surface.
   *
   * The host mount and the standalone listener below MUST share this object:
   * the protocol logic exists only in a2a.js, so two different dep sets would
   * let liveness, history paging or permission handling drift between the
   * loopback surface and the LAN one.
   */
  const a2aDeps = {
    rpc,
    readHistory,
    liveSession,
    ensureWorkspace,
    attachSession,
    setSessionPermission,
    isLoopbackHost,
    readBody,
    sendJson,
    pollIntervalMs: config.pollIntervalMs,
    maxBodyBytes: config.maxBodyBytes,
    maxWaitMs: config.a2aMaxWaitMs,
    defaultPermission: config.a2aDefaultPermission || config.defaultPermission,
    // Deployment-wide agent preset for A2A sessions. Empty leaves
    // `session.create` without the field, which is how the harness applies its
    // own registry default.
    agentPreset: config.a2aAgentPreset,
    cwd: () => process.cwd(),
    port: () => ctx.webServer.port,
    protocol: ctx.webServer.protocol ?? "http:",
  };

  if (config.a2aEnabled === true) {
    // ctx.effect() takes an *effect function* that returns a disposer; the host
    // route table is entered from inside it. Passing a route object straight to
    // ctx.effect made the runner call `.execute` on it, which is not a function
    // ("runner.execute.call is not a function") — the whole A2A surface then
    // failed to mount while /x kept serving, so the failure was easy to miss.
    const a2aRegister = (route) =>
      ctx.effect(() => ctx.webServer.register(route), "dsh-web-submit a2a routes");
    try {
      mountA2A({
        prefix: a2aPrefix,
        register: a2aRegister,
        deps: a2aDeps,
      });
    } catch (error) {
      // A broken A2A mount must not take the /x surface down with it.
      console.warn(
        "dsh-web-submit: cannot mount the A2A surface at " + a2aPrefix + ": " +
          String((error && error.message) || error),
      );
    }
  }

  // ---- 独立 A2A 监听（跨机可达）----
  // 宿主的 ctx.webServer 只绑 loopback，`dsh web --host` 又只收单个具体地址，
  // 所以跨机 A2A 只能由插件自己开一个「只跑 A2A」的监听。失败只告警，
  // /x 与宿主 Web UI 必须照常服务（与上面 mountA2A 的失败策略一致）。
  if (config.a2aListenPort !== 0) {
    try {
      const handle = startA2AServer({ config, deps: a2aDeps, logger: console });
      ctx.effect(() => () => handle.close(), "dsh-web-submit standalone a2a listener");
    } catch (error) {
      console.warn(
        "dsh-web-submit: standalone A2A listener failed: " + String((error && error.message) || error),
      );
    }
  }

  // ---- a2a_call 工具（替代 ask-peer.py / ask-peer.sh 等外壳脚本）----
  // 在 agent 侧注册；宿主没有工具注册表时只告警，不影响 /x。
  try {
    const dispose = registerA2ATool({ ctx, config, logger: console });
    ctx.effect(() => dispose, "dsh-web-submit a2a_call tool");
  } catch (error) {
    console.warn(
      "dsh-web-submit: a2a_call tool registration failed: " + String((error && error.message) || error),
    );
  }
}
