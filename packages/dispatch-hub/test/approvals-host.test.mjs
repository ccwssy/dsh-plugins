#!/usr/bin/env node
/**
 * `/approvals` 前缀的端到端回归 —— 起真监听、发真请求、看真响应码。
 *
 * 为什么放在 dispatch-hub 而不是 approval-rt：这段 HTTP 面归本包所有（它才
 * 拥有那台监听），approval-rt 只把登记表挂上来。分两层测的理由与
 * `a2a-listen.test.mjs` 相同：那里测「判据函数」，这里测**接线** ——
 * 前缀有没有真的接进请求处理链、接在鉴权前还是后、没挂载时会不会漏出 200。
 *
 * 三件事必须钉死（对应需求书 B3/B4/B6/B7）：
 *
 *   - `/a2a` 与 `/approvals` 用的是**同一个** `authorizeRequest` 与
 *     `rejectForgedRequest`：401/415/403 在两条前缀上必须一模一样；
 *   - 前缀之外（`/`、`/x/*`、`/foo`）一律 404，且不是 401/415；
 *   - 没挂载登记表时 `/approvals/*` 全 404 —— 包括 `/approvals/health`。
 *
 * 端口一律用 0（OS 分配）：本机 19912 是线上实例的，测试不许抢。
 *
 * @author 小鱼2
 */
import assert from "node:assert/strict";
import { startA2AServer } from "../a2a-server.js";
import { APPROVALS_PREFIX, createApprovalsHost } from "../approvals-host.js";
import { createRunner, fakeA2ADeps, httpCall, waitBound } from "../helpers.mjs";

const TOKEN = "test-token-" + process.pid;
const RPC = JSON.stringify({ jsonrpc: "2.0", id: "probe", method: "tasks/get", params: { id: "nope" } });
const AUTH = { authorization: "Bearer " + TOKEN };

const { t, finish } = createRunner();

/** A stand-in approval registry: records calls, answers from a fixed script. */
function fakeRegistry() {
  return {
    list: () => [{ id: "a-1", toolName: "write" }],
    stats: () => ({ pendingCount: 1, retainedCount: 1 }),
    decide: (payload) => {
      if (payload?.id === "settled") {
        return {
          status: 409,
          body: { ok: false, error: { code: "approval-settled", message: "already settled" } },
        };
      }
      if (payload?.id !== "a-1") {
        return {
          status: 404,
          body: { ok: false, error: { code: "approval-unknown", message: "unknown" } },
        };
      }
      return { status: 200, body: { ok: true, approval: { id: "a-1", outcome: payload.outcome } } };
    },
  };
}

/**
 * Boot one listener.
 *
 * @param options.mount - mount the fake registry (default true).
 * @returns `{ port, host, server }`.
 */
async function boot(options = {}) {
  let handle = null;
  const host = createApprovalsHost({ logger: { warn: () => {} }, getTransport: () => handle });
  const server = startA2AServer({
    config: { a2aPrefix: "/a2a", a2aListenHost: "127.0.0.1", a2aListenPort: 0, a2aToken: TOKEN },
    deps: fakeA2ADeps(),
    approvals: host,
    logger: { warn: () => {} },
  });
  handle = server;
  const port = await waitBound(server);
  if (options.mount !== false) host.mount(fakeRegistry());
  return { port, host, server };
}

