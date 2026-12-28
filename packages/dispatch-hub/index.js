/**
 * dsh-dispatch-hub — DeepSeek Harness plugin.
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
 * Loopback requests, plus the authorities this dsh deployment trusts (the
 * `connection` service's `trustedHosts` and `webServer.host`; see
 * `security-gates.js`).
 */
import z from "@deepseek-ai/schemastery";
import { pluginVersion } from "./a2a.js";
import {
  createHostGate,
  guardStateChangingRequest,
  hostGateFromContext,
  isLoopbackHost,
} from "./security-gates.js";
import {
  SUPPORTED_DSH_RANGE,
  compareVersions,
  parseVersion,
  satisfiesDsh,
} from "./lib/compare.js";
import { DSH_ALIAS_PACKAGES, detectDshVersion, isDshManifest } from "./lib/status.js";
import { CODE_ENDPOINT_UNAVAILABLE, createCredentialWarmer, createRpcClient } from "./lib/rpc.js";
import { resolveAllowUnsupported, resolveRoutes } from "./lib/apply-config.js";
import { createSessionOps } from "./lib/session-ops.js";
import { createA2ADeps, mountA2ASurfaces } from "./lib/a2a-mount.js";
import { createHeadlessRoutes } from "./lib/routes.js";
import {
  DEFAULT_CONFIG as DEFAULT_APPROVAL_CONFIG,
  resolveConfig as resolveApprovalConfig,
} from "./lib/approval/config.js";
import { mountApprovals } from "./lib/approval/mount.js";
import {
  DEFAULT_EVENT_PUSH_URL,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_MAX_RESULT_SESSIONS,
  createEventPush,
} from "./lib/event-push.js";

export const name = "dsh-dispatch-hub";

export const inject = ["webServer"];

/**
 * Verified dsh range. dsh's own plugin loader evaluates the same constraint
 * from this package's `dsh.engines.dsh` and refuses an incompatible install,
 * so the constant in ./lib/compare.js is the single source for both the
 * manifest range and the runtime check below (which catches a host that
 * changed under an installed plugin).
 */
export { SUPPORTED_DSH_RANGE };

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
 * 0.6.x 的缺省取值，也是 0.7.0 之后仍留在老 profile 里的常见写法。
 *
 * 从 0.9.5 起它和 `api` 一样静默：Config 缺省值本身就是它，未配置的 profile
 * 会读到同一个字符串，因此对它告警等于「每次启动都对没配错的人喊一声」。
 */
const LEGACY_DEFAULT_TRANSPORT = "auto";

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
 * The one exception is `auto`: it is the 0.6.x default, so an unconfigured
 * profile reads back exactly that value. Warning about the default is not
 * honesty, it is noise on every start, and 0.9.5 treats it like `api`.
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
    const normalized = value.toLowerCase();
    if (normalized === "" || normalized === API_TRANSPORT || normalized === LEGACY_DEFAULT_TRANSPORT) {
      return false;
    }
    sent = true;
    warn(
      'dsh-dispatch-hub: transport "' + value + '" is ignored — this plugin only ' +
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
  transport: applyVolatile(z.string().default("api")),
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
   * 是否把本实例（端口/dsh 版本/托管方式）登记到 `$DSH_HOME/dispatch-hub-instances/`。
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
  /**
   * 审批回传段（1.0.0 合并自原 dsh-approval-rt 0.3.4）：默认值与那边逐字一致。
   * serviceName 默认仍为 webSubmitApprovals，兼容旧消费方。
   */
  approval: z.object({
    enabled: z.boolean().default(DEFAULT_APPROVAL_CONFIG.enabled),
    serviceName: z.string().default(DEFAULT_APPROVAL_CONFIG.serviceName),
    timeoutMs: z.number().default(DEFAULT_APPROVAL_CONFIG.timeoutMs),
    retentionMs: z.number().default(DEFAULT_APPROVAL_CONFIG.retentionMs),
    notifyUrl: z.string().default(DEFAULT_APPROVAL_CONFIG.notifyUrl),
    notifyTimeoutMs: z.number().default(DEFAULT_APPROVAL_CONFIG.notifyTimeoutMs),
    notifyToken: z.string().default(DEFAULT_APPROVAL_CONFIG.notifyToken),
  }).default({}),
  /**
   * 会话事件外推（1.0.0 新增）：POST 到桥的 /internal/event。
   * 缺 url/token 时静默关闭并 warn 一次（不报错）；token 可走 DSH_EVENT_PUSH_TOKEN。
   */
  eventPush: z.object({
    enabled: z.boolean().default(true),
    url: z.string().default(DEFAULT_EVENT_PUSH_URL),
    token: z.string().default(""),
    /** turn/end 附带正文的字符上限（超出截断并标注原长）。 */
    maxResultChars: z.number().default(DEFAULT_MAX_RESULT_CHARS),
    /** 会话正文缓冲的会话表上限（有界，超限淘汰最旧）。 */
    maxResultSessions: z.number().default(DEFAULT_MAX_RESULT_SESSIONS),
  }).default({}),
});

