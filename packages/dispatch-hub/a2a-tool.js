/**
 * dsh-dispatch-hub — the `a2a_call` agent tool.
 *
 * Replaces the retired shell/python clients (`ask-peer.sh`, `ask-peer.py`,
 * `dsh-to-hermes.sh`, `~/.dsh/ask-hermes.sh`). Those all did the same thing:
 * POST a JSON-RPC `message/send` at a peer's A2A endpoint and print the text
 * out of the answer. An agent can now do that directly, in-process, without a
 * shell hop and without a script holding a token on disk.
 *
 * Peer table (config, never code):
 *
 *   a2aPeers:
 *     miao:    { url: "http://…:9901/a2a", tokenFile: "…" }
 *     xiaoyu2: { url: "http://…:19912/a2a", token: "…" }
 *
 * A peer's `token` wins over its `tokenFile`; both are read on every call, so a
 * rotated token file is picked up without remounting the plugin.
 *
 * @author 小鱼2
 */
import { readFileSync } from "node:fs";

/** Tool name as the model sees it. */
export const A2A_CALL_TOOL = "a2a_call";

/** Default per-call ceiling: an agent turn can legitimately run for minutes. */
export const DEFAULT_PEER_TIMEOUT_MS = 600_000;

/** How much of a failing response body travels into the error message. */
const ERROR_BODY_CHARS = 400;

/**
 * One peer's endpoint + credential, resolved at call time.
 *
 * @returns {{url: string, token: string}}
 * @throws When the peer is unknown or its entry has no usable url.
 */
export function resolvePeer(config, peer, io = {}) {
  const read = io.readFileSync ?? readFileSync;
  const table = peerTableOf(config);
  const entry = table[peer];
  if (entry === null || typeof entry !== "object") throw unknownPeerError(peer, table);
  const url = trimmedString(entry.url);
  if (url === "") throw new Error('A2A peer "' + String(peer) + '" has no url');
  return { url, token: tokenFor(entry, peer, read) };
}

/** a2aPeers may be absent or malformed; both mean "no peers configured". */
function peerTableOf(config) {
  return config && typeof config.a2aPeers === "object" && config.a2aPeers !== null
    ? config.a2aPeers
    : {};
}

/** Unknown peer: name the configured ones, or say that there are none. */
function unknownPeerError(peer, table) {
  const known = Object.keys(table).sort();
  return new Error(
    'unknown A2A peer "' + String(peer) + '"; configured peers: ' +
      (known.length === 0 ? "(none — set a2aPeers in the plugin config)" : known.join(", ")),
  );
}

/** Peer config fields are optional strings; anything else reads as absent. */
function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** A peer token: the inline one wins over tokenFile; both are read on every call. */
function tokenFor(entry, peer, read) {
  const token = trimmedString(entry.token);
  if (token !== "") return token;
  const file = trimmedString(entry.tokenFile);
  if (file === "") return "";
  // A missing token file is a configuration error, not an empty token:
  // sending an empty Bearer would turn a fixable setup mistake into a 401
  // that looks like the peer rejecting us.
  const fromFile = String(read(file, "utf8")).trim();
  if (fromFile === "") throw new Error('A2A peer "' + String(peer) + '" tokenFile is empty: ' + file);
  return fromFile;
}

