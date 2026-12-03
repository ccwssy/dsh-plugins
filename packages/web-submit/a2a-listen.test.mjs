#!/usr/bin/env node
/**
 * 独立 A2A 监听（`startA2AServer`）的端到端回归 —— 起真监听、发真请求、看真响应码。
 *
 * 为什么不写在 security.test.mjs 里：那份测的是**判据函数**（喂 request 对象
 * 看返回的判决），而这里测的是**接线**：那道闸有没有真的被插进请求处理链，
 * 插在鉴权前还是后，health 与 404 路径会不会被误伤。
 * 把 `rejectForgedRequest` 写对但忘了在 server 里调用，security.test.mjs 全绿，
 * 缺陷原封不动 —— 所以这两层必须分开测。
 *
 * 缺陷背景（2026-12-03 主控实测 aio-servers `0.0.0.0:19912`）：
 *
 *   | 请求                                         | 期望 | 实测 |
 *   |----------------------------------------------|------|------|
 *   | POST /a2a/ + application/json + 合法 Bearer   | 200  | 200 ✅ |
 *   | POST /a2a/ + text/plain        + 合法 Bearer   | 415  | 200 ❌ |
 *   | POST /a2a/ + 无 content-type   + 合法 Bearer   | 415  | 200 ❌ |
 *   | POST /a2a/ + Origin: evil      + 合法 Bearer   | 403  | 200 ❌ |
 *   | POST /a2a/ + 无 token                          | 401  | 401 ✅ |
 *
 * 端口一律用 0（OS 分配）而不是 19912：本机 19912 被真实实例占着，
 * 测试抢它会把线上 A2A 打掉，而「测试挂掉线上」是最不该有的失败模式。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import { request } from "node:http";
import { startA2AServer } from "./a2a-server.js";

const TOKEN = "test-token-" + process.pid;

let pass = 0;
let fail = 0;
const failures = [];

async function t(label, fn) {
  try {
    await fn();
    pass++;
    console.log("PASS " + label);
  } catch (err) {
    fail++;
    failures.push(label + " → " + err.message);
    console.log("FAIL " + label + " → " + err.message);
  }
}

/**
 * 一套最小 deps，够 `mountA2A` 校验通过、够 `tasks/get` 走完。
 *
 * 不需要真的 dsh：本文件关心的只有 HTTP 状态码，`tasks/get` 对不存在的 id
 * 本来就该回一条 JSON-RPC error（HTTP 仍是 200），这正好给它一个「请求真的
 * 到达业务逻辑」的可观测标志 —— 与主控实测那 5 条用例的问法一致。
 */
function fakeDeps() {
  return {
    rpc: async () => {
      throw new Error("no harness in this test");
    },
    readHistory: async () => ({ events: [], hasMore: false }),
    liveSession: () => null,
    ensureWorkspace: async () => {},
    attachSession: async () => {},
    setSessionPermission: async () => {},
    isLoopbackHost: () => true,
    readBody: (req, maxBytes) =>
      new Promise((resolve, reject) => {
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
      }),
    sendJson: (res, status, body) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    },
  };
}

/** One real HTTP round trip; resolves with the status and the parsed body text. */
function call(port, { method = "POST", path = "/a2a/", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    if (body !== "") req.write(body);
    req.end();
  });
}

const RPC = JSON.stringify({
  jsonrpc: "2.0",
  id: "probe",
  method: "tasks/get",
  params: { id: "does-not-exist" },
});
const AUTH = { authorization: "Bearer " + TOKEN };

/**
 * 等 `server.listen()` 真正绑定完成。
 *
 * `listen()` 返回不等 bind 完成；`port` getter 读的是 `address()?.port ?? 配置值`，
 * 所以刚启动那一刻拿到的是配置里的 0。轮询而不是 `once("listening")`：
 * `startA2AServer` 的返回句柄只暴露 `server`，监听可能已经开始（事件在
 * 我们 attach 监听器之前就 fire 过），轮询对两种时序都成立。
 */
async function waitBound(handle, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const port = handle.port;
    if (Number.isInteger(port) && port > 0) return port;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("listener did not bind within " + timeoutMs + "ms");
}

