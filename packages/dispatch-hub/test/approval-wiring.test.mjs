#!/usr/bin/env node
/**
 * 合并接线回归 —— 1.0.0 把 approval-rt 并入 hub 后的两层判据：
 *
 *   ① apply() 自己把 `webSubmitApprovals` 服务注册出来（名字沿用，可被
 *      approval.serviceName 覆盖）；独立监听没起来时 mountApprovals 不接管
 *      `approval/request`（R4），一个监听器都不挂；
 *   ② host 可用时：走真独立监听 + 真 HTTP，`GET /approvals` 能看到待决
 *      （带 sessionId/callId），`POST /approvals/decide` 生效，`GET /approvals`
 *      能看到 retained 明细（decidedBy=master），已收尾再回填 → 409。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, apply } from "../index.js";
import { startA2AServer } from "../a2a-server.js";
import { APPROVALS_SERVICE_NAME, createApprovalsHost } from "../approvals-host.js";
import { mountApprovals } from "../lib/approval/mount.js";
import { fakeA2ADeps, httpCall, waitBound } from "../helpers.mjs";

const quiet = { warn() {} };

/** 假 ctx：captures provide() 与 on()，effect() 真跑出 disposer 供清理。 */
function captureCtx() {
  const provided = [];
  const listeners = [];
  const cleanups = [];
  const routes = [];
  const ctx = {
    webServer: {
      port: 0,
      protocol: "http:",
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === "function") cleanups.push(disposer);
      return () => {};
    },
    get() {
      return void 0;
    },
    on(event, handler, opts) {
      listeners.push({ event, handler, opts });
      return () => {};
    },
    provide(name, service) {
      provided.push({ name, service });
    },
  };
  return { ctx, provided, listeners, cleanups, routes };
}