// ── SSE 读取器（2026-12-08）──────────────────────────────────────────────
// A2A `message/stream` 的响应是一条 SSE 流：服务器周期性发 `: keepalive`
// 注释行保活，任务结束时发一个带 result/error 的 data 事件。
//
// 为什么不能直接 `await response.text()`：那会等到**流关闭**才返回，
// 期间我们看不见任何字节，无法区分「对端在算」和「对端死了」。
//
// `onActivity` 在每个字节到达时调用（含心跳），调用方用它重置空闲计时器 ——
// 这就是「心跳 → 不超时」的全部机制。
//
// 只解析 data 行；注释行（以 `:` 开头）与空行按 SSE 规范忽略，但它们**已经
// 触发了 onActivity**，所以保活语义成立。
function readSse(stream, { onActivity, parse }) {
  return (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        // 任何一个 chunk 到达就算活跃 —— 心跳行也是 chunk。
        onActivity();
        buffer += decoder.decode(value, { stream: true });

        let cut;
        while ((cut = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, cut).replace(/\r$/, "");
          buffer = buffer.slice(cut + 1);
          if (line === "" || line.startsWith(":")) continue;
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "" || payload === "[DONE]") continue;
          let parsed;
          try {
            parsed = parse(payload);
          } catch {
            continue; // 非 JSON 的 data 行（对端日志混入）不该炸掉整条流
          }
          if (parsed !== void 0) return parsed;
        }
      }
      return void 0;
    } finally {
      try { reader.releaseLock(); } catch { /* 已释放 */ }
    }
  })();
}

/** Join the text parts of one A2A artifact. */
function artifactText(artifacts) {
  const texts = [];
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    const parts = artifact && Array.isArray(artifact.parts) ? artifact.parts : [];
    for (const part of parts) {
      if (part !== null && typeof part === "object" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
  }
  return texts.join("").trim();
}

/** A2A 终态：只有这些状态才算「这一轮结束了」。 */
const TERMINAL_STATES = new Set([
  "TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED",
  "completed", "failed", "canceled",
]);

/** 建请求：JSON-RPC 信封、参数、头（含 Bearer）。 */
function buildPeerRequest(options, target) {
  const requestId = "a2a-call-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const message = { role: "ROLE_USER", parts: [{ text: options.message }], messageId: requestId };
  if (typeof options.contextId === "string" && options.contextId !== "") {
    message.contextId = options.contextId;
  }
  const params = { message };
  if (typeof options.cwd === "string" && options.cwd.trim() !== "") params.cwd = options.cwd.trim();

  const headers = { "content-type": "application/json" };
  if (target.token !== "") headers.authorization = "Bearer " + target.token;
  return {
    envelope: { jsonrpc: "2.0", id: requestId, method: "message/stream", params },
    headers,
    message,
  };
}

/**
 * 空闲超时控制器（2026-12-08 的判据，原样保留）。
 *
 * 旧的 AbortSignal.timeout(timeoutMs) 是**绝对 deadline**，不看数据是否还在
 * 流动：对端正常处理 20 分钟也会在第 10 分钟被砍断，报「fetch failed」，而真相
 * 是任务好好跑着（实测：对端 1415.6s 完成并写了 6385 字答复，连接早被我们自
 * 己掐了）。现在只要还在收心跳就一直等 —— 「10 分钟没有任何字节」才叫失联。
 *
 * 前提是对端走 message/stream（SSE）：9901 每 5 秒发一行 keepalive 注释。
 * message/send 是同步阻塞响应，没有保活可言，只能靠绝对 deadline。
 */
function createIdleController(timeoutMs, outerSignal) {
  let idleTimer;
  let fired = false;
  const abort = new AbortController();
  const touch = () => {
    if (idleTimer !== void 0) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      fired = true;
      abort.abort();
    }, timeoutMs);
  };
  const clear = () => {
    if (idleTimer !== void 0) clearTimeout(idleTimer);
    idleTimer = void 0;
  };
  // 调用方的取消信号独立于空闲计时器。
  const signals = [abort.signal];
  if (outerSignal !== undefined) signals.push(outerSignal);
  return {
    signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    touch,
    clear,
    fired: () => fired,
  };
}

/** 把一段 parts 里的文本收集起来（空文本不算答复）。 */
function pushPartTexts(parts, texts) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (part && typeof part.text === "string" && part.text !== "") texts.push(part.text);
  }
}

/** 正文片段：artifactUpdate.artifact.parts[] 与一次性给全 artifacts 的对端。 */
function collectArtifactTexts(result, texts) {
  const art = result.artifactUpdate && result.artifactUpdate.artifact;
  if (art) pushPartTexts(art.parts, texts);
  // 兼容：一次性给全 artifacts 的对端
  if (Array.isArray(result.artifacts)) {
    for (const a of result.artifacts) {
      if (a) pushPartTexts(a.parts, texts);
    }
  }
}

