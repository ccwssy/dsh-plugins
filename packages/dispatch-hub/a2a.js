/**
 * dsh-dispatch-hub — A2A v1.0 JSON-RPC server surface.
 *
 * Mounted inside the LIVE dsh web process under a2aPrefix (default /a2a),
 * next to the plugin's existing /x routes:
 *
 *   POST /a2a                                  JSON-RPC 2.0 entry point
 *   GET  /a2a/.well-known/agent-card.json      A2A agent card
 *   GET  /a2a/health                           self-check
 *
 * Methods: message/send, message/stream, tasks/get, tasks/cancel,
 * tasks/resubscribe, tasks/pushNotificationConfig/set|get.
 *
 * Two rules shape the whole file:
 *
 * 1. No re-implementation. Session liveness, history paging, workspace
 *    registration and permission presets already exist in index.js; they are
 *    injected through mountA2A({ deps }) instead of being copied here.
 * 2. Every wait is baseline-relative. readHistory() returns the session's
 *    WHOLE event stream, so a second turn still sees the previous turn's
 *    turn/end. Every submission therefore records mark = maxTurn first and
 *    only accepts events with turn > mark (see resolveTurn).
 *
 * @author 小鱼
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { normalizePrefix } from "./security-gates.js";

// 0.9.3：错误码与记录解析（./lib/a2a-records.js）、context 表
// （./lib/a2a-context.js）、Agent Card 与任务快照（./lib/a2a-card.js）搬出了本
// 文件。导入路径仍是 ./a2a.js —— 这里 re-export，外部契约不变。
// 注意「先 import 再 export」：本文件内部要直接调用 resolveTurn / taskSnapshot。
import {
  A2AError,
  ERROR_INVALID_PARAMS,
  ERROR_INVALID_REQUEST,
  ERROR_METHOD_NOT_FOUND,
  ERROR_TASK_NOT_FOUND,
  TASK_STATE_CANCELED,
  TASK_STATE_COMPLETED,
  TASK_STATE_FAILED,
  TASK_STATE_WORKING,
  assistantText,
  jsonRpcError,
  jsonRpcResult,
  makeTaskId,
  mapStatus,
  maxTurn,
  messageText,
  methodNotFound,
  missingParam,
  normalizeRecord,
  requireParam,
  resolveTurn,
  rpcError,
} from "./lib/a2a-records.js";
import {
  contextFilePath,
  createContextStore,
  readContextTable,
  stickyCwd,
  writeContextTable,
} from "./lib/a2a-context.js";
import { buildAgentCard, describePrompt, taskSnapshot } from "./lib/a2a-card.js";
import { createSessionResolver } from "./lib/a2a-session.js";
import { createPoller } from "./lib/a2a-poll.js";

export {
  A2AError,
  ERROR_INVALID_PARAMS,
  ERROR_INVALID_REQUEST,
  ERROR_METHOD_NOT_FOUND,
  ERROR_TASK_NOT_FOUND,
  TASK_STATE_CANCELED,
  TASK_STATE_COMPLETED,
  TASK_STATE_FAILED,
  TASK_STATE_WORKING,
  assistantText,
  jsonRpcError,
  jsonRpcResult,
  makeTaskId,
  mapStatus,
  maxTurn,
  messageText,
  methodNotFound,
  missingParam,
  normalizeRecord,
  requireParam,
  resolveTurn,
  rpcError,
};
export { contextFilePath, createContextStore, readContextTable, stickyCwd, writeContextTable };
export { buildAgentCard, describePrompt, taskSnapshot };
/**
 * How many records one history read asks for.
 *
 * 120 was too small in practice: a session with tool calls produces many
 * records per turn (each request/header, step/start, step/end, inbox splice),
 * so turn N's `turn/end` can sit past a 120-record tail and the poll then
 * loops forever on a turn that already finished. 400 leaves room for a
 * tool-heavy turn without making the read expensive.
 */
const HISTORY_PAGE = 400;

/** Give up (rather than hang) when a push-notification receiver is slow. */
const PUSH_TIMEOUT_MS = 10_000;

/**
 * How many consecutive history-read failures end the wait.
 *
 * Three at the default 1500 ms poll is ~4.5 s — long enough to ride out one
 * slow read, short enough that a permanently broken transport (401, wrong
 * endpoint, dead session) fails the task in seconds instead of holding the
 * caller for the full `maxWaitMs`.
 */
