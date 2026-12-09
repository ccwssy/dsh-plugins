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
 *   POST /x/headless/cancel     { sessionId }   -> { ok, sessionId?, code?, message? }
 *
 *   `cancel` exists so an external caller (the A2A bridge's interrupt) can stop
 *   a session without holding its own /api credential: the exchange happens
 *   inside this process, with the cookie it already minted for itself.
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
import { mountA2A, pluginVersion } from "./a2a.js";
import { startA2AServer } from "./a2a-server.js";
import { registerA2ATool } from "./a2a-tool.js";
import { APPROVALS_SERVICE_NAME, createApprovalsHost } from "./approvals-host.js";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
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

/** The only transport this plugin speaks. Reported verbatim by `health`. */
export const API_TRANSPORT = "api";

/**
 * Build the one-shot notice for a transport setting this version no longer
 * honours.
 *
 * 0.7.0 removed the in-process typert gateway: every harness call now goes over
 * this process's own `/api` surface. The `transport` config key (and
 * `DSH_WEB_SUBMIT_TRANSPORT`) is still **accepted** so an existing profile
 * cannot fail its schema check on the next mount, but its value is ignored.
 *
 * Saying so is the honest option: honouring a different channel than the
 * operator configured, silently, is worse than one warning line. It is also
 * said **once per process** — a warn on every health probe would be noise, and
 * the health payload already reports the truth (`transport: "api"`).
 *
 * @param options.warn - sink for the line (tests inject a collector).
 * @returns `(configured) => boolean` — true when a warning was emitted.
 */
export function createTransportNotice(options = {}) {
  const warn = typeof options.warn === "function" ? options.warn : (line) => console.warn(line);
  let sent = false;
  return function noticeTransport(configured) {
    if (sent) return false;
    const value = typeof configured === "string" ? configured.trim() : "";
    if (value === "" || value.toLowerCase() === API_TRANSPORT) return false;
    sent = true;
    warn(
      'dsh-web-submit: transport "' + value + '" is ignored — this plugin only ' +
        "speaks api since 0.7.0",
    );
    return true;
  };
}

/**
 * The `/api` credential as this process actually holds it.
 *
 * Two facts are tracked separately on purpose:
 *
 *   - `cookie`  — the signed cookie replayed on the next request;
 *   - `minted`  — whether one was **ever** obtained in this process lifetime.
 *
 * Reporting `health.credential` from `cookie` alone was a real defect: a 401
 * refresh clears the cookie before re-minting, and a harness whose `/api` is
 * open on loopback leaves it unset forever while submissions succeed — so the
 * endpoint answered `pending` for a process that had just submitted a task.
 * `minted` latches, so the reported state is "did this process ever get a
 * credential", not "is one in hand at this instant".
 *
 * `discard()` deliberately does **not** clear `minted`: a rejected cookie is
 * not a harness that never needed one.
 *
 * @returns `{ cookie, minted(), adopt(value), discard(), label() }`.
 */
export function createCredentialState() {
  let cookie;
  let minted = false;
  return {
    get cookie() {
      return cookie;
    },
    minted() {
      return minted;
    },
    adopt(value) {
      // An empty value is not a credential. Only a real cookieflips the latch:
      // otherwise a caller that swallows a failed exchange could make `health`
      // claim success by calling adopt(undefined).
      if (typeof value !== "string" || value.trim() === "") return cookie;
      cookie = value;
      minted = true;
      return cookie;
    },
    discard() {
      cookie = void 0;
    },
    /** The value `GET /x/headless/health` reports for `credential`. */
    label() {
      return minted ? "session-cookie" : "pending";
    },
  };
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
   * DEPRECATED, ignored since 0.7.0. Kept as a schemastery key so a profile
   * written for 0.6.x (`transport: gateway` / `auto`) still validates on mount;
   * any value is accepted and then discarded — the plugin only speaks api.
   * Emitting a one-shot warning instead of rejecting the config is deliberate
   * (see createTransportNotice). Still volatile: a stale settings-card write
   * must stay harmless rather than remounting the plugin.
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
   * 是否把本实例（端口/dsh 版本/托管方式）登记到 `$DSH_HOME/web-submit-instances/`。
   *
   * 默认开。宿主端口可能由 OS 分配且每次重启都变，外部调用方无从得知 ——
   * 除非插件自己公布。关掉它只影响「按登记表发现」，扫端口仍可用。
   */
  publishInstance: z.boolean().default(true),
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
 * Package names that ship the same dsh release as `@deepseek-ai/dsh`.
 *
 * A packaged Desktop build has no `@deepseek-ai/dsh` package at all: the CLI is
 * vendored into `app.asar` under other names. Measured on PC106 (0.2.2-rc.5),
 * walking up from the host entry point finds exactly these, all stamped with
 * the CLI version:
 *
 *   .../app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/package.json
 *   .../app.asar/dsh/package.json          -> @deepseek-ai/dsh-desktop-runtime
 *   .../app.asar/package.json              -> @deepseek-ai/dsh-desktop
 *
 * Without them `detectDshVersion()` returns undefined on Desktop, which makes
 * `health.dshVersion`/`compatible` null and silently disables the runtime
 * version gate — the plugin looks fine while the supported-range check never
 * runs.
 */
export const DSH_ALIAS_PACKAGES = Object.freeze([
  "@deepseek-ai/dsh",
  "@deepseek-ai/dsh-desktop-runtime",
  "@deepseek-ai/dsh-desktop",
  "@deepseek-ai/dsh-desktop-host",
]);

/** Does this manifest belong to the dsh distribution (CLI or Desktop wrapper)? */
export function isDshManifest(manifest) {
  return manifest !== void 0 && DSH_ALIAS_PACKAGES.includes(manifest.name);
}

/**
 * Best-effort host dsh version. `DSH_VERSION` wins (containers, Desktop);
 * otherwise walk up from the launching entry point (the npm/pnpm `dsh` shim
 * resolves into `<...>/@deepseek-ai/dsh/lib/bin.js`), then try package
 * resolution. undefined means unknown — callers must not block on it.
 *
 * A packaged Desktop is the case that needs the alias list: its entry point is
 * inside `app.asar` and no `@deepseek-ai/dsh` exists to be found.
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
    for (let depth = 0; depth < 8; depth += 1) {
      const manifest = readManifest(join(dir, "package.json"));
      // Desktop puts `dsh-desktop-runtime` four levels up, so the walk is one
      // step deeper than the CLI-only case used to need.
      if (isDshManifest(manifest) && parseVersion(manifest.version) !== void 0) return manifest.version;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const specifier of ["@deepseek-ai/dsh/package.json", "@deepseek-ai/dsh-desktop-runtime/package.json"]) {
    try {
      const resolved = import.meta.resolve?.(specifier);
      if (typeof resolved === "string" && resolved.startsWith("file:")) {
        const manifest = readManifest(decodeURIComponent(new URL(resolved).pathname));
        if (isDshManifest(manifest) && parseVersion(manifest.version) !== void 0) return manifest.version;
      }
    } catch {
      // not resolvable from a profile install — try the next candidate
    }
  }
  return void 0;
}


// 平台相关的探测与重启辅助已搬到 ./platform/*：systemd 与 Desktop shell 是两条
// 完全不同的判定路径，混在一个文件里会让每次 Windows 修复都得先绕过 systemd 代码。
//
// 必须「先 import 再 export」两步走：`export { x } from "./m.js"` 只是**转发导出**，
// 它不会在本模块作用域里创建 `x` 这个绑定，于是本文件里调用 `x()` 会抛
// `ReferenceError: x is not defined`（2026-12-02 实测：health / restart 两个端点
// 当场 400，因为它们是唯一调用 restartSupervision 的地方；单测直连 platform/
// 反而全绿，抓不到这个错）。外部导入路径不变，仍从本文件取这些名字。
import {
  restartSupervision,
  restartSpawnOptions,
  spawnDesktopRestart,
  serviceUnit,
  desktopShellExe,
  registryDir,
  instanceRecord,
  publishInstance,
  pruneDeadInstances,
  withdrawInstance,
  readInstances,
  pickInstance,
  HEARTBEAT_MS,
} from "./platform/index.js";

export {
  restartSupervision,
  restartSpawnOptions,
  spawnDesktopRestart,
  serviceUnit,
  desktopShellExe,
  registryDir,
  instanceRecord,
  publishInstance,
  withdrawInstance,
  readInstances,
  pickInstance,
};

/**
 * Exported so the A2A surface applies the exact same loopback rule (R8).
 *
 * `new URL("http://[::1]:3080").hostname` is `"[::1]"` — the brackets are part
 * of the WHATWG serialization — so comparing against a bare `"::1"` never
 * matched and an IPv6 loopback visit was 403'd. Both spellings are accepted,
 * and IPv4-mapped `::ffff:127.0.0.1` counts as loopback too.
 */
export function isLoopbackHost(host) {
  if (!host) return false;
  let name;
  try {
    name = new URL("http://" + host).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (name.startsWith("[") && name.endsWith("]")) name = name.slice(1, -1);
  return (
    name === "127.0.0.1" ||
    name === "localhost" ||
    name === "::1" ||
    name === "::ffff:127.0.0.1" ||
    // The WHATWG URL parser normalizes IPv4-mapped IPv6 to hex groups.
    name === "::ffff:7f00:1"
  );
}

/**
 * Reject a state-changing request that a browser could have forged.
 *
 * The Host check above stops DNS rebinding, but it cannot stop a plain web page:
 * a cross-origin `fetch` with `content-type: text/plain` is a CORS *simple
 * request*, so the browser sends it without a preflight and only withholds the
 * response. The request still lands, and `POST /x/headless` with
 * `permission: danger-full-access` is local code execution. Measured before the
 * fix: `content-type: text/plain` with `Origin: https://evil.example` reached
 * the handler.
 *
 * Two independent gates, both cheap:
 *   - a JSON content type, which a simple request cannot produce;
 *   - an `Origin`/`Sec-Fetch-Site` check, which refuses the cross-site case by
 *     identity rather than by header shape.
 *
 * @param req - the incoming request.
 * @returns `undefined` when allowed, else the HTTP status and message to send.
 */
export function rejectForeignRequest(req) {
  const method = String(req.method ?? "").toUpperCase();
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") {
    // "null" is what a sandboxed iframe or a file:// page sends.
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      return { status: 403, error: "cross-origin request refused" };
    }
    if (!isLoopbackHost(host)) return { status: 403, error: "cross-origin request refused" };
  }
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "" && site !== "same-origin" && site !== "none") {
    return { status: 403, error: "cross-site request refused" };
  }
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const type = String(req.headers["content-type"] ?? "").toLowerCase();
    if (!type.includes("application/json")) {
      return { status: 415, error: "content-type must be application/json" };
    }
  }
  return void 0;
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