/**
 * 一行 SSE data 事件 → 终态结果（非终态返回 undefined，继续读）。
 *
 * 关键（2026-12-08 实测 9901 的真实事件序列）：终态**不是**单个 result 事件，
 * 而是散在多个 statusUpdate/artifactUpdate 里：
 *   result.task.status.state = SUBMITTED      ← 有 result，但非终态
 *   result.statusUpdate.status.state = WORKING
 *   keepalive
 *   result.artifactUpdate.artifact.parts[].text = "OK"   ← 正文在这里
 *   result.statusUpdate.status.state = COMPLETED         ← 这才算完
 * 所以判据是「状态进终态」，不是「有 result 字段」—— 后者会让调用方在
 * SUBMITTED 就返回一个空答复。
 */
function parseStreamEvent(payload, texts) {
  const parsed = JSON.parse(payload);
  if (parsed && parsed.error) return parsed;

  const r = parsed && parsed.result;
  if (!r) return void 0;

  collectArtifactTexts(r, texts);

  // 状态：从 statusUpdate.status 或 task.status 取
  const st = (r.statusUpdate && r.statusUpdate.status)
          || (r.task && r.task.status)
          || (r.status && typeof r.status === "object" ? r.status : null);
  const state = st && typeof st.state === "string" ? st.state : "";
  if (!TERMINAL_STATES.has(state)) return void 0;   // 非终态，继续读

  return {
    jsonrpc: "2.0",
    id: parsed.id,
    result: {
      status: { state },
      artifacts: texts.length > 0 ? [{ parts: texts.map((t) => ({ text: t })) }] : [],
    },
  };
}

/** 一次响应 → { ok, status, body }。SSE 走流式读，其余退回同步体。 */
async function readPeerAnswer(response, idle) {
  if (!response.ok) {
    return { body: await response.text(), ok: false, status: response.status };
  }
  const isStream = response.headers.get("content-type")?.includes("text/event-stream") && response.body;
  if (!isStream) {
    // 对端不支持 SSE，退回同步响应（老桥/老 Hermes 兼容）。
    return { body: await response.text(), ok: true, status: response.status };
  }
  const texts = [];
  const result = await readSse(response.body, {
    onActivity: idle.touch,
    parse: (payload) => parseStreamEvent(payload, texts),
  });
  idle.clear();
  if (result === void 0) {
    throw new Error("SSE 流结束但没有任何终态事件（result/error），对端可能异常关闭");
  }
  return { body: JSON.stringify(result), ok: true, status: response.status };
}

/** 传输层失败：超时与「到不了」必须说清楚是哪一种。 */
function peerTransportError(peer, target, timeoutMs, idle, error) {
  const message = String((error && error.message) || error);
  const timedOut = idle.fired()
    || (error && error.name === "TimeoutError")
    || message.toLowerCase().includes("timeout");
  return new Error(
    'A2A peer "' + String(peer) + '" at ' + target.url + " " +
      (timedOut
        ? "idle for " + String(timeoutMs) + " ms with no data or keepalive"
        : "could not be reached") +
      ": " + message,
  );
}

function peerStatusError(peer, status, body) {
  return new Error(
    'A2A peer "' + String(peer) + '" answered HTTP ' + String(status) + ": " +
      String(body ?? "").slice(0, ERROR_BODY_CHARS),
  );
}

function parsePeerJson(peer, body) {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(
      'A2A peer "' + String(peer) + '" returned a non-JSON body: ' +
        String(body ?? "").slice(0, ERROR_BODY_CHARS),
    );
  }
}

function assertNoRpcError(peer, parsed) {
  if (parsed && parsed.error !== void 0 && parsed.error !== null) {
    const error = parsed.error;
    throw new Error(
      'A2A peer "' + String(peer) + '" returned JSON-RPC error ' + String(error.code) + ": " +
        String(error.message ?? JSON.stringify(error)).slice(0, ERROR_BODY_CHARS),
    );
  }
}

