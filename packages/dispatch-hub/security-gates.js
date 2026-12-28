/**
 * dsh-dispatch-hub — 浏览器伪造请求的两道闸，唯一实现。
 *
 * 为什么单独一个文件。这两道闸同时被 `/x` 面（`index.js`）和独立 A2A 监听
 * （`a2a-server.js`）使用，而后者是被前者 import 的 —— 让 `a2a-server.js`
 * 反过来 import `index.js` 只在拿一个判据时就形成环。本文件是**叶子模块**
 * （不 import 任何东西），两个消费方都能安全导入，判据因此只有一份。
 *
 * 2026-12-11 之前这里是三份复制：`isLoopbackHost` 两处、`normalizePrefix`
 * 两处、CSRF 守卫两处。复制就会漂 —— `/x` 那份的 content-type 判据读的是
 * 原始头（`includes("application/json")`），可被 `text/plain; x="application/json"`
 * 绕过；A2A 那份早已改成读 media-type essence。`security.test.mjs` 当时只能
 * 写一条「已知差异」断言把漂移钉住，而不是消除它。
 *
 * @author 小鱼
 */

/**
 * Is `host` (a `host:port` value, or a bare hostname) a loopback address?
 *
 * `new URL("http://[::1]:3080").hostname` keeps the brackets and a bare `"::1"`
 * comparison never matched it (measured 2026-12-03, defect ⑥ of 0.6.8), so both
 * spellings are accepted; IPv4-mapped `::ffff:127.0.0.1` counts as loopback too.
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
 * Parse a bare `host[:port]` authority under `scheme`; `undefined` when it does
 * not parse. Mirrors dsh 0.4's own fence (`dsh-client-connection`), so an entry
 * is interpreted the way the deployment wrote it.
 */
function parseAuthority(authority, scheme) {
  try {
    return new URL(scheme + "//" + authority);
  } catch {
    return void 0;
  }
}

/**
 * Explicit port written in a trusted entry (never inferred from the raw string:
 * WHATWG strips a scheme-default port, so `example.org:80` parses to port `""`
 * under `http:`). dsh's own rule, copied verbatim in behaviour.
 */
function explicitPort(entry, url) {
  if (url.port !== "") return url.port;
  const alternate = url.protocol === "http:" ? "https:" : "http:";
  try {
    return new URL(alternate + "//" + entry).port;
  } catch {
    return "";
  }
}

/** Hostname a bind address names, without interface zone (`%eth0`). */
function bindHostname(bindHost) {
  const text = typeof bindHost === "string" ? bindHost.trim() : "";
  if (text === "") return void 0;
  const zone = text.indexOf("%");
  const address = zone === -1 ? text : text.slice(0, zone);
  const url = parseAuthority(address.includes(":") ? "[" + address + "]" : address, "http:");
  return url?.hostname;
}

/**
 * Compile the trusted entries into matchable authorities.
 *
 * Entries that are not bare `host[:port]` authorities — a path, userinfo, a
 * padded port — are dropped: dsh refuses such a config at load, and trusting a
 * rewritten entry (`user@host` → `host`) would authorize more than was written.
 */
function compileTrustedEntries(entries, protocol) {
  const out = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const text = typeof entry === "string" ? entry.trim() : "";
    if (text === "") continue;
    const url = parseAuthority(text, protocol);
    if (url === void 0 || url.hostname === "") continue;
    const port = explicitPort(text, url);
    const canonical = port === "" ? url.hostname : url.hostname + ":" + port;
    if (canonical !== text.toLowerCase()) continue;
    out.push({ url, portless: canonical === url.hostname });
  }
  return out;
}

/**
 * Build the Host fence: loopback, the listener's bind address, or a
 * deployment-trusted authority — the same set dsh 0.4's own API Host/Origin
 * fence accepts (`isTrustedApiRequest` in `dsh-client-connection`).
 *
 * Why not loopback only: dsh 0.4 accepts a remote connection whose reverse
 * proxy preserves the browser's `Host` (`--trusted-host`, nginx
 * `proxy_set_header Host $http_host`), and its own `/api` surface serves those
 * requests — but `/x` refused them all with 403, so the Web UI's 5-second
 * health probe reported "dsh offline" on a host that was online. The fence
 * stays: anything outside this set is still refused.
 *
 * A port-less trusted entry matches that hostname on any port; an entry with a
 * port matches that exact authority — dsh's rule, so a deployment's configuration
 * means the same thing on both surfaces.
 *
 * @param options.trustedHosts - bare `host[:port]` authorities (from the dsh
 *   `connection` service; defaults to none).
 * @param options.bindHost - the listener's bind address (`webServer.host`).
 * @param options.protocol - the listener protocol (`webServer.protocol`).
 * @returns `(host) => boolean` for a `Host` header value or bare hostname.
 */
export function createHostGate(options = {}) {
  const protocol = options.protocol === "https:" ? "https:" : "http:";
  const trusted = compileTrustedEntries(options.trustedHosts, protocol);
  const bind = bindHostname(options.bindHost);
  return function isTrustedHost(host) {
    if (isLoopbackHost(host)) return true;
    const hostUrl = parseAuthority(String(host ?? ""), protocol);
    if (hostUrl === void 0) return false;
    if (bind !== void 0 && hostUrl.hostname === bind) return true;
    return trusted.some(({ url, portless }) =>
      portless ? url.hostname === hostUrl.hostname : url.host === hostUrl.host,
    );
  };
}

