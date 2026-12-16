#!/usr/bin/env node
/**
 * cancel 端点回归测试 — 锁死 `POST /x/headless/cancel` 的对外契约。
 *
 * 背景（2026-12-09，施工书 cancel-via-plugin）：为了让 A2A 桥能中止一条会话，
 * 桥自己得持有一份能接管整个 web 会话的凭据 —— Linux 读 journalctl 换 cookie，
 * Windows 读 `.credentials.yaml` 自铸 v1 cookie。而 dispatch-hub 本来就活在 dsh
 * 进程里、早就换好了一份 `/api` cookie。这个端点把「换凭据」留在进程内，
 * 外部调用方只需要发一个请求。
 *
 * 判据分两层，**两层都要验**：
 *
 *   ① 通道层：凭据不可用 / 本套 dsh 没有该 RPC → 503 + 机读 code。
 *      桥据此判「通道断了」（interrupt 直接失败、不投 steer），
 *      所以这一层的状态码不许降级成 200+ok:false。
 *   ② 业务层：`session/not-found` 这类 → 200 + ok:false。
 *      桥据此判「下游拒绝」（账照取消、仍投 steer），降级成 5xx 就会让
 *      一个已经收尾的会话把整次 interrupt 打成失败。
 *
 * 接线风险单独覆盖：多数「端点坏了」的形态是函数写对了、分支没挂进路由。
 * 所以下面的用例**不直接调 createCancelHandler**，而是用假宿主跑一遍
 * `apply()`，把注册出来的 prefix handler 挂到真 HTTP 服务上发真请求 ——
 * `readBody` / `rejectForeignRequest` / `rpc` 的 endpoint 协商全都走真代码。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, apply, readBody } from "../index.js";
import { createRunner } from "../helpers.mjs";

const { t, finish } = createRunner();

/**
 * 一台假 dsh 宿主：同一个端口上既答插件的 `/x` 面，也答插件的 `/api` 面。
 *
 * 为什么必须同端口：`apply()` 用 `ctx.webServer.port` 拼 `/api` 的地址，
 * 分两个端口就等于放过「插件打不到自己宿主」这个最要命的接错线形态。
 *
 * @param behaviour - 处理 `/api/*` 的回调：`(req, res, body) => void`。
 * @returns `{ port, hits, plugin, close }`，`plugin` 在 apply 之后填 handler。
 */