/**
 * 对端答复 → 本工具的返回值。
 *
 * sessionId/cwd/turn 是对端在 A2A 协议之上自己加的（0.6.6 把它们放在 result
 * 上，让调用方能定位并续轮）。这里丢掉它们，就等于让这个修复对唯一在用的消费
 * 者 —— agent 工具 —— 不可达。缺失就保持缺失：绝不编空字符串，否则调用方会去
 * 「续」一个不存在的会话。
 */
function locatedFields(result) {
  const located = {};
  if (typeof result.sessionId === "string" && result.sessionId !== "") located.sessionId = result.sessionId;
  if (typeof result.cwd === "string" && result.cwd !== "") located.cwd = result.cwd;
  if (typeof result.turn === "number" && Number.isFinite(result.turn)) located.turn = result.turn;
  return located;
}

function logAnswer(options, result, state, text, located) {
  const logger = options.logger;
  if (typeof logger?.log !== "function") return;
  logger.log(
    "dsh-dispatch-hub a2a_call: peer=" + options.peer + " task=" + String(result.id ?? "(none)") +
      " state=" + (state || "(none)") + " chars=" + String(text.length) +
      " sess=" + String(located.sessionId ?? "-"),
  );
}

function extractAnswer(options, parsed, message) {
  const result = parsed && parsed.result ? parsed.result : {};
  const status = result.status && typeof result.status === "object" ? result.status : {};
  const state = typeof status.state === "string" ? status.state : "";
  const text = artifactText(result.artifacts);
  const contextId = typeof result.contextId === "string" ? result.contextId : (message.contextId ?? "");
  const located = locatedFields(result);
  logAnswer(options, result, state, text, located);
  return {
    text,
    state,
    taskId: typeof result.id === "string" ? result.id : "",
    contextId,
    ...located,
  };
}

/**
 * Send one `message/send` to a peer and return its answer.
 *
 * Exported (and dependency-injectable) so the assertion table can exercise the
 * real HTTP round trip without a live dsh host.
 *
 * 0.9.3：本体只剩编排（建请求 → 带空闲超时发 → 读答复 → 解包 → 报错归类），
 * 各步分别是 buildPeerRequest / createIdleController / readPeerAnswer /
 * parsePeerJson / assertNoRpcError / extractAnswer。
 *
 * @param options.peer      Peer name from `config.a2aPeers`.
 * @param options.message   Prompt text.
 * @param options.contextId Optional A2A context; the peer keeps the same
 *   conversation across calls that share it.
 * @param options.cwd       Optional working directory on the peer.
 * @param options.signal    Caller cancellation, forwarded through fetch.
 * @returns {{text: string, state: string, taskId: string, contextId: string}}
 * @throws On an unknown peer, a non-2xx answer, a JSON-RPC error, or a timeout.
 *   The message always carries the HTTP status and the first 400 characters of
 *   the body, because "fetch failed" alone cannot be triaged.
 */
export async function callPeer(options) {
  const { config, logger } = options;
  const timeoutMs = Number(config?.a2aPeerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS) || DEFAULT_PEER_TIMEOUT_MS;
  const target = resolvePeer(config, options.peer, options.io);
  const request = buildPeerRequest(options, target);
  const idle = createIdleController(timeoutMs, options.signal);

  let answer;
  try {
    idle.touch();
    const response = await fetch(target.url, {
      method: "POST",
      headers: { ...request.headers, accept: "text/event-stream, application/json" },
      body: JSON.stringify(request.envelope),
      signal: idle.signal,
    });
    answer = await readPeerAnswer(response, idle);
  } catch (error) {
    throw peerTransportError(options.peer, target, timeoutMs, idle, error);
  } finally {
    idle.clear();
  }

  // 以下都在「传输层已成功」之后，错误不再被包成 "could not be reached"。
  if (!answer.ok) throw peerStatusError(options.peer, answer.status, answer.body);
  const parsed = parsePeerJson(options.peer, answer.body);
  assertNoRpcError(options.peer, parsed);
  return extractAnswer(options, parsed, request.message);
}

