/**
 * dsh-dispatch-hub —— 会话事件外推（eventPush）。
 *
 * 1.0.0 新增：把宿主 `session/event` 总线上的关键会话事件 POST 给桥的
 * `POST /internal/event`（契约见 dsh-tools hub-compat E4）：
 *
 *   { event, sessionId, contextId, seq, at, data }
 *
 * 1.1.0 新增：内部记录每个会话最近一条 `assistant/message` 的纯 text 块（排除
 * reasoning），`turn/end` 的 `data` 直接附带本轮 `resultText` / `resultTurn`，
 * 桥不必再 poll status；没有可用正文时不加这两个字段（旧桥忽略新字段）。
 *
 * 只做「搬运」：不改宿主事件流、不做业务判定、不写桥任务账。
 *
 * 可靠性的边界（写明，别指望没做的部分）：
 *   - 发送异步非阻塞；失败进**有界**本地队列，指数退避重试；队列满丢最旧并记摘要日志；
 *   - 断网恢复后自动补发（队列里的旧事件会按退避继续重试）；
 *   - 队列**不持久化**：进程重启后未送出的事件会丢，但绝不会因此崩；
 *   - 幂等由本地 `sessionId:seq:event` 有界去重表 + 桥侧幂等键两侧共同保证；
 *     本地窗口有限（默认 1024 键），窗口之外的同键事件可能重发，桥侧仍会去重。
 *
 * @author 小鱼
 */

/** 默认地址：本机桥的会话事件接收端点（与 dsh-tools hub-compat E4 一致）。 */
export const DEFAULT_EVENT_PUSH_URL = "http://127.0.0.1:9902/internal/event";

/** 约定环境变量：`eventPush.token` 未配时从这里取，不得在代码里写死。 */
export const EVENT_PUSH_TOKEN_ENV = "DSH_EVENT_PUSH_TOKEN";

/** 至少覆盖的事件名；`step/end` 按需求书列为可选一并覆盖。 */
export const SUPPORTED_EVENT_TYPES = Object.freeze([
  "turn/end",
  "session/end-seed",
  "approval/asked",
  "approval/decided",
  "step/end",
]);

/** 有界本地队列上限（集中常量；options.maxQueue 供测试/嵌入方覆盖）。 */
export const MAX_EVENT_QUEUE = 128;
/** 本地幂等去重表的键上限（有界，淘汰最旧）。 */
export const MAX_DEDUP_KEYS = 1024;
/** 指数退避起点与上限。 */
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 30_000;
/** 单次 POST 的超时。 */
export const PUSH_TIMEOUT_MS = 5_000;
/** 单条结果正文的字符上限（超出截断并在末尾标注原长）。 */
export const DEFAULT_MAX_RESULT_CHARS = 32_768;
/** 会话正文缓冲的会话表上限（有界，超限淘汰最旧）。 */
export const DEFAULT_MAX_RESULT_SESSIONS = 256;
/** 截断标记（原 N 字符为截断前正文长度）。 */
export const TRUNCATED_SUFFIX = (originalChars) => "（已截断，原 " + String(originalChars) + " 字符）";

/**
 * 归一化 eventPush 配置段并回答「到底开没开」。
 *
 * 开关默认在配置了 url+token 时开；缺 url 或 token 时 effective=false
 * （调用方静默关闭并 warn 一次，不报错）。token 只来自配置或约定 env。
 *
 * @param raw - hub config 的 `eventPush` 段。
 * @param env - 环境变量表，默认 process.env。
 * @returns `{ configured, url, token, maxResultChars, maxResultSessions, effective, reason }`。
 */
export function resolveEventPushConfig(raw, env = process.env) {
  const value = raw !== null && typeof raw === "object" ? raw : {};
  const configured = value.enabled !== false;
  const url =
    value.url === void 0
      ? DEFAULT_EVENT_PUSH_URL
      : typeof value.url === "string"
        ? value.url.trim()
        : "";
  const fromConfig = typeof value.token === "string" ? value.token.trim() : "";
  const fromEnv = typeof env?.[EVENT_PUSH_TOKEN_ENV] === "string" ? env[EVENT_PUSH_TOKEN_ENV].trim() : "";
  const token = fromConfig !== "" ? fromConfig : fromEnv;
  const maxResultChars = positiveInt(value.maxResultChars, DEFAULT_MAX_RESULT_CHARS);
  const maxResultSessions = positiveInt(value.maxResultSessions, DEFAULT_MAX_RESULT_SESSIONS);
  const base = { configured, url, token, maxResultChars, maxResultSessions };
  if (!configured) return { ...base, effective: false, reason: "disabled" };
  if (url === "") return { ...base, effective: false, reason: "missing-url" };
  if (token === "") return { ...base, effective: false, reason: "missing-token" };
  return { ...base, effective: true, reason: null };
}