// 版本解析/比较与兼容区间判定搬到了 ./lib/compare.js（0.9.3，纯搬运）。
// 必须「先 import 再 export」两步走：`export { x } from "./m.js"` 不创建本地绑定，
// 而 apply() 里要直接调用 satisfiesDsh()。外部导入路径不变。
export { compareVersions, parseVersion, satisfiesDsh };

// readManifest / DSH_ALIAS_PACKAGES / isDshManifest / detectDshVersion 搬到了
// ./lib/status.js（0.9.3，纯搬运）。同样「先 import 再 export」：apply() 里要
// 直接调用 detectDshVersion()，转发导出不会创建本地绑定。
export { DSH_ALIAS_PACKAGES, detectDshVersion, isDshManifest };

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
 * The rule itself lives in `security-gates.js` — one implementation for the host
 * mount and the standalone listener. `new URL("http://[::1]:3080").hostname` is
 * `"[::1]"` (the brackets are part of the WHATWG serialization), so a bare
 * `"::1"` comparison never matched and an IPv6 loopback visit was 403'd; both
 * spellings are accepted there.
 */
export { createHostGate, hostGateFromContext, isLoopbackHost };

/**
 * Reject a state-changing request that a browser could have forged.
 *
 * The Host check above stops DNS rebinding, but it cannot stop a plain web page:
 * a cross-origin `fetch` with `content-type: text/plain` is a CORS *simple
 * request*, so the browser sends it without a preflight and only withholds the
 * response. The request still lands, and `POST /x/headless` with
 * `permission: danger-full-access` is local code execution. Measured before the
 * fix (2026-12-04): `content-type: text/plain` with `Origin: https://evil.example`
 * reached the handler.
 *
 * The gates themselves live in `security-gates.js` — the same ones the standalone
 * A2A listener applies, so the two surfaces cannot drift apart again.
 *
 * @param req - the incoming request.
 * @param isTrustedHost - the Host fence an `Origin` must also satisfy; defaults
 *   to loopback-only (the standalone listener's behaviour).
 * @returns `undefined` when allowed, else the HTTP status and message to send.
 */