async function main() {
  const server = startA2AServer({
    config: {
      a2aPrefix: "/a2a",
      a2aListenHost: "127.0.0.1",
      a2aListenPort: 0,
      a2aToken: TOKEN,
    },
    deps: fakeDeps(),
    logger: { warn: () => {} },
  });
  const port = await waitBound(server);
  console.log("# listening on 127.0.0.1:" + port + " (not 19912 — that one is live)");
  console.log("");

  try {
    // ── A-1：非 JSON 的写请求必须 415 ───────────────────────────────────
    await t("A-1 用例2：POST + text/plain + 合法 Bearer → 415", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "text/plain" },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
      assert.match(res.text, /content-type/);
    });

    await t("A-1 用例3：POST + 无 content-type + 合法 Bearer → 415", async () => {
      const res = await call(port, { headers: AUTH, body: RPC });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    await t("A-1 边界：application/x-www-form-urlencoded（也是 CORS 简单类型）→ 415", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/x-www-form-urlencoded" },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    // ── A-2：外站 Origin 必须 403 ───────────────────────────────────────
    await t("A-2 用例4：POST + Origin: https://evil.example + 合法 Bearer → 403", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json", origin: "https://evil.example" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-2 边界：Origin: null（沙箱 iframe）→ 403", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json", origin: "null" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-1 边界：参数里塞 application/json 的简单类型 → 415（真 HTTP 复现）", async () => {
      // 浏览器按第一个分号前的 essence 判「简单请求」，参数值内容不参与判定。
      // 旧判据 `includes("application/json")` 会放行这条，等于留了免预检通道。
      const res = await call(port, {
        headers: { ...AUTH, "content-type": 'text/plain; charset="application/json"' },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    await t("A-2 边界：Sec-Fetch-Site: cross-site + 正确类型 → 403", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    // ── A-3：合法请求行为不变（零回归）──────────────────────────────────
    await t("A-3 用例1：POST + application/json + 合法 Bearer → 200 且到达业务逻辑", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json" },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
      // 200 且回 JSON-RPC error 才证明「到达了 a2a.js 的 dispatch」，
      // 而不是被这段代码以别的 200 路由掉。
      const payload = JSON.parse(res.text);
      assert.equal(payload.jsonrpc, "2.0");
      assert.equal(payload.id, "probe");
      assert.match(payload.error.message, /task not found/);
    });

    await t("A-3 回归：charset 变体仍是合法 JSON → 200", async () => {
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json; charset=utf-8" },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
    });

    await t("A-3 回归：回环 Origin + same-origin（Web UI 自己）→ 200", async () => {
      const res = await call(port, {
        headers: {
          ...AUTH,
          "content-type": "application/json",
          origin: "http://127.0.0.1:" + port,
          "sec-fetch-site": "same-origin",
        },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
    });

    await t("A-2 边界：Sec-Fetch-Site: none + 无 Origin → 200（地址栏/非浏览器代理）", async () => {
      // A-3 的口径是「存在且不是 same-origin/none 才拒」。漏掉 none 会误伤
      // 隐私代理与地址栏直访，这条用真请求钉住。
      const res = await call(port, {
        headers: { ...AUTH, "content-type": "application/json", "sec-fetch-site": "none" },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
    });

    await t("A-3 回归：/a2a/health 仍免鉴权可达（监控探活）", async () => {
      const res = await call(port, { method: "GET", path: "/a2a/health" });
      assert.equal(res.status, 200, "body=" + res.text);
      const payload = JSON.parse(res.text);
      assert.equal(payload.ok, true);
      assert.equal(payload.plugin, "dsh-web-submit");
      assert.equal(typeof payload.version, "string");
      // 探活响应不许夹带会话数据 —— 免鉴权可得的代价必须止于此。
      assert.equal("sessionId" in payload, false);
      assert.equal("tasks" in payload, false);
    });

    await t("A-6 回归：agent-card 端点带 token 仍 200（闸不得误伤 GET 路由）", async () => {
      // 这道闸只校验写请求的 content-type，Origin/Sec-Fetch-Site 则对所有方法生效。
      // agent-card 是 GET，必须仍能取到，否则跨机发现链路断。
      const res = await call(port, {
        method: "GET",
        path: "/a2a/.well-known/agent-card.json",
        headers: AUTH,
      });
      assert.equal(res.status, 200, "body=" + res.text);
      const card = JSON.parse(res.text);
      assert.equal(card.name, "dsh");
      assert.equal(typeof card.url, "string");
    });

    await t("A-3 边界：GET 带外站 Origin → 403（Origin 闸对所有方法生效）", async () => {
      const res = await call(port, {
        method: "GET",
        path: "/a2a/.well-known/agent-card.json",
        headers: { ...AUTH, origin: "https://evil.example" },
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-3 回归：前缀外的路径仍 404（且不是 401/415，免得探测者以为有东西）", async () => {
      for (const path of ["/", "/x/headless", "/a2a/../x"]) {
        const res = await call(port, { headers: { ...AUTH, "content-type": "text/plain" }, path, body: "{}" });
        assert.equal(res.status, 404, path + " body=" + res.text);
      }
    });

    // ── A-4：不得为了加校验而放松鉴权 ──────────────────────────────────
    await t("A-4 用例5：POST + 合法 JSON + 无 token → 401（不是 415/403）", async () => {
      const res = await call(port, { headers: { "content-type": "application/json" }, body: RPC });
      assert.equal(res.status, 401, "body=" + res.text);
    });

    await t("A-4 强化：无 token + 错类型 + 外站 Origin → 仍 401（鉴权先判）", async () => {
      const res = await call(port, {
        headers: { "content-type": "text/plain", origin: "https://evil.example" },
        body: RPC,
      });
      assert.equal(res.status, 401, "body=" + res.text);
    });

    await t("A-4 强化：错 token + 合法类型 → 401", async () => {
      const res = await call(port, {
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: RPC,
      });
      assert.equal(res.status, 401, "body=" + res.text);
    });
  } finally {
    await server.close();
  }

  console.log("");
  console.log(`${pass} passed, ${fail} failed`);
  if (fail > 0) {
    for (const line of failures) console.log("  ✗ " + line);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("FATAL " + (err && err.message));
  process.exit(1);
});