/** 构造一次事件的 payload；字段名与桥侧契约逐字一致。 */
export function buildPayload(session, event, result = null) {
  const type = typeof event?.type === "string" ? event.type : "";
  const sessionId = typeof session?.id === "string" ? session.id : "";
  const contextRaw = session?.contextId ?? session?.header?.contextId ?? event?.contextId;
  const contextId = typeof contextRaw === "string" && contextRaw.trim() !== "" ? contextRaw : null;
  const rawSeq = Number(event?.seq);
  const seq = Number.isFinite(rawSeq) ? Math.trunc(rawSeq) : -1;
  let at = null;
  if (Number.isFinite(Number(event?.time))) {
    try {
      at = new Date(Number(event.time)).toISOString();
    } catch {
      at = null;
    }
  }
  const data = event?.data !== null && typeof event?.data === "object" ? event.data : {};
  const withResult =
    type === "turn/end" && result !== null
      ? { ...data, resultText: result.text, resultTurn: result.turn }
      : data;
  return { event: type, sessionId, contextId, seq, at, data: withResult };
}

/** 从一条 `assistant/message` 事件里提取 (turn, step, seq) 与纯 text 块拼接。 */
function readAssistantResult(event) {
  const data = event?.data;
  if (data === null || typeof data !== "object") return null;
  const blocks = Array.isArray(data.message?.content) ? data.message.content : [];
  const text = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  const turn = Number(data.turn);
  const step = Number(data.step);
  const rawSeq = Number(event?.seq);
  return {
    turn: Number.isFinite(turn) ? Math.trunc(turn) : -1,
    step: Number.isFinite(step) ? Math.trunc(step) : -1,
    seq: Number.isFinite(rawSeq) ? Math.trunc(rawSeq) : -1,
    text,
  };
}

/** 同 turn 取 step 最大，跨 turn 取 turn 最大；同 (turn, step) 取 seq 最大。 */
function isNewerResult(next, prev) {
  if (prev === void 0) return true;
  if (next.turn !== prev.turn) return next.turn > prev.turn;
  if (next.step !== prev.step) return next.step > prev.step;
  return next.seq > prev.seq;
}

/** 超上限按字符截断；不切碎 UTF-16 代理对，末尾标注原长。 */
function truncateResultText(text, maxChars) {
  if (text.length <= maxChars) return text;
  let cut = maxChars;
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return text.slice(0, cut) + TRUNCATED_SUFFIX(text.length);
}

/**
 * 建一个事件外推器。
 *
 * @param options.config - hub config 的 `eventPush` 段。
 * @param options.logger - 告警接收者，默认 console。
 * @param options.env - 环境变量表，默认 process.env。
 * @param options.fetchImpl - 注入的 HTTP 实现，默认全局 fetch（测试用假 server / 假 fetch）。
 * @param options.maxQueue / maxDedup / backoffBaseMs / backoffMaxMs / timeoutMs —
 *   测试可注入；maxResultChars / maxResultSessions 默认取 config 归一化值。
 * @returns `{ enabled, observe, close, stats }`。
 */
