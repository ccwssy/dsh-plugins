/**
 * dsh-dispatch-hub — 本进程自己那条 /api 通道。
 *
 * 0.9.3 从 index.js 的 apply() 闭包里原样搬出，行为零变化：仍是「换一次
 * cookie、401 重换一次、按描述符错误协商 endpoint 拼写与参数名」这一套。
 * 唯一的结构变化是把闭包变量换成工厂参数（credential / baseUrl /
 * getConnection），因为 ctx 与凭据状态归 apply() 所有。
 *
 * 为什么要那条通道：dsh 0.2.1-alpha.4 起 /api 由 Connection.admit() 把关，
 * 需要从进程启动令牌换来的签名 cookie；令牌是进程内的、从不落盘。所以插件
 * 向进程内的 connection 服务要带令牌的 /connect URL，换一次，之后每个 /api
 * 请求都重放这个 cookie。
 *
 * @author 小鱼2
 * 1.0.1 凭据修复（小鱼）：交换失败（false / throw）不再永久缓存；失败给一行
 * 节流日志；旧 cookie 只在 401 时抹掉；预热重试抽成 createCredentialWarmer。
 */
import { randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * 本 harness 根本没这个端点（或拒绝所有已知 payload 形态）。
 *
 * 它不是业务拒绝：重试无意义，所以用 code 说明，而不是让调用方去解析文案。
 */
export const CODE_ENDPOINT_UNAVAILABLE = "endpoint-unavailable";

/** Every Set-Cookie the response carries, across Node versions. */
function readSetCookies(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const single = headers.get("set-cookie");
  return single === null ? [] : [single];
}

/** 桥读取用的凭据文件：$DSH_HOME/storages/dsh-dispatch-hub/cookie（0600）。 */
function credentialFile() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "storages", "dsh-dispatch-hub", "cookie");
}

/** 把换到的 cookie 写给同机桥；写失败只影响桥探活，不影响本进程投递。 */
function persistCredential(cookie) {
  const file = credentialFile();
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, cookie + "\n", { mode: 0o600 });
  } catch {
    // 落盘失败不抛：本进程凭据已 adopt，/api 通道照常可用。
  }
}

/** 进程退出/凭据作废时抹掉文件，避免桥拿旧 cookie 反复 401。 */
export function clearCredentialFile() {
  try {
    rmSync(credentialFile(), { force: true });
  } catch {
    // 文件不存在或不可写都不影响调用方。
  }
}

/** 同一失败原因多久之内不再重复告警（避免每次探活/预热都刷屏）。 */
const CREDENTIAL_WARN_THROTTLE_MS = 60_000;

/**
 * 凭据预热循环：失败（交换返回 false 或抛错）也退避重试，直到成功或次数用尽。
 *
 * 交换拿不到启动令牌时是 `return false` 而不是异常 —— 旧实现只 `.catch()`
 * 重试，于是 false 被缓存后永不重试，桌面版的 cookie 文件再也不会出现。
 *
 * 退避：2s 起翻倍、单次封顶 30s；默认最多再试 8 次，总窗口约 2.5 分钟。
 *
 * @param options.credentialReady - () => Promise<boolean>，来自 createRpcClient。
 * @param options.setTimeout - timer 工厂（测试注入手动推进）。
 * @param options.clearTimeout - 对应的清理函数。
 * @param options.maxRetries - 失败后最多再试几次（默认 8）。
 * @param options.baseDelayMs - 首次退避（默认 2000）。
 * @param options.maxDelayMs - 单次退避封顶（默认 30000）。
 * @returns `{ warm(attempt?), stop() }`。
 */
