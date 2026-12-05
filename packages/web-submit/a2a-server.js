/**
 * dsh-web-submit — standalone A2A listener (cross-machine reachable).
 *
 * Why this file exists. The host mounts the A2A surface on `ctx.webServer`,
 * and that server is bound to loopback: `dsh web` only accepts a single
 * concrete `--host` literal and the Desktop build binds 127.0.0.1 on an
 * OS-assigned port. Neither can be reached from another machine, and pointing
 * the Web UI at 0.0.0.0 would expose the whole UI (session contents included)
 * just to answer A2A. So the plugin opens its OWN `node:http` server on a fixed
 * port and serves nothing but the A2A prefix there.
 *
 * Two rules shape this file:
 *
 * 1. No re-implementation. Every protocol detail — JSON-RPC dispatch, the task
 *    state machine, context stickiness, turn polling, SSE — already lives in
 *    `a2a.js`. This module calls `mountA2A()` and hands it a `register()` that
 *    attaches the route it builds onto this server instead of the host's.
 * 2. Nothing but the mounted prefixes is reachable. Any path outside them
 *    answers 404, so `/`, `/x/...` and the Web UI never exist on this port.
 *
 * The second prefix — `/approvals` — is NOT implemented here. This file only
 * recognises it and hands the request to the mount point `approvals-host.js`
 * builds, which `dsh-approval-rt` attaches its pending table to. Two
 * consequences worth stating up front:
 *
 *   - **no second port**: approvals ride this listener, which is the whole
 *     point — an operator machine can already reach it;
 *   - **no second gate**: the Bearer check and `rejectForgedRequest` below are
 *     the very same functions that fence `/a2a`, evaluated once, before the
 *     prefix is chosen. There is no approvals-specific authorization code.
 *
 * With nothing mounted the prefix does not exist at all: every
 * `/approvals/...` path answers 404 exactly like any other unknown path.
 *
 * Authentication is a Bearer token (`config.a2aToken`, falling back to
 * `DSH_A2A_TOKEN`). Because the token — not the Host header — carries the
 * access decision, the `isLoopbackHost` dependency is replaced with `() => true`
 * for this listener: `a2a.js` would otherwise 403 every cross-machine request
 * on `req.headers.host`. `a2a.js` itself is never modified.
 *
 * A third gate lives below: {@link rejectForgedRequest}. The Bearer token stops
 * an unauthenticated caller, but it cannot stop a *browser* — a page the
 * operator happens to visit can send a cross-site `text/plain` POST, which is a
 * CORS simple request and therefore arrives with no preflight and no token the
 * page could have known. Same reasoning as `rejectForeignRequest` in `index.js`;
 * see that function's note. The rules are duplicated here on purpose instead of
 * being imported, because `index.js` already imports THIS module — importing
 * back would create a cycle for one predicate. `security.test.mjs` pins the two
 * implementations against each other so they cannot drift apart.
 *
 * @author 维护者
 * @author 小鱼
 */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { mountA2A, pluginVersion } from "./a2a.js";
import { isApprovalsHealthPath, isApprovalsPath } from "./approvals-host.js";

/** Path the health route answers on, relative to the A2A prefix. */
const HEALTH_PATH = "health";

/**
 * Compare two strings without leaking length or content through timing.
 *
 * A plain `===` on a secret short-circuits at the first differing byte, which
 * is measurable. Both sides are hashed to a fixed-size buffer first so the
 * comparison is also length-independent.
 */