/**
 * Build the Host fence from a live dsh plugin context.
 *
 * Read on every call rather than captured in `apply()`: the `connection`
 * service may be provided after this plugin mounts, and cordis has no "service
 * appeared" hook for a plain read. Fail closed — without a `connection` service
 * the fence is loopback-only, which is the pre-1.1.4 behaviour.
 *
 * @param ctx - a cordis plugin context.
 * @returns `(host) => boolean`.
 */
export function hostGateFromContext(ctx) {
  return createHostGate({
    trustedHosts: ctx?.get?.("connection")?.trustedHosts,
    bindHost: ctx?.webServer?.host,
    protocol: ctx?.webServer?.protocol,
  });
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
 * old `includes()` check (measured 2026-12-04, and again on the `/x` side
 * 2026-12-11). Parameters such as `; charset=utf-8` stay legal because they
 * follow the first `;`.
 *
 * Deliberately NOT accepting the RFC 6839 `+json` suffix
 * (`application/json-patch+json`, …): requirement A-1 says "not
 * `application/json` → 415", every caller in this repo sends plain
 * `application/json`, and each extra accepted spelling is one more place this
 * predicate can drift from the other surface.
 *
 * @param value - a raw `Content-Type` header value.
 * @returns true only when the essence is exactly `application/json`.
 */
export function isJsonContentType(value) {
  return contentTypeEssence(value) === "application/json";
}

/**
 * Normalize an A2A URL prefix for path matching.
 *
 * One implementation because both the host mount (`a2a.js`) and the standalone
 * listener (`a2a-server.js`) compare request paths against the result: two
 * normalizers that disagree turn `/a2a` into a 404 on one of the two surfaces.
 *
 * @param prefix - the configured prefix (`a2aPrefix` / `options.prefix`).
 * @returns a leading-slash, trailing-slash-free prefix; `/a2a` when unset.
 */
export function normalizePrefix(prefix) {
  const value = String(prefix ?? "/a2a").trim();
  if (value === "" || value === "/") return "/a2a";
  return (value.startsWith("/") ? value : "/" + value).replace(/\/+$/, "");
}

/**
 * Refuse a request a browser could have forged against either surface.
 *
 * The request must not be a CORS-simple one: a cross-origin `fetch` with
 * `content-type: text/plain` is sent with no preflight and only its response is
 * withheld, so the request still lands. `POST /x/headless` with
 * `permission: danger-full-access` is local code execution, and the A2A
 * listener answers JSON-RPC on `0.0.0.0:19912`, i.e. reachable from the LAN and
 * from any page the operator's browser visits. Measured before the fix:
 * `text/plain` with `Origin: https://evil.example` reached the handler on `/x`
 * (2026-12-04) and answered **200** on `/a2a/` (2026-12-03).
 *
 * Two independent gates, both cheap:
 *   - a JSON content type, which a simple request cannot produce (415);
 *   - an `Origin`/`Sec-Fetch-Site` check, which refuses the cross-site case by
 *     identity rather than by header shape (403).
 *
 * A non-browser caller (curl, the Go bridge, `a2a_call`) sends no `Origin` and
 * no `Sec-Fetch-Site`, so both gates pass it untouched — the compatibility
 * requirement. Only POST/PUT/PATCH are content-type-checked, so a `GET` probe is
 * never refused for lacking a body.
 *
 * `Origin` must name an authority the Host fence trusts too: with a trusted
 * `Host` (a configured authority behind a reverse proxy), a same-origin
 * `Origin` (that same authority) is let through while a cross-origin one
 * (`https://evil.example`) stays 403. Without the third argument the fence is
 * loopback-only, i.e. the standalone listener's existing behaviour.
 *
 * @param headers - the request headers (may be absent on a malformed stand-in).
 * @param method - the request method; anything but POST/PUT/PATCH skips the
 *   content-type gate but still passes the Origin/Sec-Fetch-Site gate.
 * @param isTrustedHost - the Host fence for `Origin` (defaults to loopback).
 * @returns `undefined` when allowed, else `{status, error}` to send.
 */
export function guardStateChangingRequest(headers, method, isTrustedHost = isLoopbackHost) {
  const source = headers ?? {};
  const verb = String(method ?? "").toUpperCase();

  const origin = source.origin;
  if (typeof origin === "string" && origin !== "") {
    // "null" is what a sandboxed iframe or a file:// page sends, and it does
    // not parse as a URL — both spellings land in the same rejection.
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      return { status: 403, error: "cross-origin request refused" };
    }
    if (!isTrustedHost(host)) return { status: 403, error: "cross-origin request refused" };
  }

  const site = source["sec-fetch-site"];
  if (typeof site === "string" && site !== "" && site !== "same-origin" && site !== "none") {
    return { status: 403, error: "cross-site request refused" };
  }

  if (verb === "POST" || verb === "PUT" || verb === "PATCH") {
    // Read the media-type ESSENCE, not the raw header: the CORS "simple
    // request" decision uses it, so `text/plain; x="application/json"` is a
    // text/plain request to a browser (no preflight) even though the raw
    // string contains a JSON spelling. See isJsonContentType.
    if (!isJsonContentType(source["content-type"])) {
      return { status: 415, error: "content-type must be application/json" };
    }
  }

  return void 0;
}