export function createCredentialWarmer(options = {}) {
  const credentialReady = options.credentialReady;
  const maxRetries = options.maxRetries ?? 8;
  const baseDelayMs = options.baseDelayMs ?? 2000;
  const maxDelayMs = options.maxDelayMs ?? 30000;
  const schedule =
    typeof options.setTimeout === "function" ? options.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const unschedule =
    typeof options.clearTimeout === "function" ? options.clearTimeout : (handle) => clearTimeout(handle);

  let stopped = false;
  let timer;
  let hasTimer = false;

  function retryFrom(attempt) {
    if (attempt >= maxRetries) return;
    const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
    timer = schedule(() => {
      hasTimer = false;
      warm(attempt + 1);
    }, delay);
    hasTimer = true;
    if (timer !== null && typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  }

  function warm(attempt = 0) {
    if (stopped) return;
    credentialReady().then(
      (ready) => {
        if (stopped || ready === true) return;
        retryFrom(attempt);
      },
      () => {
        if (stopped) return;
        retryFrom(attempt);
      },
    );
  }

  return {
    warm,
    stop() {
      stopped = true;
      if (hasTimer) {
        unschedule(timer);
        hasTimer = false;
      }
    },
  };
}

/**
 * @param options.credential - createCredentialState() 的那个对象（apply 拥有）。
 * @param options.baseUrl - () => "http://127.0.0.1:<port>"。
 * @param options.getConnection - () => 进程内 connection 服务（可能 undefined）。
 * @returns {{rpc: Function, credentialReady: Function, apiFetch: Function}}
 */
export function createRpcClient(options) {
  const credential = options.credential;
  const baseUrl = options.baseUrl;
  const getConnection = options.getConnection;
  const getLaunchToken = options.getLaunchToken;
  const warn = typeof options.warn === "function" ? options.warn : (line) => console.warn(line);
  let credentialExchange;
  let warnedReason = "";
  let warnedAt = 0;

  /** 交换失败一行日志；同一原因 60s 内不重复刷。 */
  function warnExchangeFailure(reason) {
    const now = Date.now();
    if (reason === warnedReason && now - warnedAt < CREDENTIAL_WARN_THROTTLE_MS) return;
    warnedReason = reason;
    warnedAt = now;
    warn("dsh-dispatch-hub: credential exchange failed (" + reason + ")");
  }

  /**
   * Mint the /api credential from this process's own launch token: ask the
   * in-process connection service for the tokenized /connect URL, then keep
   * the cookie it sets. Returns false when the harness does not need one
   * (older 0.2.x, where /api is open on loopback) or when no launch token is
   * available yet — the caller must not treat false as a cached result.
   */
  async function exchangeCredential() {
    const connection = getConnection();
    const connect = new URL("/connect", baseUrl());
    connect.searchParams.set("interactions", "answer");
    let url;
    if (connection !== void 0 && typeof connection.authenticatedUrl === "function") {
      url = connection.authenticatedUrl(connect.href);
    } else {
      // 0.3.0 起 connection 服务不再暴露 authenticatedUrl（它搬进了
      // @deepseek-ai/dsh-host-authentication-token 的 BrowserAuth 实例，
      // 插件拿不到）。改走同一条 /connect：自己把进程启动令牌拼进 query。
      // 令牌来自 webserver/entry-url 事件（harness 自己打印登录 URL 时
      // 用的就是这条路），见 getLaunchToken。令牌可能晚于 apply 就绪：
      // 这里返回 false 而不是抛错，等下一次 credentialReady() 重换。
      const token = getLaunchToken === undefined ? undefined : getLaunchToken();
      if (token === undefined || token === "") {
        warnExchangeFailure(
          connection === void 0 && getLaunchToken === void 0 ? "no connection" : "no launch token",
        );
        return false;
      }
      connect.searchParams.set("token", token);
      url = connect.href;
    }
    let res;
    try {
      res = await fetch(url, {
        method: "GET",
        redirect: "manual",
      });
    } catch (error) {
      warnExchangeFailure("fetch failed: " + (error && error.message ? error.message : String(error)));
      throw error;
    }
    if (res.status < 300 || res.status >= 400) {
      warnExchangeFailure("HTTP " + res.status);
      throw new Error("credential exchange failed: HTTP " + res.status);
    }
    const cookies = readSetCookies(res.headers)
      .map((value) => value.split(";")[0].trim())
      .filter(Boolean);
    if (cookies.length === 0) {
      warnExchangeFailure("no session cookie");
      throw new Error("credential exchange returned no session cookie");
    }
    credential.adopt(cookies.join("; "));
    // 同机桥（a2a-bridge）跑在另一个进程里，拿不到进程内令牌；把换到的 cookie
    // 落到 0600 文件，桥按同一 DSH_HOME 读取即可探活/投递。0.3.0 起回环面
    // /x/headless 全组端点都要凭据，这是唯一不预共享密钥的通道。
    persistCredential(cookies.join("; "));
    return true;
  }

  function credentialReady() {
    if (credentialExchange === void 0) {
      credentialExchange = exchangeCredential().then(
        (ready) => {
          // 换不到不是可复用的结果：false 不缓存，下一次调用重新交换。
          if (ready !== true) credentialExchange = void 0;
          return ready;
        },
        (error) => {
          credentialExchange = void 0;
          throw error;
        },
      );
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
      // 被拒的旧 cookie 从盘上抹掉：桥若先读到它只会继续 401，等下面重换的
      // 新 cookie 落盘即可恢复。
      clearCredentialFile();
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
    const body = parseRpcBody(endpoint, res.status, text);
    const result = body && body.result;
    if (!result || !result.ok) return classifyRpcFailure(endpoint, body);
    return { value: result.value, used };
  }

  /** A non-JSON body: the HTTP status is the only useful detail left. */
  function parseRpcBody(endpoint, status, text) {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        "/api/" + endpoint + " returned HTTP " + status + ": " +
          (text.trim().slice(0, 200) || "(empty body)"),
      );
    }
  }

  /**
   * A rejected RPC, split into the two things the caller can act on:
   *
   *   {envelope} / {param} — a descriptor complaint we correct in place and retry;
   *   a thrown Error        — a real failure, carrying the harness's own `code`
   *                           (e.g. `session/not-found`) so a caller can tell
   *                           "the session is gone" from "the channel is broken"
   *                           without matching prose.
   */
  function classifyRpcFailure(endpoint, body) {
    const result = body && body.result;
    const error = result && result.error;
    const message = error && error.message;
    if (typeof message === "string") {
      // Envelope rejected: the harness wants the bare payload, not {args}.
      if (message.includes("plain-object args field")) return { envelope: "bare" };
      // Param name rejected: "missing \"request\"" / "missing \"_request\"".
      const miss = message.match(/missing\s+"([\w$]+)"/);
      if (miss !== null) return { param: miss[1] };
    }
    const failure = new Error(message ? message : JSON.stringify(error || body || "rpc failed"));
    if (typeof error?.code === "string" && error.code !== "") failure.code = error.code;
    throw failure;
  }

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

  return { apiFetch, credentialReady, rpc };
}