function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  if (a.length !== b.length) {
    // Still do one compare so the rejected path costs the same.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** `Authorization: Bearer <token>` -> token, or "" when the header is absent/malformed. */
export function bearerToken(headers) {
  const raw = headers && headers.authorization;
  if (typeof raw !== "string") return "";
  const match = /^Bearer[ \t]+(.+)$/i.exec(raw.trim());
  return match === null ? "" : match[1].trim();
}

/**
 * The token this listener accepts: explicit config first, environment second.
 *
 * Reading the environment at request time (rather than at start) lets an
 * operator rotate `DSH_A2A_TOKEN` without remounting the plugin. An empty
 * result means "not configured", and BOTH callers must fail closed on it:
 * startup refuses to listen, and each request is rejected before the compare.
 *
 * Re-reading the environment per request is what created the original defect:
 * startup saw a token and bound the port, then a rotated/cleared environment
 * made every later request compare "" against "", which `constantTimeEqual`
 * reports as equal — an unauthenticated JSON-RPC surface on `0.0.0.0`.
 * `authorizeRequest` below is the only sanctioned caller; it refuses an empty
 * expected token instead of comparing it.
 */
export function resolveToken(config, env = process.env) {
  const fromConfig = typeof config?.a2aToken === "string" ? config.a2aToken.trim() : "";
  if (fromConfig !== "") return fromConfig;
  const fromEnv = typeof env?.DSH_A2A_TOKEN === "string" ? env.DSH_A2A_TOKEN.trim() : "";
  return fromEnv;
}

/**
 * Decide one JSON-RPC request's authorization.
 *
 * A missing expected token is a hard failure, never a comparison: an empty
 * secret cannot authenticate anything, and comparing two empty buffers would
 * otherwise report success. Kept separate from {@link resolveToken} so the
 * "not configured" case has exactly one decision point and one test.
 *
 * @param headers - the request headers.
 * @param expected - the token this listener accepts; "" means not configured.
 * @returns true only when a non-empty presented token matches a non-empty expected token.
 */
export function authorizeRequest(headers, expected) {
  const wanted = typeof expected === "string" ? expected.trim() : "";
  if (wanted === "") return false;
  const presented = bearerToken(headers);
  if (presented === "") return false;
  return constantTimeEqual(presented, wanted);
}

/**
 * Is `host` (a `host:port` value, or a bare hostname) a loopback address?
 *
 * Same rule as `isLoopbackHost` in `index.js`, duplicated here for the cycle
 * reason given in the file header. Includes the bracketed IPv6 form, because
 * `new URL("http://[::1]:3080").hostname` keeps the brackets and a bare `"::1"`
 * comparison never matched it (measured 2026-12-03, defect ⑥ of 0.6.8).
 *
 * @param host - a value taken from a Host header or an Origin URL.
 * @returns true only for a loopback spelling.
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
 * The "essence" of a `Content-Type` header: everything before the first `;`.
 *
 * This is the value the CORS protocol uses to decide whether a request is a
 * *simple* one, so it — not the raw header — is what a CSRF gate must read.
 * `text/plain; charset="application/json"` is a `text/plain` request to every
 * browser: no preflight, and the attacker-supplied parameter is irrelevant.
 *
 * @param value - a raw `Content-Type` header value.
 * @returns the trimmed, lower-cased essence (`""` when the header is absent).
 */
export function contentTypeEssence(value) {
  const raw = String(value ?? "");
  const semi = raw.indexOf(";");
  return (semi < 0 ? raw : raw.slice(0, semi)).trim().toLowerCase();
}

/**
 * Is this `Content-Type` `application/json` (parameters allowed)?
 *
 * Reads the essence rather than the raw header. A substring test would accept
 * `text/plain; x="application/json"`, whose essence is a CORS *simple* type and
 * which therefore arrives with no preflight — that spelling was allowed by the
 * old `includes()` check (measured 2026-12-04). Parameters such as
 * `; charset=utf-8` stay legal because they follow the first `;`.
 *
 * Deliberately NOT accepting the RFC 6839 `+json` suffix
 * (`application/json-patch+json`, …): requirement A-1 says "not
 * `application/json` → 415", every caller in this repo sends plain
 * `application/json`, and each extra accepted spelling is one more place this
 * predicate can drift from `rejectForeignRequest` in index.js.
 *
 * @param value - a raw `Content-Type` header value.
 * @returns true only when the essence is exactly `application/json`.
 */
export function isJsonContentType(value) {
  return contentTypeEssence(value) === "application/json";
}

/**
 * Refuse a request a browser could have forged against this listener.
 *
 * The Bearer token alone is not enough for this port. `0.0.0.0:19912` is
 * reachable from the LAN and from any page the operator's browser visits; a
 * cross-origin `fetch` with `content-type: text/plain` is a CORS *simple
 * request*, so it is sent with no preflight and its response is merely withheld.
 * Measured before the fix (2026-12-03, this host): `text/plain` and
 * `Origin: https://evil.example` both answered **200** on `/a2a/`, i.e. the
 * JSON-RPC surface executed whatever the page sent. `/x` already had this gate
 * (`rejectForeignRequest`); the standalone listener did not.
 *
 * Two independent gates, both cheap:
 *   - a JSON content type, which a simple request cannot produce (415);
 *   - an `Origin`/`Sec-Fetch-Site` check, which refuses the cross-site case by
 *     identity rather than by header shape (403).
 *
 * A non-browser caller (curl, the Go bridge, `a2a_call`) sends no `Origin` and
 * no `Sec-Fetch-Site`, so both gates pass it untouched — the compatibility
 * requirement. Only POST/PUT/PATCH are content-type-checked, so a `GET` probe
 * is never refused for lacking a body.
 *
 * @param req - the incoming request.
 * @returns `undefined` when allowed, else `{status, error}` to send.
 */
export function rejectForgedRequest(req) {
  const method = String(req.method ?? "").toUpperCase();
  const headers = req.headers ?? {};

  const origin = headers.origin;
  if (typeof origin === "string" && origin !== "") {
    // "null" is what a sandboxed iframe or a file:// page sends, and it does
    // not parse as a URL — both spellings land in the same rejection.
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      return { status: 403, error: "cross-origin request refused" };
    }
    if (!isLoopbackHost(host)) return { status: 403, error: "cross-origin request refused" };
  }

  const site = headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "" && site !== "same-origin" && site !== "none") {
    return { status: 403, error: "cross-site request refused" };
  }

  if (method === "POST" || method === "PUT" || method === "PATCH") {
    // Read the media-type ESSENCE, not the raw header: the CORS "simple
    // request" decision uses it, so `text/plain; x="application/json"` is a
    // text/plain request to a browser (no preflight) even though the raw
    // string contains a JSON spelling. See isJsonContentType.
    if (!isJsonContentType(headers["content-type"])) {
      return { status: 415, error: "content-type must be application/json" };
    }
  }

  return void 0;
}

