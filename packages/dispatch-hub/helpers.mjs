#!/usr/bin/env node
/**
 * 测试公共骨架 —— 断言记分、假 A2A 依赖、HTTP 往返、监听绑定等待。
 *
 * 为什么在**包根**叫 `helpers.mjs`（而不是 `test/helpers.mjs`）：`node --test`
 * 的自动发现不只认 `*.test.mjs`，还认 `test-*` 与 `test/**` 下的任何文件。
 * 实测（Node 26.15.0）`test/helpers.mjs` 与 `test-support.mjs` 都会被当成测试
 * 文件多跑一遍，包根的 `helpers.mjs` 不会 —— 这样「8 个测试文件」的基线不变，
 * 而 `make test` 也不必加任何排除规则。本文件不进 `package.json` 的 `files`。
 *
 * 抽出来的都只是**真相同**的骨架：断言本身仍写在各自的测试文件里。
 *
 * @author 小鱼
 */
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, apply, readBody, sendJson } from "./index.js";

/**
 * One test runner for every suite here.
 *
 * 返回的 `t` 同时吃同步与异步回调：同步抛错当场记下，异步则返回 promise 让
 * `await` 等到（同步套件里不必加 await，异步套件里照旧 `await t(...)`）。
 * 这样 8 个文件不必因为签名不同而各留一份 try/catch。
 *
 * @returns `{t, finish, state}`；`state` 给需要自定义摘要行的套件用。
 */
export function createRunner() {
  const state = { pass: 0, fail: 0, failures: [] };

  function record(label, fn) {
    try {
      const out = fn();
      if (out !== null && typeof out === "object" && typeof out.then === "function") {
        return out.then(
          () => {
            state.pass += 1;
            console.log("PASS " + label);
          },
          (err) => {
            state.fail += 1;
            state.failures.push(label + " → " + err.message);
            console.log("FAIL " + label + " → " + err.message);
          },
        );
      }
      state.pass += 1;
      console.log("PASS " + label);
      return void 0;
    } catch (err) {
      state.fail += 1;
      state.failures.push(label + " → " + err.message);
      console.log("FAIL " + label + " → " + err.message);
      return void 0;
    }
  }

  /** 统一的收尾：摘要行 + 失败明细 + 退出码。 */
  function finish() {
    console.log("");
    console.log(`${state.pass} passed, ${state.fail} failed`);
    if (state.fail > 0) {
      for (const line of state.failures) console.log("  ✗ " + line);
      process.exit(1);
    }
  }

  return { t: record, finish, state };
}

/**
 * 一套最小 deps，够 `mountA2A` 校验通过、够 `tasks/get` 走完。
 *
 * `readBody` / `sendJson` 直接用 `index.js` 里正在跑的那两个，而不是再抄一份：
 * 抄件与真件漂移过一次（请求在 `end` 前被 abort 时的行为），测试也就跟着不
 * 可信了。其余能力是假宿主 —— 本套测试只看 HTTP 状态码与 JSON-RPC 错误码。
 *
 * @returns the dependency object index.js would have passed.
 */
export function fakeA2ADeps() {
  return {
    rpc: async () => {
      throw new Error("no harness in this test");
    },
    readHistory: async () => ({ events: [], hasMore: false }),
    liveSession: () => null,
    ensureWorkspace: async () => void 0,
    attachSession: async () => {},
    setSessionPermission: async () => {},
    isTrustedHost: () => true,
    readBody,
    sendJson,
  };
}

/**
 * One real HTTP round trip against a listener on this host.
 *
 * @param port - the listener's port.
 * @param options.method / path / headers / body — `body` undefined sends none.
 * @returns `{status, text, headers}`.
 */