export function rejectForeignRequest(req, isTrustedHost = isLoopbackHost) {
  return guardStateChangingRequest(req.headers, req.method, isTrustedHost);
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
// CODE_ENDPOINT_UNAVAILABLE 由 lib/rpc.js 定义并在此 re-export（外部契约不变）。
export { CODE_ENDPOINT_UNAVAILABLE };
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

export async function apply(ctx, config) {
  // 路由表与运维逃生开关是配置的纯函数，归 ./lib/apply-config.js。
  const routes = resolveRoutes(config);
  const {
    prefix,
    headless: HEADLESS,
    status: STATUS,
    events: EVENTS,
    health: HEALTH,
    active: ACTIVE,
    instances: INSTANCES,
    history: HISTORY,
    adopt: ADOPT,
    restart: RESTART,
    cancel: CANCEL,
  } = routes;

  // Host version gate: dsh's loader already refuses an install outside
  // `dsh.engines.dsh`; this catches a host swapped underneath a working
  // install. Unknown versions are reported, never blocked.
  const dshVersion = detectDshVersion();
  const dshCompatible = dshVersion === void 0 ? void 0 : satisfiesDsh(dshVersion);
  if (dshCompatible === false) {
    console.warn(
      "dsh-dispatch-hub: host dsh " + dshVersion + " is outside the supported range " +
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

  // 不在 apply() 时清旧 cookie：桌面版重挂插件/同进程再 apply 时，盘上那份
  // 对本进程仍然有效，删掉会让同机桥立刻 401。真正被拒（401）时由 rpc.js 的
  // apiFetch 重换分支清文件；新 cookie 落盘则直接覆盖。
  // /api 通道（换 cookie、401 重换一次、endpoint 拼写与参数名协商）搬到了
  // ./lib/rpc.js：它只需要凭据状态、本进程的 base URL 与 connection 服务，
  // 其余状态都归它自己持有。
  const rpcClient = createRpcClient({
    credential,
    baseUrl: () => {
      const protocol = ctx.webServer.protocol ?? "http:";
      return protocol + "//127.0.0.1:" + ctx.webServer.port;
    },
    getConnection: () => ctx.get("connection") ?? ctx.root?.get?.("connection"),
    getLaunchToken: () => launchTokenFromEntryUrl(),
  });

  /**
   * 取本进程的启动令牌（0.3.0 起 /api 只认它换来的 version-2 cookie）。
   *
   * 令牌只活在 host-authentication-token 的 BrowserAuth 实例里，插件拿不到；
   * 但 harness 打印登录 URL、桌面版取登录链接走的都是 `webserver/entry-url`
   * 事件 —— 注册在该事件上的 auth 插件会把带 `?token=` 的根 URL 推进 entries。
   * 这里复用同一条事件，是官方口径里唯一不落盘的取法。
   */
  function launchTokenFromEntryUrl() {
    const webServer = ctx.get?.("webServer") ?? ctx.webServer;
    if (webServer === void 0) return void 0;
    const protocol = webServer.protocol ?? "http:";
    const entries = [];
    try {
      ctx.emit(webServer, "webserver/entry-url", protocol + "//127.0.0.1:" + webServer.port, entries);
    } catch {
      return void 0;
    }
    for (const entry of entries) {
      if (typeof entry?.url !== "string") continue;
      try {
        const token = new URL(entry.url).searchParams.get("token");
        if (token !== null && token !== "") return token;
      } catch {
        // 条目里的 url 不合法就跳过，继续找下一个。
      }
    }
    return void 0;
  }
  const credentialReady = rpcClient.credentialReady;

  // 预热凭据：同机桥（a2a-bridge）是独立进程，0.3.0 起的回环面探活要签名
  // cookie，而插件原本只在「有人投递」时才懒换凭据 —— 桌面版尤其致命：
  // Electron 主进程的内存里握着启动令牌，外部既不落盘也读不到，桥永远等不到
  // 那份 cookie 落盘。这里在 web 服务就绪后主动换一次；失败（false 或异常）
  // 都退避重试，见 createCredentialWarmer。
  const credentialWarmer = createCredentialWarmer({ credentialReady });
  const warmStart = setTimeout(() => credentialWarmer.warm(), 1500);
  if (typeof warmStart.unref === "function") warmStart.unref();
  ctx.effect(
    () => () => {
      clearTimeout(warmStart);
      credentialWarmer.stop();
    },
    "dsh-dispatch-hub credential warm-up",
  );

  const rpc = rpcClient.rpc;
  const allowUnsupported = resolveAllowUnsupported(config);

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

  // 工作区解析、会话探活、权限预设、事件分页搬到了 ./lib/session-ops.js：
  // /x 与 A2A 两个面必须用同一份实现，否则「会话活着没有」会漂移。
  const sessionOps = createSessionOps({ rpc, ctx });
  const ensureWorkspace = sessionOps.ensureWorkspace;
  const attachSession = sessionOps.attachSession;
  const liveSession = sessionOps.liveSession;
  const setSessionPermission = sessionOps.setSessionPermission;
  const readHistory = sessionOps.readHistory;
  const cancelOnce = createCancelHandler({ rpc, credentialReady });

  // /x 各端点处理体搬到了 ./lib/routes.js。health 例外：它的响应字面量被
  // transport.test.mjs 按本文件源码形状锁定，必须留在这里（见该测试 ② 段）。
  const routeHandlers = createHeadlessRoutes({
    rpc,
    readHistory,
    liveSession,
    ensureWorkspace,
    attachSession,
    setSessionPermission,
    cancelOnce,
    optionalString,
    readBody,
    sendJson,
    codeBadRequest: CODE_BAD_REQUEST,
    supportedDshRange: SUPPORTED_DSH_RANGE,
    config,
    ctx,
    dshVersion,
    dshCompatible,
    allowUnsupported,
  });

  /**
   * Host fence for `/x`: loopback plus the authorities this dsh deployment
   * trusts (`connection.trustedHosts`, `webServer.host`). Read per request so a
   * `connection` service provided after this plugin mounts is still honoured;
   * without it the fence is loopback-only. Shared with the `/a2a` host mount
   * through the same `security-gates.js` predicate.
   */
  function isTrustedHost(host) {
    return hostGateFromContext(ctx)(host);
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "prefix",
        path: prefix,
        handler: async (req, res) => {
          if (!isTrustedHost(req.headers.host)) {
            sendJson(res, 403, { ok: false, error: "forbidden" });
            return;
          }
          // Second gate: refuse browser-forged cross-site writes. See
          // rejectForeignRequest for why the Host check alone is not enough.
          const foreign = rejectForeignRequest(req, isTrustedHost);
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

        // 端点分支族由 ./lib/routes.js 按原来的 if 链顺序分派；命中即已应答。
        if (await routeHandlers.dispatch(req, res, url)) return;

        sendJson(res, 404, { ok: false, error: "not found" });
      },
    }),
    "dsh-dispatch-hub routes",
  );

  // ---- A2A 三个面（宿主路由 / 独立监听 / a2a_call 工具）----
  // 装配顺序与逐段失败策略都在 ./lib/a2a-mount.js，这里只提供依赖。
  const approvalSettings = resolveApprovalConfig(config.approval);
  const { approvals: approvalsHost } = mountA2ASurfaces({
    ctx,
    config,
    logger: console,
    approvalServiceName: approvalSettings.serviceName,
    deps: createA2ADeps({ config, ctx, rpc, sessionOps, io: { readBody, sendJson } }),
  });
  // ---- 审批回传（1.0.0 起并入 hub，原 dsh-approval-rt）----
  // 监听没起来 / 配置关闭时 mountApprovals 不接管 approval/request（R4）。
  mountApprovals({ ctx, config: config.approval, host: approvalsHost, logger: console });
  // ---- 会话事件外推（1.0.0 新增）----
  // 关闭或缺少 url/token 时 enabled=false，observe 一律 no-op（行为与未加该功能前一致）。
  const eventPush = createEventPush({ config: config.eventPush, logger: console });
  const disposeEventPush = ctx.on("session/event", (session, event) => {
    eventPush.observe(session, event);
  });
  ctx.effect(() => () => {
    if (typeof disposeEventPush === "function") disposeEventPush();
    eventPush.close();
  }, "dsh-dispatch-hub event push");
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
        "dsh-dispatch-hub: could not publish the instance registry under " +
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
      "dsh-dispatch-hub instance registry",
    );
  }
}