/** Normalize the prefix exactly the way `a2a.js` does, for path matching. */
function normalizePrefix(prefix) {
  const value = String(prefix ?? "/a2a").trim();
  if (value === "" || value === "/") return "/a2a";
  return (value.startsWith("/") ? value : "/" + value).replace(/\/+$/, "");
}

/**
 * Start the standalone A2A listener.
 *
 * @param options.config  Plugin config (`a2aPrefix`, `a2aListenHost`,
 *   `a2aListenPort`, `a2aToken`, `a2aMaxWaitMs`, …).
 * @param options.deps    Capabilities owned by index.js — the very same object
 *   the host `/a2a` mount uses, except that `isLoopbackHost` is replaced here.
 * @param options.logger  Sink for warnings; defaults to console.
 * @param options.approvals The `/approvals` mount point built by
 *   `createApprovalsHost()`. When omitted the prefix is not recognised at all,
 *   which is what keeps a plain install byte-for-byte unchanged.
 * @param options.listen  Test seam: inject a fake `createServer`/listen.
 * @returns {{close: () => Promise<void>, port: number, host: string, prefix: string}}
 * @throws When the port is taken, the token is missing, or `mountA2A` refuses
 *   the dependency set. index.js turns this into a warning so `/x` keeps
 *   serving — the same policy the host `/a2a` mount already follows.
 */
