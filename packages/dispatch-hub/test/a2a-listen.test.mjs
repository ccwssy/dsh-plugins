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
 * 缺陷背景（2026-12-03 实测 `0.0.0.0:19912`）：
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
import { startA2AServer } from "../a2a-server.js";
import { createRunner, fakeA2ADeps, httpCall, waitBound } from "../helpers.mjs";

const TOKEN = "test-token-" + process.pid;

const { t, finish } = createRunner();

const RPC = JSON.stringify({
  jsonrpc: "2.0",
  id: "probe",
  method: "tasks/get",
  params: { id: "does-not-exist" },
});
const AUTH = { authorization: "Bearer " + TOKEN };

async function main() {
  const server = startA2AServer({
    config: {
      a2aPrefix: "/a2a",
      a2aListenHost: "127.0.0.1",
      a2aListenPort: 0,
      a2aToken: TOKEN,
    },
    deps: fakeA2ADeps(),
    logger: { warn: () => {} },
  });
  const port = await waitBound(server);
  console.log("# listening on 127.0.0.1:" + port + " (not 19912 — that one is live)");
  console.log("");

  try {
    // ── A-1：非 JSON 的写请求必须 415 ───────────────────────────────────
    await t("A-1 用例2：POST + text/plain + 合法 Bearer → 415", async () => {
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "text/plain" },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
      assert.match(res.text, /content-type/);
    });

    await t("A-1 用例3：POST + 无 content-type + 合法 Bearer → 415", async () => {
      const res = await httpCall(port, { headers: AUTH, body: RPC });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    await t("A-1 边界：application/x-www-form-urlencoded（也是 CORS 简单类型）→ 415", async () => {
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/x-www-form-urlencoded" },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    // ── A-2：外站 Origin 必须 403 ───────────────────────────────────────
    await t("A-2 用例4：POST + Origin: https://evil.example + 合法 Bearer → 403", async () => {
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/json", origin: "https://evil.example" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-2 边界：Origin: null（沙箱 iframe）→ 403", async () => {
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/json", origin: "null" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-1 边界：参数里塞 application/json 的简单类型 → 415（真 HTTP 复现）", async () => {
      // 浏览器按第一个分号前的 essence 判「简单请求」，参数值内容不参与判定。
      // 旧判据 `includes("application/json")` 会放行这条，等于留了免预检通道。
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": 'text/plain; charset="application/json"' },
        body: RPC,
      });
      assert.equal(res.status, 415, "body=" + res.text);
    });

    await t("A-2 边界：Sec-Fetch-Site: cross-site + 正确类型 → 403", async () => {
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: RPC,
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    // ── A-3：合法请求行为不变（零回归）──────────────────────────────────
    await t("A-3 用例1：POST + application/json + 合法 Bearer → 200 且到达业务逻辑", async () => {
      const res = await httpCall(port, {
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
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/json; charset=utf-8" },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
    });

    await t("A-3 回归：回环 Origin + same-origin（Web UI 自己）→ 200", async () => {
      const res = await httpCall(port, {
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
      const res = await httpCall(port, {
        headers: { ...AUTH, "content-type": "application/json", "sec-fetch-site": "none" },
        body: RPC,
      });
      assert.equal(res.status, 200, "body=" + res.text);
    });

    await t("A-3 回归：/a2a/health 仍免鉴权可达（监控探活）", async () => {
      const res = await httpCall(port, { method: "GET", path: "/a2a/health" });
      assert.equal(res.status, 200, "body=" + res.text);
      const payload = JSON.parse(res.text);
      assert.equal(payload.ok, true);
      assert.equal(payload.plugin, "dsh-dispatch-hub");
      assert.equal(typeof payload.version, "string");
      // 探活响应不许夹带会话数据 —— 免鉴权可得的代价必须止于此。
      assert.equal("sessionId" in payload, false);
      assert.equal("tasks" in payload, false);
    });

    await t("A-6 回归：agent-card 端点带 token 仍 200（闸不得误伤 GET 路由）", async () => {
      // 这道闸只校验写请求的 content-type，Origin/Sec-Fetch-Site 则对所有方法生效。
      // agent-card 是 GET，必须仍能取到，否则跨机发现链路断。
      const res = await httpCall(port, {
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
      const res = await httpCall(port, {
        method: "GET",
        path: "/a2a/.well-known/agent-card.json",
        headers: { ...AUTH, origin: "https://evil.example" },
      });
      assert.equal(res.status, 403, "body=" + res.text);
    });

    await t("A-3 回归：前缀外的路径仍 404（且不是 401/415，免得探测者以为有东西）", async () => {
      for (const path of ["/", "/x/headless", "/a2a/../x"]) {
        const res = await httpCall(port, { headers: { ...AUTH, "content-type": "text/plain" }, path, body: "{}" });
        assert.equal(res.status, 404, path + " body=" + res.text);
      }
    });

    // ── A-4：不得为了加校验而放松鉴权 ──────────────────────────────────
    await t("A-4 用例5：POST + 合法 JSON + 无 token → 401（不是 415/403）", async () => {
      const res = await httpCall(port, { headers: { "content-type": "application/json" }, body: RPC });
      assert.equal(res.status, 401, "body=" + res.text);
    });

    await t("A-4 强化：无 token + 错类型 + 外站 Origin → 仍 401（鉴权先判）", async () => {
      const res = await httpCall(port, {
        headers: { "content-type": "text/plain", origin: "https://evil.example" },
        body: RPC,
      });
      assert.equal(res.status, 401, "body=" + res.text);
    });

    await t("A-4 强化：错 token + 合法类型 → 401", async () => {
      const res = await httpCall(port, {
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: RPC,
      });
      assert.equal(res.status, 401, "body=" + res.text);
    });
  } finally {
    await server.close();
  }

  finish();
}

main().catch((err) => {
  console.error("FATAL " + (err && err.message));
  process.exit(1);
});
