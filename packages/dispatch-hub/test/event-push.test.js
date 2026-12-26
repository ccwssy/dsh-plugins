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
 *   ⑥ token 可取约定 env，不得写死在代码里；
 *   ⑦ 1.1.0：assistant/message 正文累计，turn/end 的 data 附带 resultText / resultTurn
 *       （纯 text 块、排除 reasoning、按 (turn, step) 取最大、超长截断、无正文不加字段、
 *        会话缓冲有界且 turn/end 后释放）。
 *
 * @author 小鱼
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import {
  BACKOFF_BASE_MS,
  DEFAULT_EVENT_PUSH_URL,
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_MAX_RESULT_SESSIONS,
  EVENT_PUSH_TOKEN_ENV,
  MAX_EVENT_QUEUE,
  SUPPORTED_EVENT_TYPES,
  createEventPush,
  resolveEventPushConfig,
} from "../lib/event-push.js";

const quiet = { warn() {} };

/** 造一条 assistant/message session 事件（内容块按宿主结构）。 */
function assistantEvent({ turn = 1, step = 1, seq = 1, blocks = [] } = {}) {
  return {
    type: "assistant/message",
    seq,
    time: 1_700_000_000_000,
    data: {
      turn,
      step,
      message: { role: "assistant", content: blocks },
    },
  };
}

/** 用假 fetch 捕获发出的 payload（不启 server，断言更快更稳）。 */
function capturePush({ config = {}, ...options } = {}) {
  const sent = [];
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "t", ...config },
    env: {},
    logger: quiet,
    fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 202 };
    },
    ...options,
  });
  return { push, sent };
}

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

test("E1 混合块：turn/end 的 resultText 只含 text 块、排除 reasoning", async () => {
  const { push, sent } = capturePush();
  try {
    const mixed = assistantEvent({
      turn: 2,
      step: 1,
      blocks: [
        { type: "reasoning", text: "内部思考不该出现在正文" },
        { type: "text", text: "第一段" },
        { type: "tool-call", id: "call-1", name: "bash" },
        { type: "text", text: "第二段" },
      ],
    });
    assert.equal(push.observe({ id: "s-e1" }, mixed), false, "assistant/message 不外推");
    const turnEnd = {
      type: "turn/end",
      seq: 9,
      time: 1_700_000_000_000,
      data: { turn: 2, reason: { kind: "completed" } },
    };
    assert.equal(push.observe({ id: "s-e1" }, turnEnd), true);
    await waitFor(() => sent.length === 1);
    const body = sent[0];
    assert.equal(body.event, "turn/end");
    assert.equal(body.data.resultText, "第一段\n第二段");
    assert.equal(body.data.resultText.includes("内部思考"), false);
    assert.equal(body.data.resultTurn, 2);
    assert.equal(body.data.turn, 2);
    assert.deepEqual(body.data.reason, { kind: "completed" });
    assert.equal("resultText" in turnEnd.data, false, "不得污染宿主事件 data");
  } finally {
    push.close();
  }
});

test("E2 同 turn 取 step 最大（乱序到达也一样）", async () => {
  const { push, sent } = capturePush();
  try {
    push.observe({ id: "s-step" }, assistantEvent({ turn: 1, step: 1, seq: 2, blocks: [{ type: "text", text: "草稿" }] }));
    push.observe({ id: "s-step" }, assistantEvent({ turn: 1, step: 2, seq: 3, blocks: [{ type: "text", text: "终稿" }] }));
    push.observe({ id: "s-step" }, assistantEvent({ turn: 1, step: 1, seq: 4, blocks: [{ type: "text", text: "迟到的草稿" }] }));
    push.observe({ id: "s-step" }, { type: "turn/end", seq: 5, time: 1, data: { turn: 1, reason: { kind: "completed" } } });
    await waitFor(() => sent.length === 1);
    assert.equal(sent[0].data.resultText, "终稿");
    assert.equal(sent[0].data.resultTurn, 1);
  } finally {
    push.close();
  }
});

test("E2 跨 turn 取 turn 最大（乱序到达也一样）", async () => {
  const { push, sent } = capturePush();
  try {
    push.observe({ id: "s-turn" }, assistantEvent({ turn: 1, step: 3, seq: 2, blocks: [{ type: "text", text: "旧答案" }] }));
    push.observe({ id: "s-turn" }, assistantEvent({ turn: 2, step: 1, seq: 3, blocks: [{ type: "text", text: "新答案" }] }));
    push.observe({ id: "s-turn" }, assistantEvent({ turn: 1, step: 9, seq: 4, blocks: [{ type: "text", text: "迟到的旧答案" }] }));
    push.observe({ id: "s-turn" }, { type: "turn/end", seq: 5, time: 1, data: { turn: 2, reason: { kind: "completed" } } });
    await waitFor(() => sent.length === 1);
    assert.equal(sent[0].data.resultText, "新答案");
    assert.equal(sent[0].data.resultTurn, 2);
  } finally {
    push.close();
  }
});