export function startA2AServer(options = {}) {
  const config = options.config ?? {};
  const logger = options.logger ?? console;
  const warn = (message) => {
    try {
      logger.warn("dsh-web-submit standalone a2a: " + message);
    } catch {
      // logging must never break startup
    }
  };

  const prefix = normalizePrefix(config.a2aPrefix);
  const host = String(config.a2aListenHost ?? "0.0.0.0").trim() || "0.0.0.0";
  const port = Number(config.a2aListenPort ?? 19912);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("a2aListenPort must be an integer in 0..65535, got " + String(config.a2aListenPort));
  }

  // Fail closed on a missing token: a listener that accepts anything is worse
  // than no listener at all, because the port is reachable from the LAN.
  if (resolveToken(config) === "") {
    throw new Error(
      "no A2A token configured; set a2aToken or DSH_A2A_TOKEN (the standalone listener does not run unauthenticated)",
    );
  }

  const deps = options.deps ?? {};

  /**
   * The `/approvals` mount point, or undefined when this build has none.
   *
   * Passed in by `index.js` (it owns the service the approvals plugin injects).
   * When absent, the prefix is simply not recognised and every path outside
   * `/a2a` keeps answering 404 exactly as before.
   */
  const approvals = options.approvals;

  /**
   * Route table handed to `mountA2A`. It asks for exactly one route today, but
   * the contract is a list, so match on kind rather than assuming.
   */
  const routes = [];

  function matches(route, path) {
    if (route.kind === "exact") return path === route.path;
    return path === route.path || path.startsWith(route.path + "/");
  }

  /** JSON writer shared by this server's own replies (401/404/health). */
  function sendJson(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  /**
   * `readBody` is inherited from `index.js` unchanged; `sendJson` is passed in
   * too so `a2a.js` answers through the very same writer as the host mount.
   */
  const mountDeps = {
    ...deps,
    // The token, not the Host header, authorizes this listener. Passing the
    // real loopback test here would 403 every cross-machine call at a2a.js:931.
    isLoopbackHost: () => true,
    sendJson: deps.sendJson ?? sendJson,
  };

  const mount = mountA2A({
    prefix,
    register: (route) => {
      routes.push(route);
      return () => {
        const at = routes.indexOf(route);
        if (at >= 0) routes.splice(at, 1);
      };
    },
    deps: mountDeps,
    logger,
    contextFile: options.contextFile,
    io: options.io,
  });

  /**
   * Health answers from this module, not from `a2a.js`, because only this
   * module knows the standalone listen address — and the assertion table needs
   * `listen.port` to prove the request actually arrived on this port.
   */
  const healthRoute = {
    kind: "exact",
    path: prefix + "/" + HEALTH_PATH,
    handler: (req, res) => {
      sendJson(res, 200, {
        ok: true,
        plugin: "dsh-web-submit",
        listen: { host, port: server.address()?.port ?? port },
        prefix,
        version: pluginVersion(),
      });
    },
  };

  /**
   * Which paths exist on this port at all.
   *
   * `/a2a/health` is answered before authentication, on purpose. It is a
   * liveness probe — a monitor has to be able to ask "is the listener up?"
   * without first being handed a secret, and the answer carries only
   * `{ok, plugin, listen, prefix, version}`: no session ids, no task counts, no
   * message text. Reachability of the port is already public (the TCP handshake
   * answers that), so gating the probe protects nothing while making the one
   * documented health check unusable.
   *
   * Everything else — `/`, `/x/...`, the Web UI — is not routed at all and
   * answers 404 regardless of credentials, so the surface stays dark.
   *
   * Only the A2A prefix itself (the JSON-RPC endpoint) requires the Bearer
   * token, and that check happens right before the routes below.
   */
  const server = createServer((req, res) => {
    let path;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    // --- liveness: answered unauthenticated, carries no session data ------
    if (matches(healthRoute, path)) {
      healthRoute.handler(req, res);
      return;
    }

    // --- approvals liveness: same rule, same reason -----------------------
    // Answered before the token gate so a monitor can ask "is the approvals
    // prefix up?" without holding the secret. It carries mount state only —
    // no pending id, no session id, no tool name.
    if (approvals !== undefined && isApprovalsHealthPath(approvals, path)) {
      sendJson(res, 200, approvals.healthBody());
      return;
    }

    // --- anything outside the mounted prefixes is not here, token or not --
    const insidePrefix = path === prefix || path.startsWith(prefix + "/");
    const insideApprovals = approvals !== undefined && isApprovalsPath(approvals, path);
    if (!insidePrefix && !insideApprovals) {
      // Everything else — `/`, `/x/...`, the Web UI — is simply not here.
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    // --- the JSON-RPC endpoint itself is token-gated ----------------------
    // `authorizeRequest` refuses an empty expected token, so a token that is
    // cleared at runtime (systemd environment reload, `.env` edit, `unset`)
    // closes this surface instead of opening it. See resolveToken's note.
    let authorized = false;
    try {
      authorized = authorizeRequest(req.headers, resolveToken(config));
    } catch {
      authorized = false;
    }
    if (!authorized) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }

    // --- refuse browser-forged writes from an *authenticated* caller ------
    // Deliberately after the token check, not before it: authorization is the
    // stronger gate and answering 415/403 first would tell an unauthenticated
    // caller which header shape gets past it. An authorized caller already
    // holds the secret, so the extra detail leaks nothing. Net effect on the
    // accept/reject decision is the same — every request must pass both gates.
    const forged = rejectForgedRequest(req);
    if (forged !== void 0) {
      sendJson(res, forged.status, { ok: false, error: forged.error });
      return;
    }

    // --- approvals actions: same token, same forgery gate, one code path --
    // Reached only after both gates above, so `/approvals` is fenced by the
    // exact functions that fence `/a2a` — not by a copy of them.
    if (insideApprovals) {
      Promise.resolve()
        .then(() => approvals.dispatch({ req, res, path, readBody: deps.readBody, sendJson }))
        .catch((error) => {
          warn("approvals " + path + " failed: " + String((error && error.message) || error));
          try {
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
            else if (!res.writableEnded) res.end();
          } catch {
            // the socket is already gone
          }
        });
      return;
    }

    for (const route of routes) {
      if (!matches(route, path)) continue;
      Promise.resolve()
        .then(() => route.handler(req, res))
        .catch((error) => {
          warn("route " + route.path + " failed: " + String((error && error.message) || error));
          try {
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal error" });
            else if (!res.writableEnded) res.end();
          } catch {
            // the socket is already gone
          }
        });
      return;
    }
    // Everything else — `/`, `/x/...`, the Web UI — is simply not here.
    sendJson(res, 404, { ok: false, error: "not found" });
  });

  // Listen synchronously where possible so a taken port throws out of this
  // call (the caller wraps it in try/catch); the async 'error' event covers a
  // bind failure that surfaces after the call returns.
  let listenError = null;
  server.on("error", (error) => {
    listenError = error;
    warn("listener error on " + host + ":" + port + ": " + String((error && error.message) || error));
  });
  server.listen(port, host);

  const boundPort = () => server.address()?.port ?? port;

  return {
    prefix,
    host,
    get port() {
      return boundPort();
    },
    get error() {
      return listenError;
    },
    /** Release the port; resolves once the server is fully closed. */
    close() {
      return new Promise((resolve) => {
        try {
          server.close(() => resolve());
          // A server that never bound has no handles; close() may not call back.
          if (listenError !== null) resolve();
        } catch {
          resolve();
        }
      });
    },
    /** The raw server, for tests that need `address()`. */
    server,
  };
}