export function createEventPush(options = {}) {
  const logger = options.logger ?? console;
  const settings = resolveEventPushConfig(options.config, options.env ?? process.env);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxQueue = positiveInt(options.maxQueue, MAX_EVENT_QUEUE);
  const maxDedup = positiveInt(options.maxDedup, MAX_DEDUP_KEYS);
  const backoffBaseMs = positiveNumber(options.backoffBaseMs, BACKOFF_BASE_MS);
  const backoffMaxMs = Math.max(backoffBaseMs, positiveNumber(options.backoffMaxMs, BACKOFF_MAX_MS));
  const timeoutMs = positiveNumber(options.timeoutMs, PUSH_TIMEOUT_MS);
  const maxResultChars = positiveInt(options.maxResultChars, settings.maxResultChars);
  const maxResultSessions = positiveInt(options.maxResultSessions, settings.maxResultSessions);

  const stats = {
    sent: 0,
    failed: 0,
    dropped: 0,
    duplicates: 0,
    ignored: 0,
    lastError: null,
    disabledReason: settings.effective ? null : settings.reason,
  };

  const warn = (message) => {
    try {
      logger?.warn?.("dsh-dispatch-hub: " + message);
    } catch {
      // 日志永远不能影响事件流
    }
  };

  if (!settings.effective) {
    if (settings.configured) {
      // 缺 url/token：静默关闭并 warn 一次，不报错（旧 profile 行为不变）。
      warn("eventPush is off (" + String(settings.reason) + "); set eventPush.url and eventPush.token (or " + EVENT_PUSH_TOKEN_ENV + ") to enable");
    }
    return {
      enabled: false,
      observe() {
        return false;
      },
      close() {},
      stats() {
        return { ...stats, buffered: 0 };
      },
    };
  }

  let closed = false;
  /** 待发事件队列；有界，满了丢最旧。in-flight 的那条单独持有以示区分。 */
  const queue = [];
  /** 本地幂等表：key -> true（插入序，超上限淘汰最旧）。 */
  const seen = new Map();
  /** 每个会话最近胜出的一条 assistant 正文（有界，超上限淘汰最旧；turn/end 后释放）。 */
  const results = new Map();
  let pumping = false;
  let retryTimer = null;
  /** 正在发送 / 等待重试的那一条；失败时留在这里等退避，不丢回队列。 */
  let inflight = null;
  /** 当前 in-flight 请求的 abort 控制器；close() 时显式中断连接。 */
  let inflightAbort = null;

  function remember(key) {
    if (seen.has(key)) {
      stats.duplicates += 1;
      return false;
    }
    seen.set(key, true);
    if (seen.size > maxDedup) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
    return true;
  }

  function clearRetry() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry(delay) {
    if (closed || retryTimer !== null) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void pump();
    }, delay);
    if (typeof retryTimer.unref === "function") retryTimer.unref();
  }

  async function sendOnce(item) {
    if (typeof fetchImpl !== "function") {
      stats.lastError = "fetch is not available";
      return false;
    }
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer " + settings.token,
    };
    const controller = new AbortController();
    inflightAbort = controller;
    try {
      const response = await fetchImpl(settings.url, {
        method: "POST",
        headers,
        body: JSON.stringify(item.payload),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
      const status = Number(response?.status);
      const ok = response?.ok === true || (status >= 200 && status < 300);
      if (!ok) {
        stats.lastError = "HTTP " + (Number.isFinite(status) ? status : "unknown");
        return false;
      }
      return true;
    } catch (error) {
      stats.lastError = String((error && error.message) || error);
      return false;
    } finally {
      if (inflightAbort === controller) inflightAbort = null;
    }
  }

  async function pump() {
    if (pumping || closed) return;
    pumping = true;
    try {
      while (!closed) {
        if (inflight === null) {
          if (queue.length === 0) break;
          inflight = queue.shift();
        }
        const item = inflight;
        const ok = await sendOnce(item);
        if (closed) break;
        if (ok) {
          inflight = null;
          stats.sent += 1;
          item.attempts = 0;
          // 成功腾出位置：若之前因为失败而等待，现在继续发后面的。
          continue;
        }
        item.attempts += 1;
        stats.failed += 1;
        const delay = Math.min(backoffBaseMs * 2 ** (item.attempts - 1), backoffMaxMs);
        scheduleRetry(delay);
        break;
      }
    } finally {
      pumping = false;
    }
  }

  function pendingCount() {
    return queue.length + (inflight === null ? 0 : 1);
  }

  function enqueue(item) {
    if (closed) return;
    if (pendingCount() >= maxQueue) {
      const dropped = queue.length > 0 ? queue.shift() : null;
      stats.dropped += 1;
      if (dropped !== null) {
        warn(
          "eventPush queue full (" + maxQueue + "); dropped oldest event=" +
            String(dropped.payload.event) +
            " sessionId=" + String(dropped.payload.sessionId) +
            " seq=" + String(dropped.payload.seq),
        );
      } else {
        // 只有 in-flight 一条时无法安全丢弃它（正在等结果），只能丢弃新来的事件。
        stats.ignored += 1;
        return;
      }
    }
    queue.push(item);
    if (retryTimer === null && !pumping) void pump();
  }

  return {
    enabled: true,
    /**
     * 处理一条宿主会话事件。非覆盖事件名直接忽略（不崩、不发送）。
     * `assistant/message` 只进本地正文缓冲（不外推），按 (turn, step) 取最大。
     *
     * @returns true 表示这份事件被接受并进入发送/队列路径；重复键或忽略返回 false。
     */
    observe(session, event) {
      if (closed) return false;
      const type = typeof event?.type === "string" ? event.type : "";
      if (type === "assistant/message") {
        const record = readAssistantResult(event);
        if (record === null) return false;
        const sessionId = typeof session?.id === "string" ? session.id : "";
        if (!isNewerResult(record, results.get(sessionId))) return false;
        results.delete(sessionId);
        results.set(sessionId, {
          turn: record.turn,
          step: record.step,
          seq: record.seq,
          text: truncateResultText(record.text, maxResultChars),
        });
        while (results.size > maxResultSessions) {
          results.delete(results.keys().next().value);
        }
        return false;
      }
      if (!SUPPORTED_EVENT_TYPES.includes(type)) {
        stats.ignored += 1;
        return false;
      }
      const payload = buildPayload(session, event);
      if (type === "turn/end") {
        // turn/end 自带正文后即释放该会话缓冲（缓冲有界，不需要等淘汰）。
        const stored = results.get(payload.sessionId);
        results.delete(payload.sessionId);
        if (stored !== void 0 && stored.text !== "") {
          payload.data = { ...payload.data, resultText: stored.text, resultTurn: stored.turn };
        }
      }
      const key = payload.sessionId + ":" + payload.seq + ":" + payload.event;
      if (!remember(key)) return false;
      enqueue({ payload, key, attempts: 0 });
      return true;
    },
    close() {
      closed = true;
      clearRetry();
      if (inflightAbort !== null) inflightAbort.abort();
      queue.length = 0;
      inflight = null;
      seen.clear();
      results.clear();
    },
    stats() {
      return { ...stats, queued: queue.length + (inflight === null ? 0 : 1), buffered: results.size };
    },
  };
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function positiveNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}