async function fakeHarness(behaviour) {
  const state = { plugin: void 0, hits: 0, apiPaths: [] };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    if (path.startsWith("/api/")) {
      state.hits += 1;
      state.apiPaths.push(path);
      let body = {};
      try {
        body = await readBody(req, 1 << 20);
      } catch {
        body = {};
      }
      behaviour(req, res, body, state);
      return;
    }
    if (state.plugin === void 0) {
      res.writeHead(500).end();
      return;
    }
    state.plugin(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** One live plugin instance bound to a fake harness, torn down on exit. */
async function mount(behaviour, options = {}) {
  const harness = await fakeHarness(behaviour);
  const routes = [];
  const disposers = [];
  const ctx = {
    webServer: {
      port: harness.port,
      protocol: "http:",
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
      return () => {};
    },
    get(name) {
      if (options.connection !== void 0 && name === "connection") return options.connection;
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
  });
  const savedWarn = console.warn;
  const previousHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-cancel-"));
  process.env.DSH_HOME = tempHome;
  console.warn = () => {};
  try {
    await apply(ctx, config);
  } finally {
    console.warn = savedWarn;
  }
  assert.equal(routes.length, 1, "apply() 必须只注册一个 /x prefix 路由");
  harness.state.plugin = routes[0].handler;
  return {
    port: harness.port,
    state: harness.state,
    async post(path, body) {
      const res = await fetch("http://127.0.0.1:" + harness.port + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const text = await res.text();
      return { status: res.status, body: text === "" ? null : JSON.parse(text) };
    },
    async close() {
      for (const disposer of disposers) {
        try {
          await disposer();
        } catch {
          // teardown races are not the判据
        }
      }
      await harness.close();
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      rmSync(tempHome, { recursive: true, force: true });
    },
  };
}

/** 正常答 `session/cancel`（`{ result: { ok, value } }`）。 */
function cancelOK(req, res) {
  const payload = JSON.stringify({
    result: { ok: true, value: { accepted: true } },
  });
  res.writeHead(200, { "content-type": "application/json" }).end(payload);
}

// ── ① 成功路径 ─────────────────────────────────────────────────────────

await t("成功：200 + {ok:true,sessionId}，且真的打到了 /api/session/cancel", async () => {
  const plugin = await mount(cancelOK);
  try {
    const got = await plugin.post("/x/headless/cancel", JSON.stringify({ sessionId: "session-c1" }));
    assert.equal(got.status, 200);
    assert.deepEqual(got.body, { ok: true, sessionId: "session-c1" });
    // 打桩的 /api 面必须真被打过：`ok:true` 不能是「没调就回成功」。
    assert.equal(plugin.state.hits, 1);
    // 老拼法 `session.cancel` 先试、当前拼法 `session/cancel` 兜底（rpc 既有协商）：
    // 断言只钉「打的是 cancel 这一路」，不钉具体拼法。
    assert.match(plugin.state.apiPaths[0], /^\/api\/session[./]cancel$/);
  } finally {
    await plugin.close();
  }
});

// ── ② 缺 sessionId：三种形态都回 400 bad-request ────────────────────────

await t("缺 sessionId：空体 / {} / 空串 三种都回 400 + code=bad-request", async () => {
  const plugin = await mount(cancelOK);
  try {
    const cases = [
      ["空体", ""],
      ["无字段", "{}"],
      ["空串", JSON.stringify({ sessionId: "   " })],
    ];
    for (const [label, body] of cases) {
      const got = await plugin.post("/x/headless/cancel", body);
      assert.equal(got.status, 400, label + " 应为 400，实际 " + got.status);
      assert.equal(got.body.ok, false, label);
      assert.equal(got.body.code, "bad-request", label + " code 应为 bad-request，实际 " + got.body.code);
      assert.equal(typeof got.body.message, "string", label + " 必须给 message");
    }
    // 参数错误是调用方的事，不该去问宿主。
    assert.equal(plugin.state.hits, 0, "缺参数时不许打 /api");
  } finally {
    await plugin.close();
  }
});

await t("缺 sessionId：非 JSON 体同样 400（不是 500）", async () => {
  const plugin = await mount(cancelOK);
  try {
    const res = await fetch("http://127.0.0.1:" + plugin.port + "/x/headless/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, "bad-request");
  } finally {
    await plugin.close();
  }
});

// ── ③ 凭据不可用：503 credential-unavailable ───────────────────────────

await t("凭据不可用：换不到 cookie → 503 + code=credential-unavailable", async () => {
  // connection 在，但 /connect 回 500：这正是真机「签名密钥轮换 / 换凭据失败」。
  const plugin = await mount(cancelOK, {
    connection: { authenticatedUrl: (url) => url },
  });
  try {
    // 让 /connect 失败：假宿主对非 /api 路径一律 500（host 未挂插件前的默认分支
    // 不适用，这里显式先挂一个只回 500 的 handler）。
    const got = await plugin.post("/x/headless/cancel", JSON.stringify({ sessionId: "session-c3" }));
    assert.equal(got.status, 503, "凭据不可用必须是 503（通道层），实际 " + got.status);
    assert.equal(got.body.ok, false);
    assert.equal(got.body.code, "credential-unavailable");
    // 通道断了就不该再打 /api：那只会得到第二个、含义不同的错误。
    assert.equal(plugin.state.hits, 0, "凭据不可用时不许打 /api");
  } finally {
    await plugin.close();
  }
});

// ── ④ 宿主没有这个 RPC：503 endpoint-unavailable ────────────────────────

await t("宿主无该 RPC（/api 全 404）→ 503 + code=endpoint-unavailable", async () => {
  const plugin = await mount((req, res) => {
    res.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
  });
  try {
    const got = await plugin.post("/x/headless/cancel", JSON.stringify({ sessionId: "session-c4" }));
    assert.equal(got.status, 503, "端点缺失属通道层，必须 503，实际 " + got.status);
    assert.equal(got.body.code, "endpoint-unavailable");
  } finally {
    await plugin.close();
  }
});

// ── ⑤ 业务拒绝：200 + ok:false ─────────────────────────────────────────

await t("业务拒绝（session/not-found）→ 200 + ok:false + code 原样透出", async () => {
  const plugin = await mount((req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        result: {
          ok: false,
          error: { code: "session/not-found", message: 'session "session-c5" not found (not attached)' },
        },
      }),
    );
  });
  try {
    const got = await plugin.post("/x/headless/cancel", JSON.stringify({ sessionId: "session-c5" }));
    // 业务失败不许变成 5xx：桥靠这个区分「通道断了」与「下游说不行」。
    assert.equal(got.status, 200, "业务失败必须是 200，实际 " + got.status);
    assert.equal(got.body.ok, false);
    assert.equal(got.body.code, "session/not-found");
    assert.match(got.body.message, /not found/);
  } finally {
    await plugin.close();
  }
});

// ── ⑥ 不新增鉴权面：仍走既有两道门 ─────────────────────────────────────

await t("跨站 POST 仍被既有门挡住（415 / 403），端点没有绕开鉴权", async () => {
  const plugin = await mount(cancelOK);
  try {
    const plain = await fetch("http://127.0.0.1:" + plugin.port + "/x/headless/cancel", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ sessionId: "session-c6" }),
    });
    assert.equal(plain.status, 415);
    const cross = await fetch("http://127.0.0.1:" + plugin.port + "/x/headless/cancel", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ sessionId: "session-c6" }),
    });
    assert.equal(cross.status, 403);
    assert.equal(plugin.state.hits, 0, "被门挡住的请求不许触达 /api");
  } finally {
    await plugin.close();
  }
});

finish();