/**
 * Machine-readable `code` values of `POST /x/headless/cancel`.
 *
 * Two of them describe the **channel** (this process cannot even ask the
 * harness) and one describes the **caller's** request. The split is the whole
 * point of the endpoint: the A2A bridge treats "channel down" and "the harness
 * said no" completely differently (fail the interrupt vs. still steer), and it
 * can only do that if the two are distinguishable without parsing prose.
 */
export const CODE_BAD_REQUEST = "bad-request";
export const CODE_CREDENTIAL_UNAVAILABLE = "credential-unavailable";
export const CODE_ENDPOINT_UNAVAILABLE = "endpoint-unavailable";
/** Business failure the harness gave no code of its own for (e.g. a transport hiccup). */
const CODE_CANCEL_FAILED = "cancel-failed";

/**
 * One `POST /x/headless/cancel` exchange, with its dependencies injected.
 *
 * `rpc` and `credentialReady` are the **same closures `apply()` already owns**
 * — this endpoint never mints its own credential, never拼 `/api` requests by
 * hand, and never writes a cookie or token anywhere. That is the entire reason
 * it exists: until 0.9.0 every external caller had to hold its own `/api`
 * credential (journalctl launch token on Linux, the signing key on Windows)
 * just to stop a session, which is one more place for "where does the
 * credential live, has it expired, does the signature still match" to break.
 *
 * Outcomes, and why each maps where it does:
 *
 *   - no sessionId        → 400 bad-request      (caller's mistake)
 *   - credential not ready→ 503 credential-unavailable  (channel layer)
 *   - no session/cancel   → 503 endpoint-unavailable    (channel layer: this
 *                           harness predates the RPC, so retrying is pointless)
 *   - harness refused     → 200 { ok: false, code }     (business layer: a
 *                           finished session is not a broken channel)
 *
 * @param deps.rpc - the harness RPC closure from apply().
 * @param deps.credentialReady - the credential promise factory from apply().
 * @returns `(sessionId) => Promise<{ status, body }>`.
 * @author 小鱼
 */