/** The registration definition handed to `ctx.tools.register`. */
export function a2aCallDefinition(options) {
  return {
    name: A2A_CALL_TOOL,
    description: [
      "Send one message to another dsh/Hermes agent over A2A and return its answer.",
      "Use this instead of shelling out to ask-peer.py / ask-peer.sh: it talks to the peer directly and",
      "reuses the plugin's own A2A credential. Pass the same contextId to continue one conversation.",
      "The peer must exist in the plugin config (`a2aPeers`); an unknown name fails with the known names.",
    ].join(" "),
    parameters: {
      peer: {
        type: "string",
        required: true,
        description: 'Peer name from `a2aPeers`, for example "miao" or "xiaoyu2".',
      },
      message: {
        type: "string",
        required: true,
        description: "Message text to deliver to that peer.",
      },
      contextId: {
        type: "string",
        description: "Optional A2A context id; reuse one to continue the same conversation on the peer.",
      },
      cwd: {
        type: "string",
        description: "Optional working directory the peer should run in.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
          state: { type: "string" },
          taskId: { type: "string" },
          contextId: { type: "string" },
          // Echoed from the peer when it reports them, so a caller can locate
          // the session it just created and continue it. Optional: not every
          // peer implements the extension.
          sessionId: { type: "string" },
          cwd: { type: "string" },
          turn: { type: "number" },
        },
        required: ["text", "state"],
        additionalProperties: false,
      },
      render: (_args, value) => [
        { type: "text", text: "[" + String(value.state) + "] " + String(value.text) },
      ],
    },
    // Distinct peers are independent HTTP calls; the same peer is serialized by
    // that peer, not by us, so overlap here cannot corrupt local state.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args !== null && typeof args === "object" ? args : {};
      const peer = typeof input.peer === "string" ? input.peer.trim() : "";
      const text = typeof input.message === "string" ? input.message : "";
      if (peer === "") throw new Error('a2a_call needs a non-empty "peer"');
      if (text.trim() === "") throw new Error('a2a_call needs a non-empty "message"');
      return callPeer({
        config: options.config,
        logger: options.logger,
        io: options.io,
        peer,
        message: text,
        contextId: typeof input.contextId === "string" ? input.contextId : void 0,
        cwd: typeof input.cwd === "string" ? input.cwd : void 0,
        signal: exec?.signal,
      });
    },
  };
}

/**
 * Register `a2a_call` against the LIVE host tool registry.
 *
 * Reads the registry with `ctx.get("tools")` rather than `ctx.tools`: cordis
 * refuses a plugin that touches a service it did not declare in `inject`, and
 * adding `tools` to this plugin's `inject` would change its load order for a
 * feature that is optional. `ctx.get()` is the same access pattern index.js
 * already uses for `sessions` / `permissionPresets` / `connection`.
 *
 * @returns {() => void} the disposer that unregisters the tool.
 * @throws When the host has no tool registry (the caller warns and keeps /x).
 */
export function registerA2ATool(options = {}) {
  const ctx = options.ctx;
  const tools = ctx?.get?.("tools") ?? ctx?.root?.get?.("tools");
  if (tools === void 0 || typeof tools.register !== "function") {
    throw new Error("this host exposes no tool registry (ctx.tools); a2a_call was not registered");
  }
  const peers = options.config?.a2aPeers;
  if (peers === void 0 || peers === null || Object.keys(peers).length === 0) {
    // Not fatal: the tool is still useful once a peer is added through a
    // settings write, and refusing to register hides the real misconfiguration.
    try {
      options.logger?.warn?.(
        "dsh-dispatch-hub: a2a_call is registered but a2aPeers is empty — every call will fail until a peer is configured",
      );
    } catch {
      // logging must never break registration
    }
  }
  const dispose = tools.register(
    a2aCallDefinition({ config: options.config, logger: options.logger, io: options.io }),
  );
  if (typeof dispose !== "function") {
    throw new Error("the tool registry did not return a disposer for a2a_call");
  }
  return dispose;
}