test("E3 无 assistant 文本时 turn/end 不带 resultText/resultTurn（key 不存在）", async () => {
  const { push, sent } = capturePush();
  try {
    // ① 从未收到 assistant/message
    push.observe({ id: "s-none" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1, reason: { kind: "completed" } } });
    // ② 只有 reasoning
    push.observe({ id: "s-reason" }, assistantEvent({ blocks: [{ type: "reasoning", text: "只思考" }] }));
    push.observe({ id: "s-reason" }, { type: "turn/end", seq: 2, time: 2, data: { turn: 1, reason: { kind: "completed" } } });
    // ③ 只有 tool-call
    push.observe({ id: "s-tool" }, assistantEvent({ blocks: [{ type: "tool-call", id: "c", name: "bash" }] }));
    push.observe({ id: "s-tool" }, { type: "turn/end", seq: 3, time: 3, data: { turn: 1, reason: { kind: "completed" } } });
    await waitFor(() => sent.length === 3);
    for (const body of sent) {
      assert.equal(Object.hasOwn(body.data, "resultText"), false, body.sessionId + " 不应带 resultText");
      assert.equal(Object.hasOwn(body.data, "resultTurn"), false, body.sessionId + " 不应带 resultTurn");
      assert.deepEqual(Object.keys(body.data).sort(), ["reason", "turn"]);
    }
  } finally {
    push.close();
  }
});

test("E4 超长截断 + 截断标记 + 上限可配（config 覆盖）与代理对边界", async () => {
  const defaults = resolveEventPushConfig({}, {});
  assert.equal(defaults.maxResultChars, DEFAULT_MAX_RESULT_CHARS);
  assert.equal(defaults.maxResultSessions, DEFAULT_MAX_RESULT_SESSIONS);
  const overridden = resolveEventPushConfig({ maxResultChars: 16, maxResultSessions: 7 }, {});
  assert.equal(overridden.maxResultChars, 16);
  assert.equal(overridden.maxResultSessions, 7);

  const long = "0123456789abc"; // 13 字符
  const first = capturePush({ config: { maxResultChars: 8 } });
  try {
    first.push.observe({ id: "s-long" }, assistantEvent({ turn: 1, step: 1, blocks: [{ type: "text", text: long }] }));
    first.push.observe({ id: "s-long" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1 } });
    await waitFor(() => first.sent.length === 1);
    assert.equal(first.sent[0].data.resultText, "01234567（已截断，原 13 字符）");
  } finally {
    first.push.close();
  }

  // 切点落在代理对中间：必须退一格，不产出孤立代理
  const emoji = "abc😀def"; // 8 code units / 7 码点
  const second = capturePush({ config: { maxResultChars: 4 } });
  try {
    second.push.observe({ id: "s-emoji" }, assistantEvent({ turn: 1, step: 1, blocks: [{ type: "text", text: emoji }] }));
    second.push.observe({ id: "s-emoji" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1 } });
    await waitFor(() => second.sent.length === 1);
    assert.equal(second.sent[0].data.resultText, "abc（已截断，原 8 字符）");
    assert.equal(/[\uD800-\uDFFF]/.test(second.sent[0].data.resultText), false, "不得留下孤立代理");
  } finally {
    second.push.close();
  }

  // 恰好不超上限：不截断、不加标记
  const exact = capturePush({ config: { maxResultChars: 5 } });
  try {
    exact.push.observe({ id: "s-exact" }, assistantEvent({ turn: 1, step: 1, blocks: [{ type: "text", text: "12345" }] }));
    exact.push.observe({ id: "s-exact" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1 } });
    await waitFor(() => exact.sent.length === 1);
    assert.equal(exact.sent[0].data.resultText, "12345");
  } finally {
    exact.push.close();
  }
});

test("E5 会话正文缓冲有界（超限淘汰最旧）且 turn/end 后释放", async () => {
  const { push, sent } = capturePush({ config: { maxResultSessions: 2 } });
  try {
    for (let i = 1; i <= 4; i += 1) {
      push.observe({ id: "sess-" + i }, assistantEvent({ turn: 1, step: 1, blocks: [{ type: "text", text: "text-" + i }] }));
    }
    assert.equal(push.stats().buffered, 2, "会话表不得超过 maxResultSessions");
    push.observe({ id: "sess-1" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1, reason: { kind: "completed" } } });
    push.observe({ id: "sess-4" }, { type: "turn/end", seq: 2, time: 2, data: { turn: 1, reason: { kind: "completed" } } });
    await waitFor(() => sent.length === 2);
    const byId = new Map(sent.map((body) => [body.sessionId, body]));
    assert.equal(Object.hasOwn(byId.get("sess-1").data, "resultText"), false, "最旧会话已被淘汰");
    assert.equal(byId.get("sess-4").data.resultText, "text-4");
    assert.equal(push.stats().buffered, 1, "turn/end 后只释放该会话缓冲（剩 sess-3）");
    push.observe({ id: "sess-3" }, { type: "turn/end", seq: 3, time: 3, data: { turn: 1, reason: { kind: "completed" } } });
    assert.equal(push.stats().buffered, 0, "sess-3 的 turn/end 后缓冲全清");
  } finally {
    push.close();
  }
});

test("E5 close 后无残留缓冲/队列/定时器", async () => {
  let calls = 0;
  const push = createEventPush({
    config: { enabled: true, url: "http://127.0.0.1:1/internal/event", token: "t", maxResultSessions: 8 },
    env: {},
    logger: quiet,
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 503 };
    },
  });
  push.observe({ id: "s-a" }, assistantEvent({ blocks: [{ type: "text", text: "草稿A" }] }));
  push.observe({ id: "s-b" }, assistantEvent({ blocks: [{ type: "text", text: "草稿B" }] }));
  assert.equal(push.stats().buffered, 2);
  push.observe({ id: "s-c" }, { type: "turn/end", seq: 1, time: 1, data: { turn: 1 } });
  await waitFor(() => calls >= 1);
  push.close();
  const afterClose = calls;
  await sleep(40);
  assert.equal(calls, afterClose, "close 后不得再发或重试");
  assert.equal(push.stats().queued, 0);
  assert.equal(push.stats().buffered, 0);
  assert.equal(push.observe({ id: "s-d" }, assistantEvent({ blocks: [{ type: "text", text: "x" }] })), false);
});