export function createCancelHandler(deps) {
  const rpc = deps.rpc;
  const credentialReady = deps.credentialReady;
  return async function cancelOnce(rawSessionId) {
    const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
    if (sessionId === "") {
      return {
        status: 400,
        body: { ok: false, code: CODE_BAD_REQUEST, message: "missing 'sessionId'" },
      };
    }
    try {
      // Asked before the RPC on purpose: a credential that cannot be minted has
      // to answer as a channel failure, and swallowing it here would let rpc()
      // report the same condition as a business error on the next line.
      await credentialReady();
    } catch (error) {
      return {
        status: 503,
        body: {
          ok: false,
          code: CODE_CREDENTIAL_UNAVAILABLE,
          message: String((error && error.message) || error),
        },
      };
    }
    try {
      await rpc("session.cancel", { sessionId });
      return { status: 200, body: { ok: true, sessionId } };
    } catch (error) {
      const code = typeof error?.code === "string" && error.code !== "" ? error.code : CODE_CANCEL_FAILED;
      const message = String((error && error.message) || error);
      if (code === CODE_ENDPOINT_UNAVAILABLE) {
        return { status: 503, body: { ok: false, code, message } };
      }
      return { status: 200, body: { ok: false, code, message } };
    }
  };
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
  const INSTANCES = prefix + "/headless/instances";
  const HISTORY = prefix + "/headless/history";
  const ADOPT = prefix + "/headless/adopt";
  const RESTART = prefix + "/headless/restart";
  const CANCEL = prefix + "/headless/cancel";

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

  /**
   * Signed `/api` credential for this process's own surface.
   *
   * `label()` (what `health` reports) flips to `session-cookie` the moment the
   * first exchange succeeds and stays there for the life of the process — see
   * createCredentialState for why the latching matters.
   */
  const credential = createCredentialState();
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
    credential.adopt(cookies.join("; "));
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
    if (credential.cookie !== void 0) headers.cookie = credential.cookie;
    const res = await fetch(baseUrl() + path, { ...init, headers });
    if (res.status === 401 && !retried) {
      credential.discard();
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
      const failure = new Error(
        message ? message : JSON.stringify(error || body || "rpc failed"),
      );
      // Carry the harness's own code (e.g. `session/not-found`) so a caller can
      // tell "the session is gone" from "the channel is broken" without
      // matching prose. Endpoints that map failures surface it verbatim.
      if (typeof error?.code === "string" && error.code !== "") failure.code = error.code;
      throw failure;
    }
    return { value: result.value, used };
  }

  /** Ops escape hatch: accept an out-of-range host without editing the profile. */
  const allowUnsupported =
    config.allowUnsupportedDsh === true ||
    ["1", "true", "yes", "on"].includes(
      String(process.env.DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED || "").trim().toLowerCase(),
    );

  /**
   * Emit the one-shot notice for a configured transport that no longer exists.
   *
   * 0.7.0 removed the in-process typert gateway, so this plugin only ever
   * speaks api. The `transport` setting (and `DSH_WEB_SUBMIT_TRANSPORT`) is
   * still *accepted* — an existing profile that says `gateway` or `auto` must
   * not fail its schema check on the next mount — but its value is ignored.
   * Saying so once per process is the only honest thing to do: silently
   * honouring a different channel than the operator configured is worse than
   * a warning, and a warning on every health probe is noise.
   */
  const noticeTransport = createTransportNotice();

  noticeTransport(process.env.DSH_WEB_SUBMIT_TRANSPORT || readVolatile(config.transport));

  /** One harness RPC, always over this process's own /api surface. */
  async function rpc(method, payload) {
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
    // Not a business refusal: this harness serves no such endpoint (or rejects
    // every payload envelope we know). Retrying cannot fix it, so the code says
    // so rather than making the caller parse the message.
    const missing = new Error(
      "/api/" + candidates.join(" and ") + ": not found or unsupported payload envelope",
    );
    missing.code = CODE_ENDPOINT_UNAVAILABLE;
    throw missing;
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

  const cancelOnce = createCancelHandler({ rpc, credentialReady });

  ctx.effect(() =>
    ctx.webServer.register({
      kind: "prefix",
      path: prefix,
      handler: async (req, res) => {
        if (!isLoopbackHost(req.headers.host)) {
          sendJson(res, 403, { ok: false, error: "forbidden" });
          return;
        }
        // Second gate: refuse browser-forged cross-site writes. See
        // rejectForeignRequest for why the Host check alone is not enough.
        const foreign = rejectForeignRequest(req);
        if (foreign !== void 0) {
          sendJson(res, foreign.status, { ok: false, error: foreign.error });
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
            transport: API_TRANSPORT,
            credential: credential.label(),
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
        // it — systemd on Linux, the Desktop shell on Windows — so a newly
        // installed plugin version takes effect.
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

        // GET /x/headless/instances : every web-submit instance on this machine.
        //
        // This is the read side of the registry that apply() publishes into. It
        // answers "which dsh web processes are alive and on what ports" without
        // the caller having to scan anything — the port may be OS-assigned and
        // changes on every restart, so a caller cannot know it in advance.
        //
        // `this` marks the entry that answered this very request, so a caller
        // can tell "found myself" from "found another instance". Stale entries
        // are returned too (with live:false) rather than filtered out: a caller
        // debugging "why does discovery return nothing" needs to see the dead
        // ones, not just the empty list.
        if (req.method === "GET" && path === INSTANCES) {
          try {
            const instances = readInstances().map((item) => ({
              ...item,
              this: item.pid === process.pid && item.port === ctx.webServer.port,
            }));
            sendJson(res, 200, {
              ok: true,
              registry: registryDir() ?? null,
              heartbeatMs: HEARTBEAT_MS,
              count: instances.length,
              live: instances.filter((item) => item.live === true).length,
              instances,
            });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
          }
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

        // POST /x/headless/cancel : stop one session's active turn.
        //
        // Mounted on this same loopback webServer, behind the same two gates
        // above — no extra port and no extra auth surface. External callers
        // (the A2A bridge's interrupt) get cancellation without ever holding a
        // `/api` credential.
        if (req.method === "POST" && path === CANCEL) {
          let body;
          try {
            body = await readBody(req, config.maxBodyBytes);
          } catch (err) {
            sendJson(res, 400, {
              ok: false,
              code: CODE_BAD_REQUEST,
              message: String((err && err.message) || err),
            });
            return;
          }
          const outcome = await cancelOnce(body && body.sessionId);
          sendJson(res, outcome.status, outcome.body);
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
          // A client that hangs up must stop the poll loop.
          //
          // `res.writableEnded` only says "this end called end()" — it stays
          // false when the PEER disconnects, which is the normal way an SSE
          // consumer stops (`curl -N … | head`, Ctrl-C, a browser tab close).
          // Measured before the fix: after an abort the loop kept calling
          // readHistory and writing to a dead socket until the process ended,
          // leaking one timer plus a monotonic `seen` set per interruption.
          let clientGone = false;
          const markGone = () => {
            clientGone = true;
          };
          req.on("close", markGone);
          res.on("close", markGone);
          const alive = () => !clientGone && !res.destroyed && !res.writableEnded;
          /** Write only while the socket is still there; a failed write means gone. */
          const send = (chunk) => {
            if (!alive()) return false;
            return res.write(chunk) !== false;
          };
          try {
            while (alive()) {
              const history = await readHistory(sid, 40);
              for (const e of history.events || []) {
                const ev = e.event || e;
                if (seen.has(ev.seq)) continue;
                seen.add(ev.seq);
                const frame = { type: ev.type, seq: ev.seq, time: ev.time, data: ev.data };
                send("data: " + JSON.stringify(frame) + "\n\n");
                if (ev.type === "turn/end") {
                  sawEnd = true;
                  drain = 0;
                }
              }
              if (sawEnd) {
                drain += 1;
                if (drain >= 3) {
                  send("data: " + JSON.stringify({ type: "stream/end", sessionId: sid }) + "\n\n");
                  break;
                }
              }
              // Bail out of the sleep as soon as the peer leaves: waiting a
              // full poll interval here would keep a dead client's timer alive.
              await new Promise((resolve) => {
                const timer = setTimeout(resolve, config.pollIntervalMs);
                timer.unref?.();
                const stop = () => {
                  clearTimeout(timer);
                  resolve();
                };
                req.once("close", stop);
                res.once("close", stop);
              });
            }
          } catch {
            // stream ends on error; client can fall back to /status
          } finally {
            req.off("close", markGone);
            res.off("close", markGone);
            if (!res.writableEnded) res.end();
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

  // ---- 独立 A2A 监听（跨机可达）+ /approvals 挂载点 ----
  // 宿主的 ctx.webServer 只绑 loopback，`dsh web --host` 又只收单个具体地址，
  // 所以跨机 A2A 只能由插件自己开一个「只跑 A2A」的监听。失败只告警，
  // /x 与宿主 Web UI 必须照常服务（与上面 mountA2A 的失败策略一致）。
  //
  // approvals 挂载点先建、后暴露，最后才交给监听：别的插件要 `inject` 到它，
  // 而它必须先知道监听有没有真起来（`available()` 决定对方要不要接管审批）。
  // 暴露是 `ctx.provide`，不是新开端口 —— 整个需求的落点就在这里。
  let listenerHandle = null;
  const approvalsHost = createApprovalsHost({
    logger: console,
    getTransport: () => listenerHandle,
  });
  try {
    ctx.provide(APPROVALS_SERVICE_NAME, approvalsHost);
  } catch (error) {
    // 已经有人占了这个服务名（重复安装）。审批面因此不可用，但 A2A 与 /x
    // 必须照常服务，所以只告警。
    console.warn(
      "dsh-web-submit: could not provide " + APPROVALS_SERVICE_NAME + ": " +
        String((error && error.message) || error),
    );
  }

  if (config.a2aListenPort !== 0) {
    try {
      listenerHandle = startA2AServer({
        config,
        deps: a2aDeps,
        approvals: approvalsHost,
        logger: console,
      });
      ctx.effect(() => () => listenerHandle.close(), "dsh-web-submit standalone a2a listener");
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

  // ---- 实例登记：把「我在哪个端口」告诉外部进程 ----
  //
  // 宿主端口可能由 OS 分配且每次重启都变（实测 2026-12-02：桌面版 54903 →
  // 下次启动换成别的）。外部调用方无从得知，只能扫端口猜 —— 猜不中就报
  // 「插件坏了」，而插件其实一直好好的。所以由插件自己公布，外部读文件即可。
  //
  // 心跳而不是只写一次：进程被 kill 时没有清理机会，条目会留在盘上；读取方
  // 靠 updatedAt 判活，心跳间隔决定了「多久之后确认它死了」。定时器用
  // unref() 挂着，绝不能让一个发现机制把宿主进程钉住不退出。
  if (config.publishInstance !== false) {
    const record = instanceRecord({
      version: pluginVersion(),
      port: ctx.webServer.port,
      protocol: ctx.webServer.protocol ?? "http:",
      dshVersion: dshVersion ?? null,
      shell: restartSupervision().mode,
      cwd: process.cwd(),
    });
    // 先清掉本机上已死进程留下的条目，再发布自己。
    //
    // 被杀掉的实例没机会删自己的文件，条目会一直堆积（2026-12-03 在 PC106
    // 实测：3 个文件只有 1 个 pid 活着）。读者侧本就会标 pidAlive:false，
    // 但**同机**读者（人工 cat、另一个 agent、诊断脚本）看到陈旧条目会误判
    // 「这插件还活着」。重装与崩溃会让这种残留累积。
    //
    // 注意：这不是跨机问题。`/x` 只绑回环、本目录是本机路径，远端调用方
    // 既读不到文件也连不上端口；唯一跨机的 A2A 面不查这张表。
    // 清理失败一律忽略：发现机制是优化，不能反过来拖住启动。
    try {
      pruneDeadInstances();
    } catch {
      // never let housekeeping break activation
    }
    const written = publishInstance(record);
    if (!written) {
      // 只告警：写不进去不影响 /x 与 A2A 本身，只是外部发现退化为扫端口。
      console.warn(
        "dsh-web-submit: could not publish the instance registry under " +
          String(registryDir() ?? "(no DSH_HOME)") +
          "; external callers will have to scan ports",
      );
    }
    const heartbeat = setInterval(() => {
      publishInstance(instanceRecord({ ...record, updatedAt: undefined }));
    }, HEARTBEAT_MS);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    ctx.effect(
      () => () => {
        clearInterval(heartbeat);
        withdrawInstance(record);
      },
      "dsh-web-submit instance registry",
    );
  }
}