test("① apply() 注册 webSubmitApprovals，监听未开时不接管 approval/request", async () => {
  const previousHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-wiring-"));
  process.env.DSH_HOME = tempHome;
  const { ctx, provided, listeners, cleanups } = captureCtx();
  const savedWarn = console.warn;
  console.warn = () => {};
  try {
    await apply(
      ctx,
      new Config({
        a2aEnabled: false,
        a2aListenPort: 0,
        publishInstance: false,
        eventPush: { enabled: false },
        approval: { enabled: true },
      }),
    );
    const entry = provided.find((item) => item.name === APPROVALS_SERVICE_NAME);
    assert.ok(entry, "apply() 必须注册 webSubmitApprovals 服务（沿用旧名）");
    assert.equal(typeof entry.service.mount, "function");
    assert.equal(entry.service.available(), false, "a2aListenPort=0：独立监听没起来，available 必须为 false");
    assert.equal(
      listeners.some((item) => item.event === "approval/request"),
      false,
      "监听没起来就不许接管 approval/request（R4）",
    );
    assert.equal(listeners.some((item) => item.event === "session/event"), true, "事件总线监听应已注册");
  } finally {
    console.warn = savedWarn;
    for (const dispose of cleanups) {
      try {
        await dispose();
      } catch {
        // teardown 竞态不是判据
      }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("① approval.serviceName 配置可覆盖服务名（默认 webSubmitApprovals）", async () => {
  const previousHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-wiring2-"));
  process.env.DSH_HOME = tempHome;
  const { ctx, provided, cleanups } = captureCtx();
  const savedWarn = console.warn;
  console.warn = () => {};
  try {
    await apply(
      ctx,
      new Config({
        a2aEnabled: false,
        a2aListenPort: 0,
        publishInstance: false,
        eventPush: { enabled: false },
        approval: { enabled: false, serviceName: "customApprovals" },
      }),
    );
    assert.equal(provided.length, 1);
    assert.equal(provided[0].name, "customApprovals");
  } finally {
    console.warn = savedWarn;
    for (const dispose of cleanups) {
      try {
        await dispose();
      } catch {
        // teardown
      }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("② pending → decide → retained 全链路（真监听 + 真 HTTP，含归属与 409）", async () => {
  const TOKEN = "test-token-" + process.pid;
  const AUTH = { authorization: "Bearer " + TOKEN };
  let handle = null;
  const host = createApprovalsHost({ logger: quiet, getTransport: () => handle });
  const server = startA2AServer({
    config: { a2aPrefix: "/a2a", a2aListenHost: "127.0.0.1", a2aListenPort: 0, a2aToken: TOKEN },
    deps: fakeA2ADeps(),
    approvals: host,
    logger: quiet,
  });
  handle = server;
  const port = await waitBound(server);
  const { ctx, listeners, cleanups } = captureCtx();
  try {
    const mounted = mountApprovals({
      ctx,
      config: { timeoutMs: 5000, retentionMs: 60_000 },
      host,
      logger: quiet,
    });
    assert.equal(mounted.mounted, true);
    const listener = listeners.find((item) => item.event === "approval/request");
    assert.ok(listener, "host 可用时必须挂上 approval/request 监听器");

    const request = {
      agent: {
        session: {
          id: "s-chain",
          log: [
            { type: "turn/start", data: {} },
            { type: "approval/asked", data: { id: "a-chain", toolName: "write", callId: "c-chain" } },
          ],
        },
      },
      toolName: "write",
      callId: "c-chain",
      reason: "escalate sandbox to danger-full-access: need it",
    };
    const decision = listener.handler(request, () => Promise.resolve("unavailable"));

    const pendingRes = await httpCall(port, { method: "GET", path: "/approvals", headers: AUTH });
    assert.equal(pendingRes.status, 200, pendingRes.text);
    const pendingBody = JSON.parse(pendingRes.text);
    assert.equal(pendingBody.ok, true);
    assert.equal(pendingBody.pending.length, 1);
    const item = pendingBody.pending[0];
    assert.equal(item.id, "a-chain");
    assert.equal(item.sessionId, "s-chain");
    assert.equal(item.callId, "c-chain");
    assert.equal(item.toolName, "write");
    assert.equal(pendingBody.pendingCount, 1);

    const decideRes = await httpCall(port, {
      method: "POST",
      path: "/approvals/decide",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: "a-chain", outcome: "allowed-once" }),
    });
    assert.equal(decideRes.status, 200, decideRes.text);
    const decideBody = JSON.parse(decideRes.text);
    assert.equal(decideBody.ok, true);
    assert.equal(decideBody.approval.outcome, "allowed-once");
    assert.equal(decideBody.approval.decidedBy, "master");
    assert.equal(await decision, "allowed-once");

    const afterRes = await httpCall(port, { method: "GET", path: "/approvals", headers: AUTH });
    const after = JSON.parse(afterRes.text);
    assert.equal(after.pendingCount, 0);
    assert.equal(after.retainedCount, 1);
    assert.equal(after.retained.length, 1);
    assert.equal(after.retained[0].id, "a-chain");
    assert.equal(after.retained[0].sessionId, "s-chain");
    assert.equal(after.retained[0].callId, "c-chain");
    assert.equal(after.retained[0].toolName, "write");
    assert.equal(after.retained[0].outcome, "allowed-once");
    assert.equal(after.retained[0].decidedBy, "master");
    assert.equal(typeof after.retained[0].settledAt, "number");

    const againRes = await httpCall(port, {
      method: "POST",
      path: "/approvals/decide",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: "a-chain", outcome: "rejected" }),
    });
    assert.equal(againRes.status, 409, againRes.text);
    const again = JSON.parse(againRes.text);
    assert.equal(again.ok, false);
    assert.equal(again.error.code, "approval-settled");
    assert.equal(again.error.outcome, "allowed-once");
  } finally {
    for (const dispose of cleanups) {
      try {
        await dispose();
      } catch {
        // teardown
      }
    }
    host.unmount();
    await server.close();
  }
});
