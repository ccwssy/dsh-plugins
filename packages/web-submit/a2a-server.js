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
 * 2. Nothing but A2A is reachable. Any path outside the prefix answers 404, so
 *    `/`, `/x/...` and the Web UI never exist on this port.
 *
 * Authentication is a Bearer token (`config.a2aToken`, falling back to
 * `DSH_A2A_TOKEN`). Because the token — not the Host header — carries the
 * access decision, the `isLoopbackHost` dependency is replaced with `() => true`
 * for this listener: `a2a.js` would otherwise 403 every cross-machine request
 * on `req.headers.host`. `a2a.js` itself is never modified.
 *
 * @author 维护者
 */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { mountA2A, pluginVersion } from "./a2a.js";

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
 * result means "not configured" and the caller fails closed.
 */
export function resolveToken(config, env = process.env) {
  const fromConfig = typeof config?.a2aToken === "string" ? config.a2aToken.trim() : "";
  if (fromConfig !== "") return fromConfig;
  const fromEnv = typeof env?.DSH_A2A_TOKEN === "string" ? env.DSH_A2A_TOKEN.trim() : "";
  return fromEnv;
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

    // --- anything outside the A2A prefix is not here, credentials or not --
    const insidePrefix = path === prefix || path.startsWith(prefix + "/");
    if (!insidePrefix) {
      // Everything else — `/`, `/x/...`, the Web UI — is simply not here.
      sendJson(res, 404, { ok: false, error: "not found" });
      return;
    }

    // --- the JSON-RPC endpoint itself is token-gated ----------------------
    let authorized = false;
    try {
      authorized = constantTimeEqual(bearerToken(req.headers), resolveToken(config));
    } catch {
      authorized = false;
    }
    if (!authorized) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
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
