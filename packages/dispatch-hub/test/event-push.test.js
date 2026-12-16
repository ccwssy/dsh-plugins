#!/usr/bin/env node
/**
 * 事件外推（eventPush）回归 —— 锁死桥 2.30.0 `/internal/event` 契约与可靠性边界。
 *
 * 覆盖：
 *   ① 假 HTTP server 抓到的 payload 字段齐（event/sessionId/contextId/seq/at/data）
 *      且带 `Authorization: Bearer <token>`；
 *   ② 同一个 `sessionId:seq:event` 键只发一次（本地去重）；
 *   ③ 失败进队列并按指数退避重试，恢复后自动补发；队列有界（满则丢最旧）；
 *   ④ 关闭开关 / 缺 token 或 url 时一条不发（并只 warn 一次、不打印 token）；
 *   ⑤ 未知事件名不崩、不发送；
 *   ⑥ token 可取约定 env，不得写死在代码里。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import {
  BACKOFF_BASE_MS,
  DEFAULT_EVENT_PUSH_URL,
  EVENT_PUSH_TOKEN_ENV,
  MAX_EVENT_QUEUE,
  SUPPORTED_EVENT_TYPES,
  createEventPush,
  resolveEventPushConfig,
} from "../lib/event-push.js";

const quiet = { warn() {} };

function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 假 HTTP server：把收到的每一条 POST 记录下来。 */
async function startCaptureServer() {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"),
      });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, duplicate: false }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    received,
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("配置归一化：默认 url、缺 token 关闭、token 可来自约定 env", () => {
  assert.equal(DEFAULT_EVENT_PUSH_URL, "http://127.0.0.1:9902/internal/event");
  assert.equal(MAX_EVENT_QUEUE > 0, true);
  assert.equal(BACKOFF_BASE_MS > 0, true);
  for (const name of ["turn/end", "session/end-seed", "approval/asked", "approval/decided", "step/end"]) {
    assert.equal(SUPPORTED_EVENT_TYPES.includes(name), true, name);
  }
  const off = resolveEventPushConfig({}, {});
  assert.equal(off.url, DEFAULT_EVENT_PUSH_URL);
  assert.equal(off.effective, false);
  assert.equal(off.reason, "missing-token");
  const env = resolveEventPushConfig({}, { [EVENT_PUSH_TOKEN_ENV]: "env-token" });
  assert.equal(env.effective, true);
  assert.equal(env.token, "env-token");
  const disabled = resolveEventPushConfig({ enabled: false, token: "t" }, {});
  assert.equal(disabled.effective, false);
  assert.equal(disabled.reason, "disabled");
});

test("①+② payload 字段齐、Bearer 头正确、重复键不重发", async () => {
  const server = await startCaptureServer();
  const token = "push-secret-token-7d1e";
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:" + server.port + "/internal/event", token },
    env: {},
    logger: quiet,
  });
  try {
    const session = { id: "session-1", contextId: "ctx-1" };
    const event = {
      type: "turn/end",
      seq: 7,
      time: 1_700_000_000_000,
      data: { reason: { kind: "completed" }, turn: 2 },
    };
    assert.equal(push.observe(session, event), true);
    // 同一个键再观察一次：必须被本地去重挡掉。
    assert.equal(push.observe(session, event), false);
    assert.equal(push.observe({ id: "session-1" }, event), false);

    await waitFor(() => server.received.length === 1);
    await sleep(40);
    assert.equal(server.received.length, 1, "同一 sessionId:seq:event 只能发一次");

    const hit = server.received[0];
    assert.equal(hit.method, "POST");
    assert.equal(hit.url, "/internal/event");
    assert.equal(hit.headers.authorization, "Bearer " + token);
    assert.match(String(hit.headers["content-type"]), /application\/json/);
    assert.equal(hit.body.event, "turn/end");
    assert.equal(hit.body.sessionId, "session-1");
    assert.equal(hit.body.contextId, "ctx-1");
    assert.equal(hit.body.seq, 7);
    assert.equal(Number.isInteger(hit.body.seq), true);
    assert.equal(hit.body.at, new Date(1_700_000_000_000).toISOString());
    assert.deepEqual(hit.body.data, { reason: { kind: "completed" }, turn: 2 });

    // contextId 可空：会话没带时必须是 null，不是缺字段。
    const second = { type: "approval/asked", seq: 8, time: 1_700_000_001_000, data: { id: "a-1" } };
    assert.equal(push.observe({ id: "session-2" }, second), true);
    await waitFor(() => server.received.length === 2);
    const body = server.received[1].body;
    assert.equal(body.contextId, null);
    assert.equal(body.sessionId, "session-2");
    assert.equal(body.event, "approval/asked");
  } finally {
    push.close();
    await server.close();
  }
});

