#!/usr/bin/env node
/**
 * xhost 回归测试（1.1.4）—— 可信 Host 放行，非可信 Host 仍拒。
 *
 * 背景：dsh 0.4 的远程连接方案里，nginx 保留浏览器的原始 Host
 * （`proxy_set_header Host $http_host`），dsh-web 用 `--trusted-host` 接纳该
 * authority、自己的 `/api` 面照常服务 —— 而插件的 `/x` 面只认回环 Host，于是把
 * 已由 dsh 接纳的 Host 一律 403，Web UI 每 5 秒的 `/x/headless/health` 探活失败，
 * 左下角误报「dsh 离线」。
 *
 * 判据分两层：
 *   - 判据函数层：`createHostGate` / `hostGateFromContext`（信任来源、条目匹配、
 *     降级只认回环）；
 *   - 接线层：真 `apply()` + 假宿主 + 真 HTTP 请求（`/x` 与 `/a2a` 两个 host 面
 *     走同一份 `security-gates.js` 判据，独立 19912 监听不受影响）。
 *
 * 断言编号对应需求书 X1–X6；X7（无硬编码主机）与 X8（测试/打包/版本）落在
 * 交付证据里。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import { createHostGate, hostGateFromContext, rejectForeignRequest } from "../index.js";
import { startA2AServer } from "../a2a-server.js";
import { createRunner, fakeA2ADeps, httpCall, mountPlugin, waitBound } from "../helpers.mjs";

const { t, finish } = createRunner();

/** 部署配置的信任 authority（测试数据，不是代码默认值）。 */
const TRUSTED = "dsh.hnas.cc";

// ── 判据函数层 ───────────────────────────────────────────────────────────

t("X3/X6 判据：createHostGate 认回环、绑定地址与 trustedHosts 条目", () => {
  const gate = createHostGate({
    trustedHosts: [TRUSTED, "trusted.example:8443", "user@forged.example", "padded.example:080"],
    bindHost: "192.0.2.10",
    protocol: "http:",
  });
  for (const host of [
    "127.0.0.1:3080",
    "localhost",
    "localhost:3080",
    "[::1]:3080",
    "[::ffff:127.0.0.1]:3080",
  ]) {
    assert.equal(gate(host), true, host + " 回环应放行");
  }
  for (const host of [TRUSTED, TRUSTED + ":443", TRUSTED + ":8443"]) {
    assert.equal(gate(host), true, host + " 无端口 trusted 条目应匹配任意端口");
  }
  assert.equal(gate("trusted.example:8443"), true, "带端口 trusted 条目匹配该 authority");
  assert.equal(gate("trusted.example"), false, "带端口条目只匹配那个端口");
  assert.equal(gate("trusted.example:9443"), false, "带端口条目只匹配那个端口");
  assert.equal(gate("192.0.2.10:3080"), true, "绑定地址任意端口");
  for (const host of [
    "evil.example",
    "evil.example:3080",
    TRUSTED + ".evil.example",
    "forged.example",
    "padded.example",
    "user@forged.example",
    "",
  ]) {
    assert.equal(gate(host), false, JSON.stringify(host) + " 非可信必须拒");
  }
});

t("X7 降级：没有 connection 服务时只认回环（不会凭空信任）", () => {
  const gate = hostGateFromContext({
    get: () => void 0,
    webServer: { host: "127.0.0.1", protocol: "http:" },
  });
  assert.equal(gate("127.0.0.1:3080"), true);
  assert.equal(gate("localhost"), true);
  assert.equal(gate(TRUSTED), false);
});

t("X1 信任来源：hostGateFromContext 读 connection.trustedHosts 与 webServer.host", () => {
  const gate = hostGateFromContext({
    get: (name) => (name === "connection" ? { trustedHosts: [TRUSTED] } : void 0),
    webServer: { host: "192.0.2.10", protocol: "http:" },
  });
  assert.equal(gate(TRUSTED), true);
  assert.equal(gate(TRUSTED + ":443"), true);
  assert.equal(gate("192.0.2.10:9999"), true);
  assert.equal(gate("evil.example"), false);
});

t("X4 判据：可信 Host 的同源 Origin 放行，跨站 Origin / cross-site 仍 403", () => {
  const gate = createHostGate({ trustedHosts: [TRUSTED] });
  const post = (headers, isTrustedHost) =>
    rejectForeignRequest({ method: "POST", headers: { "content-type": "application/json", ...headers } }, isTrustedHost);
  assert.equal(post({ origin: "https://" + TRUSTED, "sec-fetch-site": "same-origin" }, gate), void 0);
  assert.equal(post({ origin: "https://evil.example" }, gate)?.status, 403);
  assert.equal(post({ origin: "null" }, gate)?.status, 403);
  assert.equal(post({ "sec-fetch-site": "cross-site" }, gate)?.status, 403);
  assert.equal(post({ "content-type": "text/plain" }, gate)?.status, 415);
  // 不给第三参时保持只认回环的旧行为（独立 19912 监听的用法）。
  assert.equal(post({ origin: "https://" + TRUSTED })?.status, 403);
  assert.equal(post({ origin: "http://127.0.0.1:3080" }), void 0);
});

// ── 接线层：真 apply() + 真 HTTP ─────────────────────────────────────────

const fixture = await mountPlugin({
  connection: { trustedHosts: [TRUSTED] },
  webServer: { host: "192.0.2.10" },
  config: { a2aEnabled: true },
});