const MAX_READ_FAILURES = 3;

/** Plugin version, read from this package's own manifest (never hard-coded). */
let cachedVersion;
export function pluginVersion() {
  if (cachedVersion !== void 0) return cachedVersion;
  try {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    cachedVersion = typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    cachedVersion = "0.0.0";
  }
  return cachedVersion;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Config values may be plain strings or getters (live host state). */
function resolve(value, fallback) {
  const resolved = typeof value === "function" ? value() : value;
  return resolved === void 0 || resolved === null || resolved === "" ? fallback : resolved;
}

/** Numeric config knob: absent or unparseable values fall back to the default. */
function positiveNumber(value, fallback) {
  return Number(value ?? fallback) || fallback;
}

/**
 * Mount the A2A surface on the host web server.
 *
 * @param options.prefix   URL prefix, defaults to /a2a.
 * @param options.register Receives one {kind, path, handler} route object;
 *   index.js passes its own ctx.effect(() => ctx.webServer.register(...)).
 * @param options.deps     Capabilities owned by index.js — rpc, readHistory,
 *   liveSession, ensureWorkspace, attachSession, setSessionPermission,
 *   isLoopbackHost, readBody, sendJson, pollIntervalMs, maxBodyBytes,
 *   defaultPermission, cwd, port, protocol.
 * @param options.logger   Sink for warnings; defaults to console.
 * @returns {prefix, taskCount, contextCount} for the health route.
 */
export function mountA2A(options = {}) {
  const prefix = normalizePrefix(options.prefix);
  const deps = options.deps ?? {};
  const logger = options.logger ?? console;
  const register = options.register;
  if (typeof register !== "function") {
    throw new Error("mountA2A needs a register(route) function");
  }
  const required = [
    "rpc",
    "readHistory",
    "liveSession",
    "ensureWorkspace",
    "attachSession",
    "setSessionPermission",
    "isLoopbackHost",
    "readBody",
    "sendJson",
  ];
  // Report the FIRST missing capability, in declaration order: that is the one
  // a caller has to add before the next run can get past this check.
  const missing = required.find((capability) => typeof deps[capability] !== "function");
  if (missing !== void 0) {
    throw new Error("mountA2A is missing the '" + missing + "' capability");
  }

  const pollIntervalMs = positiveNumber(deps.pollIntervalMs, 1500);
  const maxBodyBytes = positiveNumber(deps.maxBodyBytes, 1_048_576);
  const maxWaitMs = positiveNumber(deps.maxWaitMs, 1_700_000);
  const defaultPermission = String(deps.defaultPermission ?? "");
  /**
   * Deployment-wide agent preset for A2A sessions (config `a2aAgentPreset`).
   *
   * Empty keeps the surface's historical behaviour: `session.create` gets no
   * preset field, and the harness applies its own registry default. A value
   * makes every new A2A session run that preset unless the caller overrides it
   * per message.
   */
  const defaultAgentPreset = String(deps.agentPreset ?? "").trim();
  const fallbackCwd = typeof deps.cwd === "function" ? deps.cwd : () => process.cwd();
  const warn = (message) => {
    try {
      logger.warn("dsh-dispatch-hub a2a: " + message);
    } catch {
      // logging must never break a request
    }
  };

  const contexts = createContextStore({ file: options.contextFile, io: options.io });
  /** taskId -> task record (state, text, sessionId, contextId). */
  const tasks = new Map();
  /** taskId -> push notification config. */
  const pushConfigs = new Map();
  /** sessionId -> tail of a promise chain; one turn per session at a time. */
  const sessionQueues = new Map();

  /**
   * Serialize submissions that land on the same session.
   *
   * Two concurrent prompts on one session would both read the same mark and
   * both match the same turn/end, so one caller would get the other's answer.
   * Different sessions still run in parallel.
   */
  function withSessionLock(sessionId, run) {
    const previous = sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(run, run);
    sessionQueues.set(
      sessionId,
      next.then(
        () => {},
        () => {},
      ),
    );
    return next;
  }

  const now = () => new Date().toISOString();

  function remember(task) {
    tasks.set(task.id, task);
    return task;
  }

  function updateTask(task, patch) {
    Object.assign(task, patch, { updatedAt: now() });
    return task;
  }

  // 续轮判定/新建/基线 turn 搬到了 ./lib/a2a-session.js；轮询与推送通知搬到
  // ./lib/a2a-poll.js。两者都只依赖 deps 与 mountA2A 自己的表，函数体未改。
  const sessionResolver = createSessionResolver({
    contexts,
    deps,
    fallbackCwd,
    historyPage: HISTORY_PAGE,
    warn,
  });
  const resolveSession = sessionResolver.resolveSession;
  const baselineTurn = sessionResolver.baselineTurn;
  const poller = createPoller({ deps, historyPage: HISTORY_PAGE, maxWaitMs, pollIntervalMs, pushConfigs, warn });
  const waitForTurn = poller.waitForTurn;
  const notifyPush = poller.notifyPush;
  /**
   * Preset id grammar.
   *
   * A preset id names a directory the declaring plugin registered, so it is a
   * plain slug: lowercase letters, digits, dot, dash, underscore. Anything else
   * is a client mistake and is rejected here rather than forwarded to
   * `session.create`, where an unknown id fails with a message that says nothing
   * about which field the caller got wrong.
   */
  const PRESET_FIELD = /^[A-Za-z0-9._-]{1,64}$/;

  /**
   * Resolve which agent preset a submission asks for.
   *
   * Three sources, most specific first:
   *
   * 1. `params.agentPreset` — a plain JSON-RPC field, the natural place for a
   *    caller that already speaks this surface.
   * 2. `message.metadata.agentPreset` — the A2A-native place: a message may carry
   *    metadata, and A2A clients drive that field without knowing this server's
   *    own params.
   * 3. `deps.agentPreset` — the deployment-wide default (config
   *    `a2aAgentPreset`). Empty means "let the harness pick", which is exactly
   *    what the surface did before this field existed.
   *
   * `""` is a deliberate value at every level: it clears the deployment default
   * for one submission so that caller gets the harness's own default preset.
   * @param params JSON-RPC params of the submission.
   * @param metadata the message's metadata object (already validated as an object).
   * @param fallback the deployment-wide preset, possibly empty.
   * @returns the preset id to create with, or "" for the harness default.
   * @throws {A2AError} when a requested value is not a valid preset id.
   */
  function resolveAgentPreset(params, metadata, fallback) {
    const candidates = [params.agentPreset, metadata.agentPreset];
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null) continue;
      if (typeof candidate !== "string") {
        throw new A2AError(ERROR_INVALID_PARAMS, "agentPreset must be a string");
      }
      const value = candidate.trim();
      if (value === "") return "";
      if (!PRESET_FIELD.test(value)) {
        throw new A2AError(
          ERROR_INVALID_PARAMS,
          "agentPreset '" + value + "' is not a valid preset id",
        );
      }
      return value;
    }
    return typeof fallback === "string" ? fallback.trim() : "";
  }

  /** The contextId a request continues: message wins over params, else a new one. */
  function resolveContextId(message, params) {
    if (typeof message.contextId === "string" && message.contextId !== "") return message.contextId;
    if (typeof params.contextId === "string" && params.contextId !== "") return params.contextId;
    return "ctx-" + randomUUID().replace(/-/g, "");
  }

  /**
   * Normalize one message/send (or stream) request.
   *
   * Everything that can be malformed is settled here, before the task record
   * exists — otherwise a bad value would leave a task in WORKING that never runs.
   */
  function readSubmitParams(params) {
    const message = params.message;
    if (message === null || typeof message !== "object") throw missingParam("message");
    const text = messageText(message);
    if (text === "") throw new A2AError(ERROR_INVALID_PARAMS, "empty message text");
    const metadata = message.metadata && typeof message.metadata === "object" ? message.metadata : {};
    const requestedCwd = String(params.cwd ?? metadata.cwd ?? "").trim();
    return {
      agentPreset: resolveAgentPreset(params, metadata, defaultAgentPreset),
      contextId: resolveContextId(message, params),
      permission: String(deps.permission ?? defaultPermission),
      requestedCwd,
      text,
    };
  }

  /**
   * Submit one A2A message and wait for the turn that answers it.
   * Shared by message/send, message/stream and tasks/resubscribe.
   */
  async function submit(params) {
    const input = readSubmitParams(params);
    const text = input.text;
    const task = startTask(input);

    const resolved = await resolveSession({
      contextId: input.contextId,
      cwd: input.requestedCwd,
      permission: input.permission,
      agentPreset: input.agentPreset,
    });
    task.sessionId = resolved.sessionId;
    task.cwd = resolved.cwd;
    task.agentPreset = resolved.agentPreset;

    return withSessionLock(resolved.sessionId, async () => {
      const mark = await baselineTurn(resolved.sessionId);
      logSend(task, input.contextId, resolved, mark, text);
      await promptSession(resolved.sessionId, params, text);
      const outcome = await waitForTurn(resolved.sessionId, mark);
      updateTask(task, {
        state: mapStatus(outcome.reasonKind),
        text: outcome.text,
        reasonKind: outcome.reasonKind,
        turn: outcome.turn,
        // 带上失败原因：读历史失败与「turn 真的没结束」在外部看起来一样，
        // 只有把 error 透出去才分得清是传输坏了还是任务卡了。
        error: outcome.error === void 0 ? null : outcome.error,
      });
      void notifyPush(task);
      return { task, outcome, mark, session: resolved };
    });
  }

  /** Create the task record in WORKING state, before the turn exists. */
  function startTask(input) {
    return remember({
      id: makeTaskId(),
      contextId: input.contextId,
      sessionId: null,
      state: TASK_STATE_WORKING,
      text: "",
      createdAt: now(),
      updatedAt: now(),
      // The preset this submission asked for, kept on the task so tasks/get can
      // answer "which one did I get" without re-reading the session log.
      requestedAgentPreset: input.agentPreset,
      agentPreset: "",
    });
  }

  /** One log line per submission: ids, baseline and a digest — never the text. */
  function logSend(task, contextId, resolved, mark, text) {
    if (typeof logger.log !== "function") return;
    logger.log(
      "dsh-dispatch-hub a2a: send task=" +
        task.id +
        " context=" +
        contextId +
        " session=" +
        resolved.sessionId +
        " mark=" +
        mark +
        " reused=" +
        resolved.reused +
        " " +
        describePrompt(text),
    );
  }

  /** The session.prompt call that starts the turn this task waits for. */
  async function promptSession(sessionId, params, text) {
    await deps.rpc("session.prompt", {
      requestId: randomUUID(),
      sessionId,
      mode: params.mode === "steer" ? "steer" : "queue",
      content: [{ type: "text", text }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  /** Build the JSON-RPC result for a finished task. */
  function taskResult(task, session) {
    const snapshot = taskSnapshot(task);
    if (session && session.fallback !== null && session.fallback !== void 0) {
      snapshot.replyToSession = session.fallback;
    }
    return snapshot;
  }

  /** Stream one turn's events as SSE, then close with stream/end. */
  async function streamTurn(res, payload, fromSeq) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write("retry: 2000\n\n");
    const seen = new Set();
    const send = (frame) => {
      if (res.writableEnded) return false;
      const seq = Number(frame.seq ?? -1);
      if (seq >= 0 && seen.has(seq)) return true;
      if (seq >= 0) seen.add(seq);
      res.write("data: " + JSON.stringify(frame) + "\n\n");
      return true;
    };
    const { task, outcome, mark, session } = payload;
    try {
      for (const record of outcome.events || []) {
        const event = normalizeRecord(record);
        if (!(event.turn > mark)) continue;
        if (fromSeq !== void 0 && event.seq <= fromSeq) continue;
        send({ type: event.type, seq: event.seq, turn: event.turn, step: event.step, data: event.data });
      }
      send({ type: "task", seq: outcome.endSeq === null ? -1 : outcome.endSeq, data: taskResult(task, session) });
      res.write(
        "data: " + JSON.stringify({ type: "stream/end", taskId: task.id, state: task.state }) + "\n\n",
      );
    } catch (error) {
      warn("stream for " + task.id + " failed: " + String((error && error.message) || error));
    } finally {
      res.end();
    }
  }

  /** One message/send: run the turn and answer with the finished task. */
  async function dispatchSend(args) {
    const { task, session } = await submit(args);
    return taskResult(task, session);
  }

  /** One tasks/get. */
  function dispatchGet(args) {
    const id = String(requireParam(args, "id"));
    const task = tasks.get(id);
    if (task === void 0) throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + id);
    return taskSnapshot(task);
  }

  /** One tasks/cancel. */
  async function dispatchCancel(args) {
    const id = String(requireParam(args, "id"));
    const task = tasks.get(id);
    if (task === void 0 || task.sessionId === null) {
      throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + id);
    }
    try {
      await deps.rpc("session.cancel", { sessionId: task.sessionId });
    } catch (error) {
      const message = String((error && error.message) || error);
      // A session that is no longer loaded is a "not found", not a retry.
      throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + id + " (" + message + ")");
    }
    updateTask(task, { state: TASK_STATE_CANCELED });
    void notifyPush(task);
    return { id: task.id, state: TASK_STATE_CANCELED };
  }

  /** One tasks/pushNotificationConfig/set. */
  function dispatchPushSet(args) {
    const taskId = String(requireParam(args, "taskId"));
    const config = requireParam(args, "pushNotificationConfig");
    if (config === null || typeof config !== "object") throw missingParam("pushNotificationConfig");
    const url = String(requireParam(config, "url"));
    try {
      new URL(url);
    } catch {
      throw new A2AError(ERROR_INVALID_PARAMS, 'invalid "pushNotificationConfig.url": ' + url);
    }
    if (!tasks.has(taskId)) throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + taskId);
    const stored = { url, ...(typeof config.token === "string" ? { token: config.token } : {}) };
    pushConfigs.set(taskId, stored);
    return { taskId, pushNotificationConfig: stored };
  }

  /** One tasks/pushNotificationConfig/get. */
  function dispatchPushGet(args) {
    const taskId = String(requireParam(args, "taskId"));
    if (!tasks.has(taskId)) throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + taskId);
    const stored = pushConfigs.get(taskId);
    if (stored === void 0) {
      throw new A2AError(ERROR_TASK_NOT_FOUND, "push notification config not found: " + taskId);
    }
    return { taskId, pushNotificationConfig: stored };
  }

  /**
   * One JSON-RPC method call. Throws A2AError for protocol failures.
   *
   * The switch only routes: every method body lives in its own dispatchX(), so
   * the method-name strings and their validation order stay exactly as they were.
   */
  async function dispatch(method, params) {
    const args = params === null || typeof params !== "object" ? {} : params;
    switch (method) {
      case "message/send":
        return dispatchSend(args);
      case "tasks/get":
        return dispatchGet(args);
      case "tasks/cancel":
        return dispatchCancel(args);
      case "tasks/pushNotificationConfig/set":
        return dispatchPushSet(args);
      case "tasks/pushNotificationConfig/get":
        return dispatchPushGet(args);
      default:
        throw methodNotFound(method);
    }
  }

  /** Replay a finished submission as SSE, filtered by the same baseline. */
  async function streamFinished(res, payload, fromSeq) {
    const history = await deps.readHistory(payload.session.sessionId, HISTORY_PAGE);
    await streamTurn(
      res,
      { ...payload, outcome: { ...payload.outcome, events: history.events || [] } },
      fromSeq,
    );
  }

  /**
   * Read one JSON-RPC request body.
   *
   * Returns undefined when the request was already answered: an unreadable body
   * and a batch array both get a -32600 envelope at HTTP 200, which is what the
   * A2A surface has always done (a bad request must not look like a 500).
   */
  async function readRpcRequest(req, res) {
    let body;
    try {
      body = await deps.readBody(req, maxBodyBytes);
    } catch (error) {
      deps.sendJson(
        res,
        200,
        jsonRpcError(null, ERROR_INVALID_REQUEST, "invalid JSON body: " + String((error && error.message) || error)),
      );
      return void 0;
    }
    if (Array.isArray(body)) {
      deps.sendJson(res, 200, jsonRpcError(null, ERROR_INVALID_REQUEST, "batch requests are not supported"));
      return void 0;
    }
    return body;
  }

  /** tasks/resubscribe: replay a stored task from the caller's last event id. */
  async function resubscribe(req, res, args) {
    const taskId = String(requireParam(args, "id"));
    const task = tasks.get(taskId);
    if (task === void 0 || task.sessionId === null) {
      throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + taskId);
    }
    const headerEventId = req.headers["last-event-id"];
    const rawFrom = args.lastEventId ?? headerEventId ?? 0;
    const fromSeq = Number(rawFrom);
    await streamFinished(
      res,
      {
        task,
        session: { sessionId: task.sessionId, fallback: null },
        mark: Math.max(0, Number(task.turn ?? 1) - 1),
        outcome: { events: [], endSeq: null },
      },
      Number.isFinite(fromSeq) ? fromSeq : 0,
    );
  }

  /**
   * Streaming methods own the socket, so they are answered before dispatch.
   * Their failures still come back as a JSON-RPC envelope on the open stream.
   */
  async function answerStreaming(req, res, id, method, args) {
    try {
      if (method === "message/stream") {
        const payload = await submit(args);
        await streamFinished(res, payload, void 0);
        return;
      }
      await resubscribe(req, res, args);
    } catch (error) {
      const code = error instanceof A2AError ? error.code : -32603;
      deps.sendJson(res, 200, jsonRpcError(id, code, String((error && error.message) || error)));
    }
  }

  /** The four fields one JSON-RPC body contributes, with this surface's defaults. */
  function readRpcEnvelope(body) {
    const method = body && typeof body.method === "string" ? body.method : "";
    const params = body.params === void 0 ? {} : body.params;
    const args = params === null || typeof params !== "object" ? {} : params;
    const id = body && body.id !== void 0 ? body.id : null;
    return { args, id, method, params };
  }

  async function handleRpc(req, res) {
    const body = await readRpcRequest(req, res);
    if (body === void 0) return;
    const { args, id, method, params } = readRpcEnvelope(body);
    if (method === "") {
      deps.sendJson(res, 200, jsonRpcError(id, ERROR_INVALID_REQUEST, 'missing "method"'));
      return;
    }

    if (method === "message/stream" || method === "tasks/resubscribe") {
      await answerStreaming(req, res, id, method, args);
      return;
    }

    try {
      const result = await dispatch(method, params);
      deps.sendJson(res, 200, jsonRpcResult(id, result));
    } catch (error) {
      const code = error instanceof A2AError ? error.code : -32603;
      deps.sendJson(res, 200, jsonRpcError(id, code, String((error && error.message) || error)));
    }
  }

  /** GET /health on the A2A prefix. */
  function answerHealth(res) {
    deps.sendJson(res, 200, {
      ok: true,
      plugin: "dsh-dispatch-hub",
      prefix,
      sessions: contexts.size(),
      baseline: true,
      tasks: tasks.size,
      version: pluginVersion(),
    });
  }

  /** GET /.well-known/agent-card.json on the A2A prefix. */
  function answerAgentCard(req, res) {
    // Both come from the live web server: the port is whatever the host
    // actually listens on (it is OS-assigned in the Desktop build), so it
    // is read per request rather than captured at mount time.
    const protocol = resolve(deps.protocol, "http:");
    const host = req.headers.host || "127.0.0.1:" + String(resolve(deps.port, ""));
    deps.sendJson(res, 200, buildAgentCard({ url: protocol + "//" + host + prefix, version: pluginVersion() }));
  }

  /** Answer one A2A-prefixed route; false means "no such route". */
  async function answerRoute(req, res, rest) {
    if (req.method === "GET" && rest === "/health") {
      answerHealth(res);
      return true;
    }
    if (req.method === "GET" && rest === "/.well-known/agent-card.json") {
      answerAgentCard(req, res);
      return true;
    }
    if (req.method === "POST" && (rest === "" || rest === "/")) {
      await handleRpc(req, res);
      return true;
    }
    return false;
  }

  const handler = async (req, res) => {
    try {
      if (!deps.isLoopbackHost(req.headers.host)) {
        deps.sendJson(res, 403, { ok: false, error: "forbidden" });
        return;
      }
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;
      if (path !== prefix && !path.startsWith(prefix + "/")) {
        deps.sendJson(res, 404, { ok: false, error: "not found" });
        return;
      }
      const rest = path.slice(prefix.length);
      if (await answerRoute(req, res, rest)) return;

      deps.sendJson(res, 404, { ok: false, error: "not found" });
    } catch (error) {
      warn("unhandled error on " + req.url + ": " + String((error && error.message) || error));
      try {
        if (!res.headersSent) {
          deps.sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
        } else if (!res.writableEnded) {
          res.end();
        }
      } catch {
        // the socket is already gone
      }
    }
  };

  const dispose = register({ kind: "prefix", path: prefix, handler });

  return {
    prefix,
    /** Whatever the host's register() returned, so ctx.effect can undo the route. */
    dispose,
    get taskCount() {
      return tasks.size;
    },
    get contextCount() {
      return contexts.size();
    },
  };
}
