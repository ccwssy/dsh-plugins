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
import { request } from "node:http";
import { readBody, sendJson } from "./index.js";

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
    isLoopbackHost: () => true,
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