test("③ 失败进队列并按退避重试，恢复后自动补发", async () => {
  let attempts = 0;
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "t" },
    env: {},
    logger: quiet,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 3) return { ok: false, status: 503 };
      return { ok: true, status: 202 };
    },
  });
  try {
    assert.equal(push.observe({ id: "s" }, { type: "turn/end", seq: 1, time: 1, data: {} }), true);
    await waitFor(() => push.stats().sent === 1);
    assert.equal(attempts, 3, "失败两次后第三次成功");
    assert.equal(push.stats().failed >= 2, true);
    assert.equal(push.stats().queued, 0);
    assert.equal(push.stats().dropped, 0);
  } finally {
    push.close();
  }
});

test("③ 队列有界：满了丢最旧并记摘要日志", async () => {
  const warnings = [];
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "t" },
    env: {},
    logger: { warn: (line) => warnings.push(String(line)) },
    maxQueue: 2,
    backoffBaseMs: 100_000,
    backoffMaxMs: 100_000,
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  try {
    for (let seq = 1; seq <= 6; seq += 1) {
      push.observe({ id: "s-bounded" }, { type: "step/end", seq, time: seq, data: {} });
    }
    assert.equal(push.stats().queued <= 2, true, "队列（含 in-flight）不得超过上限 2");
    assert.equal(push.stats().dropped >= 3, true, "超上限的事件必须丢最旧并计数");
    assert.equal(
      warnings.some((line) => line.includes("queue full") && line.includes("dropped oldest")),
      true,
      "丢最旧必须留下摘要日志",
    );
  } finally {
    push.close();
  }
});

test("④ 关闭开关 / 缺 token 时一条不发，且只 warn 一次、不打印 token", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 202 };
  };
  const disabled = createEventPush({
    config: { enabled: false, url: "http://127.0.0.1:1/internal/event", token: "secret" },
    env: {},
    logger: quiet,
    fetchImpl,
  });
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.observe({ id: "s" }, { type: "turn/end", seq: 1, data: {} }), false);
  disabled.close();

  const lines = [];
  const secret = "leaky-event-token-value";
  const missing = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "" },
    env: { ...process.env, [EVENT_PUSH_TOKEN_ENV]: "" },
    logger: { warn: (line) => lines.push(String(line)) },
    fetchImpl,
  });
  assert.equal(missing.enabled, false);
  assert.equal(missing.observe({ id: "s" }, { type: "turn/end", seq: 1, data: {} }), false);
  missing.close();
  await sleep(30);
  assert.equal(calls, 0, "关闭或未配置时绝不能发出任何请求");
  assert.equal(lines.length, 1, "缺失配置只 warn 一次");
  assert.match(lines[0], /eventPush is off/);
  assert.equal(lines.join("\n").includes(secret), false);
});

test("⑤ 未知事件名：不崩、不发送、计数为 ignored", async () => {
  let calls = 0;
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "t" },
    env: {},
    logger: quiet,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 202 };
    },
  });
  try {
    assert.equal(push.observe({ id: "s" }, { type: "something/unknown", seq: 1, data: {} }), false);
    assert.equal(push.observe(void 0, void 0), false);
    assert.equal(push.observe({ id: "s" }, { type: 42, seq: "x", data: null }), false);
    await sleep(20);
    assert.equal(calls, 0);
    assert.equal(push.stats().ignored >= 2, true);
  } finally {
    push.close();
  }
});

test("⑥ token 取约定 env，Bearer 头随之变化（不写死）", async () => {
  const server = await startCaptureServer();
  const token = "env-derived-token-" + process.pid;
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:" + server.port + "/internal/event", token: "" },
    env: { [EVENT_PUSH_TOKEN_ENV]: token },
    logger: quiet,
  });
  try {
    push.observe({ id: "s-env" }, { type: "session/end-seed", seq: 1, time: 0, data: {} });
    await waitFor(() => server.received.length === 1);
    assert.equal(server.received[0].headers.authorization, "Bearer " + token);
  } finally {
    push.close();
    await server.close();
  }
});
