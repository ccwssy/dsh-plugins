#!/usr/bin/env node
/**
 * 凭据交换失败不永久缓存 / 启动不清有效 cookie 的回归测试。
 *
 * 覆盖三条：
 *
 *   ① 0.3.0 桌面版形态（connection 无 authenticatedUrl，启动令牌晚于 apply
 *      就绪）：第一次 credentialReady() 得 falsy 且**不被缓存**，再次调用能
 *      成功换到 cookie 并落盘（0600）；成功后再调用不再重复换；
 *   ② connection.authenticatedUrl 存在时仍走旧路径（不取启动令牌）；
 *   ③ 预热循环：false 会重试、成功后不再试（注入 timer，不真等）；
 *   ④ apply() 启动不再清掉盘上已有的 cookie 文件。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, apply, createCredentialState } from "../index.js";
import { createCredentialWarmer, createRpcClient } from "../lib/rpc.js";

/** 假宿主 /connect：302 + Set-Cookie，记录收到过的请求 query。 */
async function startConnectHost(cookie) {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    hits.push(url.pathname + url.search);
    if (url.pathname === "/connect") {
      res.writeHead(302, {
        location: "/",
        "set-cookie": cookie + "; Path=/; HttpOnly",
      });
      res.end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    hits,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 等到 promise / timer 队列的微任务全部跑完。 */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("① 启动令牌延迟就绪：首次 credentialReady 得 false 且不缓存，下一轮成功落盘", async () => {
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-creddelay-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tempHome;
  const host = await startConnectHost("dsh-auth-1=delayed-cookie");
  try {
    let tokenReady = false;
    const warns = [];
    const credential = createCredentialState();
    const client = createRpcClient({
      credential,
      baseUrl: () => "http://127.0.0.1:" + host.port,
      // 0.3.0 形态：connection 服务在，但没有 authenticatedUrl 方法。
      getConnection: () => ({}),
      getLaunchToken: () => (tokenReady ? "fake-launch-token" : undefined),
      warn: (line) => warns.push(line),
    });

    assert.equal(await client.credentialReady(), false, "拿不到令牌时首次交换得不到凭据");
    assert.equal(host.hits.length, 0, "没令牌就不该打 /connect");
    assert.equal(credential.label(), "pending");
    assert.equal(
      warns.some((line) => line.includes("no launch token")),
      true,
      "失败必须留一行可诊断日志：no launch token",
    );

    // 关键：上一次的 false 不能把 credentialExchange 钉住。
    tokenReady = true;
    assert.equal(await client.credentialReady(), true, "令牌就绪后再次调用必须重换并成功");
    assert.equal(host.hits.length, 1);
    assert.match(host.hits[0], /^\/connect\?.*token=fake-launch-token/);
    assert.equal(credential.cookie, "dsh-auth-1=delayed-cookie");
    assert.equal(credential.label(), "session-cookie");

    const file = join(tempHome, "storages", "dsh-dispatch-hub", "cookie");
    assert.equal(existsSync(file), true, "新 cookie 必须落盘到 storages/dsh-dispatch-hub/cookie");
    assert.match(readFileSync(file, "utf8"), /^dsh-auth-1=delayed-cookie\n$/);
    assert.equal(statSync(file).mode & 0o777, 0o600, "cookie 文件权限必须是 0600");

    // 成功后再次调用不再重复换。
    assert.equal(await client.credentialReady(), true);
    assert.equal(host.hits.length, 1, "成功后 credentialReady 不得再次交换");
  } finally {
    await host.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("② connection.authenticatedUrl 存在：仍走旧路径，不取启动令牌", async () => {
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-authurl-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tempHome;
  const host = await startConnectHost("dsh-auth-1=via-connection");
  try {
    let launchTokenCalls = 0;
    let authenticatedUrlArg = "";
    const credential = createCredentialState();
    const client = createRpcClient({
      credential,
      baseUrl: () => "http://127.0.0.1:" + host.port,
      getConnection: () => ({
        authenticatedUrl(href) {
          authenticatedUrlArg = href;
          const url = new URL(href);
          url.searchParams.set("token", "via-connection-token");
          return url.href;
        },
      }),
      getLaunchToken: () => {
        launchTokenCalls += 1;
        return "should-not-be-used";
      },
      warn: () => {},
    });

    assert.equal(await client.credentialReady(), true);
    assert.equal(launchTokenCalls, 0, "authenticatedUrl 存在时不得去取启动令牌");
    assert.match(authenticatedUrlArg, /\/connect\?.*interactions=answer/);
    assert.equal(host.hits.length, 1);
    assert.match(host.hits[0], /^\/connect\?.*interactions=answer/);
    assert.match(host.hits[0], /token=via-connection-token/);
    assert.equal(credential.cookie, "dsh-auth-1=via-connection");
  } finally {
    await host.close();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("③ 预热循环：false 会重试、成功后不再试（注入 timer）", async () => {
  const calls = [];
  const scheduled = [];
  const warmer = createCredentialWarmer({
    credentialReady: async () => {
      calls.push(1);
      return calls.length >= 2; // 第一次 false，第二次 true
    },
    setTimeout: (fn) => {
      scheduled.push(fn);
      return scheduled.length;
    },
    clearTimeout: () => {},
  });

  warmer.warm();
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(scheduled.length, 1, "首次 false 必须排下一次重试");

  scheduled.shift()();
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(scheduled.length, 0, "换到凭据后不得再排重试");

  warmer.stop();
});

test("④ apply() 启动不再清掉盘上已有的 cookie 文件", async () => {
  const tempHome = mkdtempSync(join(tmpdir(), "dispatch-hub-keepcookie-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tempHome;
  const file = join(tempHome, "storages", "dsh-dispatch-hub", "cookie");
  mkdirSync(join(tempHome, "storages", "dsh-dispatch-hub"), { recursive: true });
  writeFileSync(file, "dsh-auth-1=existing-cookie\n", { mode: 0o600 });

  const routes = [];
  const disposers = [];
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
      if (typeof disposer === "function") disposers.push(disposer);
      return () => {};
    },
    get() {
      return void 0;
    },
    on() {
      return () => {};
    },
    provide() {},
  };
  const savedWarn = console.warn;
  console.warn = () => {};
  try {
    await apply(
      ctx,
      new Config({
        a2aEnabled: false,
        a2aListenPort: 0,
        publishInstance: false,
        approval: { enabled: false },
        eventPush: { enabled: false },
      }),
    );
    assert.equal(routes.length, 1, "apply() 必须注册 /x prefix 路由");
    assert.equal(existsSync(file), true, "apply() 不得删除启动前已存在的 cookie 文件");
    assert.equal(readFileSync(file, "utf8"), "dsh-auth-1=existing-cookie\n");
  } finally {
    console.warn = savedWarn;
    for (const disposer of disposers) {
      try {
        await disposer();
      } catch {
        // teardown 竞态不是判据
      }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});