export function httpCall(port, options = {}) {
  const path = options.path ?? "/a2a/";
  const body = options.body;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "POST",
        path,
        headers: {
          ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * Wait until the listener reports a real port.
 *
 * `listen()` 返回不等 bind 完成；`port` getter 读的是 `address()?.port ?? 配置值`，
 * 所以刚启动那一刻拿到的是配置里的 0。轮询而不是 `once("listening")`：监听
 * 事件可能在我们 attach 之前就 fire 过，轮询对两种时序都成立。
 *
 * @param server - the handle returned by `startA2AServer()`.
 * @param timeoutMs - how long to wait before giving up.
 * @returns the bound port.
 */
export async function waitBound(server, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (Number.isInteger(server.port) && server.port > 0) return server.port;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("listener did not bind within " + timeoutMs + "ms");
}

/**
 * 一台假 dsh 宿主 + 在这个进程里 `apply()` 一次真插件。
 *
 * 同一端口既答插件登记的路由（`/x`、`/a2a` …），也答 `/api` 面（`options.api`）。
 * `apply()` 走真代码：Host 闸、伪造闸、路由分派都在请求路径上，所以这层测的是
 * 接线而不是判据函数本身。
 *
 * `options.connection` 是 `ctx.get("connection")` 的返回值 —— 宿主信任来源就
 * 从那里读（`trustedHosts`）；`options.webServer` 覆盖假 webServer 的字段
 * （`host` / `protocol`）。其余转给 `ctx.get()` 的名字一律 undefined，只有
 * `tools` 给最小桩：`apply()` 注册 `a2a_call` 工具时才用得到它。
 *
 * @param options.api - `(req, res, body, state) => void`；省略时 `/api/*` 一律 404。
 * @param options.connection - mock connection 服务。
 * @param options.webServer - 假 webServer 的额外字段（host / protocol）。
 * @param options.config - Config 覆写字段。
 * @returns `{port, state, routes, close}`；`state` 含 `hits` / `apiPaths` / `routes`。
 */
export async function mountPlugin(options = {}) {
  const state = { hits: 0, apiPaths: [], routes: [] };

  function findRoute(pathname) {
    let best;
    for (const route of state.routes) {
      const hit =
        route.kind === "exact"
          ? pathname === route.path
          : pathname === route.path || pathname.startsWith(route.path.replace(/\/+$/, "") + "/");
      if (hit && (best === void 0 || route.path.length > best.path.length)) best = route;
    }
    return best;
  }

  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname.startsWith("/api/")) {
      state.hits += 1;
      state.apiPaths.push(pathname);
      if (typeof options.api !== "function") {
        res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
        return;
      }
      let body = {};
      try {
        body = await readBody(req, 1 << 20);
      } catch {
        body = {};
      }
      options.api(req, res, body, state);
      return;
    }
    const route = findRoute(pathname);
    if (route === void 0) {
      res.writeHead(404).end();
      return;
    }
    route.handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const disposers = [];
  const ctx = {
    webServer: {
      ...(options.webServer ?? {}),
      port,
      protocol: options.webServer?.protocol ?? "http:",
      register(route) {
        state.routes.push(route);
        return () => {
          const at = state.routes.indexOf(route);
          if (at >= 0) state.routes.splice(at, 1);
        };
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
      return () => {};
    },
    get(name) {
      if (name === "connection") return options.connection;
      if (name === "tools") return { register: () => () => {} };
      return void 0;
    },
    on() {
      return () => {};
    },
    provide() {},
  };

  const config = new Config({
    a2aEnabled: false,
    a2aListenPort: 0,
    publishInstance: false,
    approval: { enabled: false },
    eventPush: { enabled: false },
    ...(options.config ?? {}),
  });

  const savedWarn = console.warn;
  const previousHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-mount-"));
  process.env.DSH_HOME = tempHome;
  console.warn = () => {};
  try {
    await apply(ctx, config);
  } finally {
    console.warn = savedWarn;
  }

  return {
    port,
    state,
    routes: state.routes,
    async close() {
      for (const disposer of disposers) {
        try {
          await disposer();
        } catch {
          // teardown races are not the判据
        }
      }
      await new Promise((resolve) => server.close(resolve));
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      rmSync(tempHome, { recursive: true, force: true });
    },
  };
}
