#!/usr/bin/env node
/**
 * 身份字面量回归 —— 1.0.0 改名后，外部消费方（桥 2.30.0 新分支）依赖的三个
 * 字面量必须一起变，缺一个都会让发现/探活/凭据链断掉：
 *
 *   ① `/x/headless/health` 的 `plugin` = `dsh-dispatch-hub`；
 *   ② 实例登记目录 = `$DSH_HOME/dispatch-hub-instances/`（真写/真读，临时 DSH_HOME）；
 *   ③ 凭据 cookie 落盘 = `$DSH_HOME/storages/dsh-dispatch-hub/cookie`（临时 DSH_HOME）；
 *   ④ 包版本 1.0.0（VERSION / package.json / pluginVersion() 三处同值）。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, apply, createCredentialState, name } from "../index.js";
import { pluginVersion } from "../a2a.js";
import { publishInstance, readInstances, registryDir, instanceRecord } from "../platform/registry.js";
import { createRpcClient } from "../lib/rpc.js";

const ROOT = new URL("..", import.meta.url);

/** 起一台只挂插件 prefix 路由的假宿主（够 health 用）。 */
async function startHealthHarness(config) {
  const state = { plugin: void 0 };
  const server = createServer((req, res) => {
    if (state.plugin === void 0) {
      res.writeHead(500).end();
      return;
    }
    state.plugin(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const routes = [];
  const disposers = [];
  const listeners = [];
  const ctx = {
    webServer: {
      port,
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
    get() {
      return void 0;
    },
    on(event, handler) {
      listeners.push({ event, handler });
      return () => {};
    },
    provide() {},
  };
  const savedWarn = console.warn;
  console.warn = () => {};
  try {
    await apply(ctx, config);
  } finally {
    console.warn = savedWarn;
  }
  assert.equal(routes.length >= 1, true, "apply() 必须注册 /x prefix 路由");
  state.plugin = routes[0].handler;
  return {
    port,
    listeners,
    async close() {
      for (const disposer of disposers) {
        try {
          await disposer();
        } catch {
          // teardown 竞态不是判据
        }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("① /x/headless/health 的 plugin 是 dsh-dispatch-hub", async () => {
  const previousHome = process.env.DSH_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-identity-"));
  process.env.DSH_HOME = tempHome;
  const harness = await startHealthHarness(
    new Config({
      a2aEnabled: false,
      a2aListenPort: 0,
      publishInstance: false,
      approval: { enabled: false },
      eventPush: { enabled: false },
    }),
  );
  try {
    const res = await fetch("http://127.0.0.1:" + harness.port + "/x/headless/health");
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.plugin, "dsh-dispatch-hub");
    assert.equal(name, "dsh-dispatch-hub");
    assert.ok(
      harness.listeners.some((item) => item.event === "session/event"),
      "apply() 必须订阅宿主会话事件总线（eventPush 关闭时监听仍在，但 observe 是 no-op）",
    );
  } finally {
    await harness.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("② 实例登记写/读目录是 dispatch-hub-instances（临时 DSH_HOME）", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-registry-"));
  const env = { DSH_HOME: tempHome };
  try {
    const dir = registryDir({ env });
    assert.equal(dir, join(tempHome, "dispatch-hub-instances"));
    const record = instanceRecord({ version: pluginVersion(), pid: process.pid, port: 41234 });
    assert.equal(publishInstance(record, { env }), true);
    const dirEntries = readdirSync(join(tempHome, "dispatch-hub-instances"));
    assert.deepEqual(dirEntries, ["instance-" + process.pid + "-41234.json"]);
    const read = readInstances({ env, now: () => Date.now(), isAlive: () => true });
    assert.equal(read.length, 1);
    assert.equal(read[0].port, 41234);
    assert.equal(read[0].version, "1.0.0");
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("③ 凭据 cookie 落盘到 storages/dsh-dispatch-hub/cookie（临时 DSH_HOME）", async () => {
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-cookie-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tempHome;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/connect") {
      res.writeHead(302, {
        location: "/",
        "set-cookie": "dsh-auth-1=full-minted-cookie; Path=/; HttpOnly",
      });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const client = createRpcClient({
      credential: createCredentialState(),
      baseUrl: () => "http://127.0.0.1:" + port,
      getConnection: () => void 0,
      getLaunchToken: () => "launch-token",
    });
    assert.equal(await client.credentialReady(), true);
    const file = join(tempHome, "storages", "dsh-dispatch-hub", "cookie");
    assert.equal(existsSync(file), true, "新 cookie 路径必须落盘");
    assert.match(readFileSync(file, "utf8"), /^dsh-auth-1=full-minted-cookie\n$/);
    assert.deepEqual(
      readdirSync(join(tempHome, "storages")),
      ["dsh-dispatch-hub"],
      "storages 下只出现新插件目录（旧路径不再写入）",
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("④ 版本三处同值 1.0.0", () => {
  const manifest = JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8"));
  const versionFile = readFileSync(new URL("VERSION", ROOT), "utf8").trim();
  assert.equal(manifest.version, "1.0.0");
  assert.equal(versionFile, "1.0.0");
  assert.equal(pluginVersion(), "1.0.0");
});