async function main() {
  const { port, host, server } = await boot();
  console.log("# listening on 127.0.0.1:" + port + " (not 19912 — that one is live)");
  console.log("");

  try {
    // ── B3：/approvals 路由 ────────────────────────────────────────────
    await t("B3：GET /approvals/health 免鉴权 200，且不含审批内容", async () => {
      const res = await httpCall(port, { method: "GET", path: APPROVALS_PREFIX + "/health" });
      assert.equal(res.status, 200, res.text);
      const body = JSON.parse(res.text);
      assert.equal(body.ok, true);
      assert.equal(body.prefix, APPROVALS_PREFIX);
      assert.equal(body.mounted, true);
      assert.equal("pending" in body, false, "免鉴权可得的代价必须止于活性");
      assert.equal("sessionId" in body, false);
    });

    await t("B3：GET /approvals 无 token → 401", async () => {
      const res = await httpCall(port, { method: "GET", path: APPROVALS_PREFIX });
      assert.equal(res.status, 401, res.text);
    });

    await t("B3：GET /approvals 带对 token → 200 且列出待决", async () => {
      const res = await httpCall(port, { method: "GET", path: APPROVALS_PREFIX, headers: AUTH });
      assert.equal(res.status, 200, res.text);
      const body = JSON.parse(res.text);
      assert.equal(body.ok, true);
      assert.equal(body.pending.length, 1);
      assert.equal(body.pendingCount, 1);
    });

    await t("B3：POST /approvals/decide 无 token → 401", async () => {
      const res = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "a-1", outcome: "allowed-once" }),
      });
      assert.equal(res.status, 401, res.text);
    });

    await t("B3：POST /approvals/decide 带对 token → 200 且决定生效", async () => {
      const res = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ id: "a-1", outcome: "allowed-once" }),
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(JSON.parse(res.text).approval.outcome, "allowed-once");
    });

    await t("B3：404 与 409 可区分（未知 id vs 已收尾）", async () => {
      const unknown = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ id: "nope", outcome: "rejected" }),
      });
      assert.equal(unknown.status, 404, unknown.text);
      const settled = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ id: "settled", outcome: "rejected" }),
      });
      assert.equal(settled.status, 409, settled.text);
    });

    // ── B7：两条前缀共用同一份闸 ───────────────────────────────────────
    await t("B7：错 token 在 /a2a 与 /approvals 上都是 401（同一份 authorizeRequest）", async () => {
      const wrong = { authorization: "Bearer wrong" };
      const a2a = await httpCall(port, { path: "/a2a", headers: { ...wrong, "content-type": "application/json" }, body: RPC });
      const approvals = await httpCall(port, { method: "GET", path: APPROVALS_PREFIX, headers: wrong });
      assert.equal(a2a.status, 401, a2a.text);
      assert.equal(approvals.status, 401, approvals.text);
    });

    await t("B7：text/plain 写在两条前缀上都是 415（同一份 rejectForgedRequest）", async () => {
      const headers = { ...AUTH, "content-type": "text/plain" };
      const a2a = await httpCall(port, { path: "/a2a", headers, body: RPC });
      const approvals = await httpCall(port, { path: APPROVALS_PREFIX + "/decide", headers, body: '{"id":"a-1"}' });
      assert.equal(a2a.status, 415, a2a.text);
      assert.equal(approvals.status, 415, approvals.text);
    });

    await t("B7：外站 Origin 在两条前缀上都是 403", async () => {
      const headers = { ...AUTH, "content-type": "application/json", origin: "https://evil.example" };
      const a2a = await httpCall(port, { path: "/a2a", headers, body: RPC });
      const approvals = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers,
        body: '{"id":"a-1","outcome":"rejected"}',
      });
      assert.equal(a2a.status, 403, a2a.text);
      assert.equal(approvals.status, 403, approvals.text);
    });

    await t("B7：鉴权先于伪造闸（无 token + text/plain + 外站 Origin → 401，不是 415/403）", async () => {
      const res = await httpCall(port, {
        path: APPROVALS_PREFIX + "/decide",
        headers: { "content-type": "text/plain", origin: "https://evil.example" },
        body: "{}",
      });
      assert.equal(res.status, 401, res.text);
    });

    // ── B4：前缀之外 404 ───────────────────────────────────────────────
    await t("B4：前缀之外的路径一律 404（且不是 401/415，免得探测者以为有东西）", async () => {
      for (const path of ["/", "/x/headless", "/foo", "/approvals/../x", "/a2a/../x"]) {
        const res = await httpCall(port, { method: "GET", path, headers: AUTH });
        assert.equal(res.status, 404, path + " body=" + res.text);
      }
    });

    await t("B4：/approvals 前缀内的未知子路径是 404（不是 200）", async () => {
      const res = await httpCall(port, { method: "GET", path: APPROVALS_PREFIX + "/whatever", headers: AUTH });
      assert.equal(res.status, 404, res.text);
    });

    await t("B4：/approvals/health 存在时，/approvals 之外同名段仍是 404", async () => {
      const res = await httpCall(port, { method: "GET", path: "/health" });
      assert.equal(res.status, 404, res.text);
    });

    // ── B2：/a2a 无回归 ────────────────────────────────────────────────
    await t("B2：/a2a/health 仍免鉴权 200 且字段齐全", async () => {
      const res = await httpCall(port, { method: "GET", path: "/a2a/health" });
      assert.equal(res.status, 200, res.text);
      const body = JSON.parse(res.text);
      assert.equal(body.ok, true);
      assert.equal(body.plugin, "dsh-dispatch-hub");
      assert.equal(typeof body.version, "string");
      assert.equal(typeof body.listen.port, "number");
    });

    await t("B2：/a2a 无 token 401、错 token 401、对 token 进入协议层", async () => {
      const noToken = await httpCall(port, { headers: { "content-type": "application/json" }, body: RPC });
      assert.equal(noToken.status, 401, noToken.text);
      const wrong = await httpCall(port, {
        headers: { authorization: "Bearer wrong", "content-type": "application/json" },
        body: RPC,
      });
      assert.equal(wrong.status, 401, wrong.text);
      const good = await httpCall(port, { headers: { ...AUTH, "content-type": "application/json" }, body: RPC });
      assert.equal(good.status, 200, good.text);
      const payload = JSON.parse(good.text);
      assert.equal(payload.jsonrpc, "2.0");
      assert.match(payload.error.message, /task not found/);
    });

    // ── B6：未启用不改变行为 ───────────────────────────────────────────
    host.unmount();
    await t("B6：摘下登记表后 /approvals/* 全 404（含 health），/a2a 不受影响", async () => {
      for (const path of [APPROVALS_PREFIX, APPROVALS_PREFIX + "/health", APPROVALS_PREFIX + "/decide"]) {
        const res = await httpCall(port, { method: "GET", path, headers: AUTH });
        assert.equal(res.status, 404, path + " body=" + res.text);
      }
      const a2a = await httpCall(port, { method: "GET", path: "/a2a/health" });
      assert.equal(a2a.status, 200, a2a.text);
    });

    await t("B6：可用性判断跟随监听状态", async () => {
      assert.equal(host.available(), true, "监听在跑时必须为 true");
      assert.equal(host.mounted(), false);
    });
  } finally {
    host.unmount();
    await server.close();
  }

  // 一条没有 approvals 挂载点的监听：这是「只装 dispatch-hub」的部署形态。
  const bare = startA2AServer({
    config: { a2aPrefix: "/a2a", a2aListenHost: "127.0.0.1", a2aListenPort: 0, a2aToken: TOKEN },
    deps: fakeA2ADeps(),
    logger: { warn: () => {} },
  });
  const barePort = await waitBound(bare);
  try {
    await t("B6：完全没传 approvals 时，/approvals/* 一律 404（前缀不存在）", async () => {
      for (const path of [APPROVALS_PREFIX, APPROVALS_PREFIX + "/health", APPROVALS_PREFIX + "/decide"]) {
        const res = await httpCall(barePort, { method: "GET", path, headers: AUTH });
        assert.equal(res.status, 404, path + " body=" + res.text);
      }
      const a2a = await httpCall(barePort, { method: "GET", path: "/a2a/health" });
      assert.equal(a2a.status, 200, a2a.text);
    });
  } finally {
    await bare.close();
  }

  finish();
}

main().catch((err) => {
  console.error("FATAL " + (err && err.message));
  process.exit(1);
});