const get = (path, headers = {}) => httpCall(fixture.port, { method: "GET", path, headers });
const post = (path, headers = {}, body) =>
  httpCall(fixture.port, { method: "POST", path, headers, body });

try {
  assert.equal(fixture.routes.length, 2, "apply() 必须注册 /x 与 /a2a 两个 prefix 路由");

  await t("X1 可信 Host：GET /x/headless/health → 200 ok:true", async () => {
    const res = await get("/x/headless/health", { host: TRUSTED });
    assert.equal(res.status, 200, res.text);
    const body = JSON.parse(res.text);
    assert.equal(body.ok, true);
    assert.equal(body.plugin, "dsh-dispatch-hub");
  });

  await t("X2 非可信 Host：攻击域 → 403，响应体形状不变", async () => {
    for (const host of ["evil.example", "evil.example:3080", TRUSTED + ".evil.example"]) {
      const res = await get("/x/headless/health", { host });
      assert.equal(res.status, 403, host + " body=" + res.text);
      assert.deepEqual(JSON.parse(res.text), { ok: false, error: "forbidden" });
    }
  });

  await t("X3 loopback 回归：127.0.0.1 / localhost / [::1] 照旧 200", async () => {
    for (const host of ["127.0.0.1:" + fixture.port, "localhost:3080", "[::1]:3080"]) {
      const res = await get("/x/headless/health", { host });
      assert.equal(res.status, 200, host + " body=" + res.text);
    }
  });

  await t("X4 可信 Host + 跨站闸不变：evil Origin / cross-site → 403，同源放行", async () => {
    const crossOrigin = await get("/x/headless/health", {
      host: TRUSTED,
      origin: "https://evil.example",
    });
    assert.equal(crossOrigin.status, 403, crossOrigin.text);
    assert.equal(JSON.parse(crossOrigin.text).ok, false);
    const crossSite = await get("/x/headless/health", {
      host: TRUSTED,
      "sec-fetch-site": "cross-site",
    });
    assert.equal(crossSite.status, 403, crossSite.text);
    assert.equal(JSON.parse(crossSite.text).ok, false);
    const sameOrigin = await get("/x/headless/health", {
      host: TRUSTED,
      origin: "https://" + TRUSTED,
      "sec-fetch-site": "same-origin",
    });
    assert.equal(sameOrigin.status, 200, sameOrigin.text);
  });

  await t("X5 POST /x 非 JSON content-type → 仍 415（可信 Host 不放宽）", async () => {
    const res = await post(
      "/x/headless",
      { host: TRUSTED, "content-type": "text/plain" },
      '{"task":"x"}',
    );
    assert.equal(res.status, 415, res.text);
    assert.match(res.text, /content-type/);
    // 同一端点的 JSON 请求越过两道闸、落到路由层（GET-only 的健康路径因此 404）。
    const allowed = await post(
      "/x/headless/health",
      { host: TRUSTED, "content-type": "application/json" },
      "{}",
    );
    assert.equal(allowed.status, 404, allowed.text);
  });

  await t("X6 /x 面与 /a2a host 面同批 Host 判决一致", async () => {
    const hosts = [
      TRUSTED,
      TRUSTED + ":8443",
      "192.0.2.10:3080",
      "127.0.0.1:3080",
      "localhost:3080",
      "[::1]:3080",
      "evil.example",
      TRUSTED + ".evil.example",
    ];
    for (const host of hosts) {
      const x = await get("/x/headless/health", { host });
      const a = await get("/a2a/health", { host });
      assert.equal(
        x.status,
        a.status,
        host + " /x=" + x.status + " /a2a=" + a.status + " (/a2a body=" + a.text + ")",
      );
      assert.equal(x.status === 200 || x.status === 403, true, host + " 只应有 200/403");
    }
  });

  await t("X6 独立 19912 监听：Host: evil.example 到 /a2a/health 照旧 200", async () => {
    const server = startA2AServer({
      config: {
        a2aPrefix: "/a2a",
        a2aListenHost: "127.0.0.1",
        a2aListenPort: 0,
        a2aToken: "test-token-" + process.pid,
      },
      deps: fakeA2ADeps(),
      logger: { warn: () => {} },
    });
    const port = await waitBound(server);
    try {
      const res = await httpCall(port, {
        method: "GET",
        path: "/a2a/health",
        headers: { host: "evil.example" },
      });
      assert.equal(res.status, 200, res.text);
    } finally {
      await server.close();
    }
  });
} finally {
  await fixture.close();
}

// ── /a2a host 面的 Host 闸也随 trustedHosts 放行（单面断言，防只改一半）──

await t("/a2a host 面：可信 Host 的 /a2a/health 200，非可信 403", async () => {
  const fixture2 = await mountPlugin({
    connection: { trustedHosts: [TRUSTED] },
    config: { a2aEnabled: true },
  });
  try {
    const ok = await httpCall(fixture2.port, {
      method: "GET",
      path: "/a2a/health",
      headers: { host: TRUSTED },
    });
    assert.equal(ok.status, 200, ok.text);
    const refused = await httpCall(fixture2.port, {
      method: "GET",
      path: "/a2a/health",
      headers: { host: "evil.example" },
    });
    assert.equal(refused.status, 403, refused.text);
  } finally {
    await fixture2.close();
  }
});

finish();
