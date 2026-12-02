/**
 * dsh-web-submit — A2A v1.0 JSON-RPC server surface.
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
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** JSON-RPC / A2A error codes used by this surface. */
export const ERROR_METHOD_NOT_FOUND = -32601;
export const ERROR_INVALID_PARAMS = -32602;
export const ERROR_INVALID_REQUEST = -32600;
export const ERROR_TASK_NOT_FOUND = -32001;

/** A2A v1.0 task states, spelled the way the protocol spells them. */
export const TASK_STATE_WORKING = "TASK_STATE_WORKING";
export const TASK_STATE_COMPLETED = "TASK_STATE_COMPLETED";
export const TASK_STATE_CANCELED = "TASK_STATE_CANCELED";
export const TASK_STATE_FAILED = "TASK_STATE_FAILED";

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

/**
 * A JSON-RPC level failure raised inside a method handler. The HTTP layer
 * turns it into an "error" member instead of a 500, so a bad request never
 * takes the process down.
 */
export class A2AError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "A2AError";
    this.code = code;
  }
}

/** makeTaskId() shape: "task-" + 32 hex chars (dashes stripped from a UUID). */
export function makeTaskId() {
  return "task-" + randomUUID().replace(/-/g, "");
}

/**
 * Internal turn/end reason -> A2A task state.
 *
 * Only the exact string "completed" counts as success. Everything else —
 * including kinds this machine has never observed — maps to FAILED, so an
 * unknown cancellation/failure kind is never reported as a finished task.
 */
export function mapStatus(reasonKind) {
  return String(reasonKind ?? "") === "completed" ? TASK_STATE_COMPLETED : TASK_STATE_FAILED;
}

/** Build the "error" member of a JSON-RPC response. */
export function rpcError(code, message) {
  return { code, message };
}

/** Full JSON-RPC success envelope. */
export function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id: id === void 0 ? null : id, result };
}

/** Full JSON-RPC failure envelope. */
export function jsonRpcError(id, code, message) {
  return {
    jsonrpc: "2.0",
    id: id === void 0 ? null : id,
    error: rpcError(code, message),
  };
}

/** -32601 for an unsupported method; the message carries the method name. */
export function methodNotFound(method) {
  return new A2AError(ERROR_METHOD_NOT_FOUND, "method not found: " + String(method));
}

/** -32602 for an absent required param; the message carries the field name. */
export function missingParam(field) {
  return new A2AError(ERROR_INVALID_PARAMS, 'missing "' + String(field) + '"');
}

/** Read a required param, or throw the matching -32602. */
export function requireParam(params, field) {
  const value = params === null || typeof params !== "object" ? void 0 : params[field];
  if (value === void 0 || value === null || value === "") throw missingParam(field);
  return value;
}

/**
 * A record can arrive bare ({type,...}) or wrapped by the pager
 * ({event:{type,...}}). Flatten it once so every consumer sees one shape.
 */
export function normalizeRecord(record) {
  const event = record && typeof record === "object" && record.event ? record.event : record;
  if (event === null || typeof event !== "object") {
    return { type: "", seq: -1, turn: 0, step: 0, data: {} };
  }
  const data = event.data && typeof event.data === "object" ? event.data : {};
  const turn = Number(event.turn ?? data.turn ?? 0);
  const step = Number(event.step ?? data.step ?? 0);
  return {
    type: typeof event.type === "string" ? event.type : "",
    seq: Number(event.seq ?? -1),
    turn: Number.isFinite(turn) ? turn : 0,
    step: Number.isFinite(step) ? step : 0,
    data,
  };
}

/**
 * Visible answer text of one assistant message.
 *
 * Only text parts count: an assistant message also carries reasoning parts,
 * and returning those would hand the caller the model's scratchpad instead of
 * its answer.
 */
export function assistantText(event) {
  const data = event && typeof event.data === "object" ? event.data : {};
  const message = data.message && typeof data.message === "object" ? data.message : void 0;
  const content = message !== void 0 ? message.content : data.content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (part === null || typeof part !== "object") continue;
      const isText = part.type === "text" || part.kind === "text";
      if (isText && typeof part.text === "string") parts.push(part.text);
    }
    if (parts.length > 0) return parts.join("");
  }
  if (typeof data.text === "string") return data.text;
  if (event && typeof event.text === "string") return event.text;
  return "";
}

/** Highest turn number present in a record list (0 when the log is empty). */
export function maxTurn(records) {
  let highest = 0;
  for (const record of records || []) {
    const event = normalizeRecord(record);
    if (event.turn > highest) highest = event.turn;
  }
  return highest;
}

/**
 * Pick THIS submission's outcome out of the session's whole event stream.
 *
 * "mark" is the highest turn that already existed before the prompt was sent.
 * Anything at or below it belongs to an earlier submission and is ignored —
 * that is what keeps a second turn from replaying the first turn's answer.
 *
 * Among the answers of the ending turn the highest "step" wins, with "seq" as
 * the tie-break. Highest step (not "last in the array") is deliberate: the
 * pager order is not guaranteed, and a later assistant message can be a
 * scratchpad rather than the answer.
 *
 * @returns {{done: boolean, turn: number|null, step: number|null,
 *            text: string, reasonKind: string|null, endSeq: number|null}}
 */
export function resolveTurn(records, mark) {
  const base = Number.isFinite(Number(mark)) ? Number(mark) : 0;
  const events = (records || []).map(normalizeRecord);

  let ended = null;
  for (const event of events) {
    if (event.type !== "turn/end") continue;
    if (!(event.turn > base)) continue;
    // Several turns can end while we poll; the oldest one past the mark is
    // the one this submission started.
    if (ended === null || event.turn < ended.turn) ended = event;
  }
  if (ended === null) {
    return { done: false, turn: null, step: null, text: "", reasonKind: null, endSeq: null };
  }

  let winner = null;
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    if (event.turn !== ended.turn) continue;
    if (winner === null) {
      winner = event;
      continue;
    }
    if (event.step > winner.step) winner = event;
    else if (event.step === winner.step && event.seq > winner.seq) winner = event;
  }

  const reason = ended.data && ended.data.reason ? ended.data.reason : {};
  return {
    done: true,
    turn: ended.turn,
    step: winner === null ? null : winner.step,
    text: winner === null ? "" : assistantText(winner),
    reasonKind: typeof reason.kind === "string" ? reason.kind : null,
    endSeq: ended.seq,
  };
}

/** Join the text parts an A2A message.parts array carries. */
export function messageText(message) {
  const parts = message && Array.isArray(message.parts) ? message.parts : [];
  const texts = [];
  for (const part of parts) {
    if (part === null || typeof part !== "object") continue;
    if (typeof part.text === "string") texts.push(part.text);
  }
  return texts.join("").trim();
}

/** ~/.dsh/a2a-contexts.json — resolved at runtime, never hard-coded. */
export function contextFilePath(home) {
  return join(home ?? homedir(), ".dsh", "a2a-contexts.json");
}

/**
 * Read the context table. A missing or unreadable file reads as empty: the
 * table is a cache of conversations, never a source of truth worth failing on.
 */
export function readContextTable(file, io = {}) {
  const read = io.readFileSync ?? readFileSync;
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

/**
 * Persist the context table atomically: write a sibling temp file, then
 * rename() it over the target.
 *
 * A direct write truncates the target before the new bytes exist, so a crash
 * (or a full disk) mid-write loses every context id the caller has. The
 * rename is atomic on every platform Node supports, so a reader sees either
 * the old table or the new one.
 *
 * Failures are reported, never thrown: losing the table only costs context
 * continuity, and the request being served must still succeed.
 */
export function writeContextTable(file, table, io = {}) {
  const write = io.writeFileSync ?? writeFileSync;
  const rename = io.renameSync ?? renameSync;
  const makeDir = io.mkdirSync ?? mkdirSync;
  const remove = io.rmSync ?? rmSync;
  const warn = io.warn ?? ((message) => console.warn("dsh-web-submit: " + message));
  const temporary = file + ".tmp-" + process.pid + "-" + randomUUID().slice(0, 8);
  try {
    makeDir(dirname(file), { recursive: true });
    write(temporary, JSON.stringify(table, null, 2) + "\n", "utf8");
    rename(temporary, file);
    return { ok: true };
  } catch (error) {
    try {
      remove(temporary, { force: true });
    } catch {
      // the temp file is best-effort cleanup only
    }
    warn("cannot persist " + file + ": " + String((error && error.message) || error));
    return { ok: false, error };
  }
}

/**
 * In-memory view of the contextId -> {sessionId, cwd} table with a disk write
 * on every mutation.
 *
 * The table is what makes contextId mean "this conversation": a mapped and
 * live session is continued, a missing one starts fresh, and cwd sticks to the
 * context so a follow-up request without a cwd does not silently move the
 * conversation to whatever directory this process happens to run in.
 */
export function createContextStore(options = {}) {
  const file = options.file ?? contextFilePath();
  const io = options.io ?? {};
  const table = readContextTable(file, io);
  return {
    file,
    size() {
      return Object.keys(table).length;
    },
    get(contextId) {
      const entry = table[String(contextId)];
      return entry !== null && typeof entry === "object" ? entry : void 0;
    },
    set(contextId, entry) {
      const key = String(contextId);
      table[key] = { ...entry, updatedAt: new Date().toISOString() };
      writeContextTable(file, table, io);
      return table[key];
    },
    snapshot() {
      return { ...table };
    },
  };
}

/**
 * Which cwd a request actually runs in.
 *
 * An explicit cwd wins; otherwise the directory this context was created in
 * wins; only a brand-new context falls back to the process default. Without
 * the middle rule a follow-up request that omits cwd silently moves the same
 * conversation into whatever directory the web process was launched from.
 */
export function stickyCwd(entry, requestedCwd, fallback) {
  const asked = typeof requestedCwd === "string" ? requestedCwd.trim() : "";
  if (asked !== "") return asked;
  const remembered = entry && typeof entry.cwd === "string" ? entry.cwd.trim() : "";
  if (remembered !== "") return remembered;
  return String(fallback ?? "");
}

/** The Agent Card advertised at .well-known/agent-card.json. */
export function buildAgentCard(options) {
  return {
    name: "dsh",
    description: "DeepSeek Harness agent reachable over A2A inside the dsh web process.",
    url: options.url,
    version: options.version,
    capabilities: {
      streaming: true,
      pushNotifications: true,
      stateTransitionHistory: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
  };
}

/** One A2A Task object for a stored task record. */
export function taskSnapshot(task) {
  const text = typeof task.text === "string" ? task.text : "";
  const parts = [{ text, mediaType: "text/plain" }];
  const snapshot = {
    id: task.id,
    contextId: task.contextId,
    status: {
      state: task.state,
      timestamp: task.updatedAt,
      message: {
        role: "ROLE_AGENT",
        parts,
        messageId: task.id + "-status",
        contextId: task.contextId,
      },
    },
    artifacts: [{ artifactId: task.id + "-artifact", parts }],
  };
  // Which session actually runs this task — the one field a caller needs to
  // follow the conversation in the Web UI or to continue it next turn.
  //
  // Without it the whole UI-visibility story collapses in a way that looks
  // like a transport problem rather than a reporting gap: the bridge logged
  // `sess=-` for every finished task (measured 2026-12-02 on 240), so a second
  // turn could not be attached to the first and nothing knew which session to
  // open in the UI. Reported at the top level next to `contextId` because a
  // session id is this deployment's vocabulary, not an A2A protocol field.
  if (typeof task.sessionId === "string" && task.sessionId !== "") {
    snapshot.sessionId = task.sessionId;
  }
  // The directory the turn actually ran in. Sticky-cwd means a follow-up
  // request may omit `cwd`; echoing the resolved value lets the caller see
  // (and the UI display) where the session lives instead of guessing.
  if (typeof task.cwd === "string" && task.cwd !== "") {
    snapshot.cwd = task.cwd;
  }
  // Turn number of the answer, so a caller can tell "this turn" from "the
  // previous turn's tail" when several requests share one session.
  if (typeof task.turn === "number" && Number.isFinite(task.turn)) {
    snapshot.turn = task.turn;
  }
  // A failed task must say WHY. `state: TASK_STATE_FAILED` alone is
  // indistinguishable between "the turn was cancelled", "the poll timed out"
  // and "history could not be read at all" — the last one is a transport bug
  // the caller can do nothing about, so it has to be visible.
  if (task.reasonKind !== void 0 && task.reasonKind !== null) {
    snapshot.status.reasonKind = task.reasonKind;
  }
  if (typeof task.error === "string" && task.error !== "") {
    snapshot.status.error = task.error;
  }
  // Which agent preset this task actually ran under.
  //
  // Reported at the top level of the status (outside the A2A-typed fields) for
  // two reasons: a preset id is this deployment's vocabulary, not the
  // protocol's, and the interesting case is precisely when it differs from what
  // the caller asked for — a reused session keeps its original preset, because
  // the harness cannot re-compose a session that already started a turn.
  if (typeof task.agentPreset === "string" && task.agentPreset !== "") {
    snapshot.status.agentPreset = task.agentPreset;
  }
  if (
    typeof task.requestedAgentPreset === "string" &&
    task.requestedAgentPreset !== "" &&
    task.requestedAgentPreset !== task.agentPreset
  ) {
    snapshot.status.requestedAgentPreset = task.requestedAgentPreset;
  }
  return snapshot;
}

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

/** Prompt log line: length + a short digest, never the text itself. */
export function describePrompt(text) {
  const value = String(text ?? "");
  const digest = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return "chars=" + value.length + " sha256:" + digest;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Config values may be plain strings or getters (live host state). */
function resolve(value, fallback) {
  const resolved = typeof value === "function" ? value() : value;
  return resolved === void 0 || resolved === null || resolved === "" ? fallback : resolved;
}

function normalizePrefix(prefix) {
  const value = String(prefix ?? "/a2a").trim();
  if (value === "" || value === "/") return "/a2a";
  return (value.startsWith("/") ? value : "/" + value).replace(/\/+$/, "");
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
  for (const capability of required) {
    if (typeof deps[capability] !== "function") {
      throw new Error("mountA2A is missing the '" + capability + "' capability");
    }
  }

  const pollIntervalMs = Number(deps.pollIntervalMs ?? 1500) || 1500;
  const maxBodyBytes = Number(deps.maxBodyBytes ?? 1_048_576) || 1_048_576;
  const maxWaitMs = Number(deps.maxWaitMs ?? 1_700_000) || 1_700_000;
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
      logger.warn("dsh-web-submit a2a: " + message);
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

  /**
   * Resolve the session a message belongs to.
   *
   * Continuation is decided by the harness's own liveness, not by guessing from
   * an error. `liveSession()` alone is NOT enough: it only reads the in-memory
   * session store, while the harness can resume a persisted ("cold") session on
   * demand — `sessionController.resolve()` calls `resume()` when the store has
   * no live entry. After a dsh-web restart every session is cold, so a
   * liveSession()-only check reports "not found" for sessions that /x/headless
   * happily continues (verified: same sessionId → /x returns reused:true while
   * this branch created a new session).
   *
   * So liveness is: live in memory OR present in the harness's persisted
   * session list. `session.list` is the same source /x/headless/adopt reads.
   */
  async function sessionExists(sessionId) {
    if (deps.liveSession(sessionId) !== void 0) return true;
    try {
      const list = await deps.rpc("session.list", {});
      return ((list && list.items) || []).some((item) => item && item.sessionId === sessionId);
    } catch (error) {
      // A list failure must not be read as "gone": that would silently start a
      // new session and lose the caller's context. Treat it as unknown and let
      // the prompt path surface the real error.
      warn("session.list failed while checking " + sessionId + ": " + String((error && error.message) || error));
      return true;
    }
  }

  async function resolveSession(request) {
    const entry = contexts.get(request.contextId);
    // cwd stickiness: the context keeps the directory it was created in
    const cwd = stickyCwd(entry, request.cwd, fallbackCwd());
    if (entry !== void 0 && typeof entry.sessionId === "string" && entry.sessionId !== "") {
      if (await sessionExists(entry.sessionId)) {
        // A reused session keeps the preset it was created under: the harness
        // refuses to re-compose a session whose first turn already started, so
        // forwarding a different preset here would be a silent no-op at best.
        // The response reports which preset actually ran, so the caller can see
        // that its request was not applied instead of assuming it was.
        return {
          sessionId: entry.sessionId,
          cwd,
          reused: true,
          fallback: null,
          agentPreset: typeof entry.agentPreset === "string" ? entry.agentPreset : "",
        };
      }
      const fresh = await createSession(cwd, request.permission, request.agentPreset);
      contexts.set(request.contextId, { sessionId: fresh.sessionId, cwd, agentPreset: fresh.agentPreset });
      return {
        sessionId: fresh.sessionId,
        cwd,
        reused: false,
        fallback: "session-not-found",
        agentPreset: fresh.agentPreset,
      };
    }
    const fresh = await createSession(cwd, request.permission, request.agentPreset);
    contexts.set(request.contextId, { sessionId: fresh.sessionId, cwd, agentPreset: fresh.agentPreset });
    return {
      sessionId: fresh.sessionId,
      cwd,
      reused: false,
      fallback: null,
      agentPreset: fresh.agentPreset,
    };
  }

  async function createSession(cwd, permission, agentPreset) {
    const workspaceId = await deps.ensureWorkspace(cwd);
    const request = workspaceId === void 0 ? { cwd } : { workspaceId };
    // Only a non-empty preset is forwarded: an absent field is what makes the
    // harness apply its own registry default, and sending "" instead would be
    // rejected as an unknown preset name.
    if (typeof agentPreset === "string" && agentPreset !== "") request.agentPreset = agentPreset;
    const created = await deps.rpc("session.create", request);
    const sessionId = created.sessionId;
    if (workspaceId !== void 0) await deps.attachSession(sessionId, workspaceId);
    if (permission !== "") {
      if (!deps.setSessionPermission(sessionId, permission)) {
        warn("cannot apply permission preset '" + permission + "' to " + sessionId);
      }
    }
    // Report what the harness actually applied, not what was asked: a typo'd
    // preset is otherwise indistinguishable from a working one at the caller.
    return {
      sessionId,
      agentPreset: typeof created.agentPreset === "string" ? created.agentPreset : agentPreset,
    };
  }

  /** Baseline turn: the highest turn that exists BEFORE this prompt is sent. */
  async function baselineTurn(sessionId) {
    const history = await deps.readHistory(sessionId, HISTORY_PAGE);
    return maxTurn(history.events || []);
  }

  /**
   * Poll the session until a turn past "mark" ends.
   *
   * A read failure must NOT be retried silently until the deadline. Measured on
   * a Desktop host: every `readHistory` call answered HTTP 401, the old
   * `catch { continue }` swallowed it, and the caller sat on a 28-minute poll
   * while the turn had already finished server-side — the answer existed, the
   * poll just could never see it. One failure is a hiccup; a few in a row mean
   * the transport cannot read history at all, so surface it as `read-failed`.
   */
  async function waitForTurn(sessionId, mark) {
    const deadline = Date.now() + maxWaitMs;
    let lastError = null;
    let consecutiveFailures = 0;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let history;
      try {
        history = await deps.readHistory(sessionId, HISTORY_PAGE);
        consecutiveFailures = 0;
      } catch (error) {
        lastError = error;
        consecutiveFailures += 1;
        warn(
          "history read failed for " +
            sessionId +
            " (" +
            consecutiveFailures +
            "/" +
            MAX_READ_FAILURES +
            "): " +
            String((error && error.message) || error),
        );
        if (consecutiveFailures >= MAX_READ_FAILURES) {
          return {
            done: true,
            turn: null,
            step: null,
            text: "",
            reasonKind: "read-failed",
            endSeq: null,
            error: String((lastError && lastError.message) || lastError),
          };
        }
        continue;
      }
      const resolved = resolveTurn(history.events || [], mark);
      if (resolved.done) return resolved;
    }
    return { done: true, turn: null, step: null, text: "", reasonKind: "timeout", endSeq: null };
  }

  /** Fire the task's push notification, if one is registered. Never throws. */
  async function notifyPush(task) {
    const config = pushConfigs.get(task.id);
    if (config === void 0 || typeof config.url !== "string") return;
    try {
      const res = await fetch(config.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(config.headers || {}) },
        body: JSON.stringify(taskSnapshot(task)),
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (!res.ok) warn("push notification for " + task.id + " answered HTTP " + res.status);
    } catch (error) {
      warn("push notification for " + task.id + " failed: " + String((error && error.message) || error));
    }
  }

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

  /**
   * Submit one A2A message and wait for the turn that answers it.
   * Shared by message/send, message/stream and tasks/resubscribe.
   */
  async function submit(params) {
    const message = params.message;
    if (message === null || typeof message !== "object") throw missingParam("message");
    const text = messageText(message);
    if (text === "") throw new A2AError(ERROR_INVALID_PARAMS, "empty message text");
    const contextId =
      typeof message.contextId === "string" && message.contextId !== ""
        ? message.contextId
        : typeof params.contextId === "string" && params.contextId !== ""
          ? params.contextId
          : "ctx-" + randomUUID().replace(/-/g, "");
    const metadata = message.metadata && typeof message.metadata === "object" ? message.metadata : {};
    const requestedCwd = String(params.cwd ?? metadata.cwd ?? "").trim();
    const permission = String(deps.permission ?? defaultPermission);
    // Resolved before the task record exists so a malformed value fails the
    // request instead of leaving a task in WORKING that never runs.
    const agentPreset = resolveAgentPreset(params, metadata, defaultAgentPreset);

    const task = remember({
      id: makeTaskId(),
      contextId,
      sessionId: null,
      state: TASK_STATE_WORKING,
      text: "",
      createdAt: now(),
      updatedAt: now(),
      // The preset this submission asked for, kept on the task so tasks/get can
      // answer "which one did I get" without re-reading the session log.
      requestedAgentPreset: agentPreset,
      agentPreset: "",
    });

    const resolved = await resolveSession({ contextId, cwd: requestedCwd, permission, agentPreset });
    task.sessionId = resolved.sessionId;
    task.cwd = resolved.cwd;
    task.agentPreset = resolved.agentPreset;

    return withSessionLock(resolved.sessionId, async () => {
      const mark = await baselineTurn(resolved.sessionId);
      if (typeof logger.log === "function") {
        logger.log(
          "dsh-web-submit a2a: send task=" +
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
      await deps.rpc("session.prompt", {
        requestId: randomUUID(),
        sessionId: resolved.sessionId,
        mode: params.mode === "steer" ? "steer" : "queue",
        content: [{ type: "text", text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      const outcome = await waitForTurn(resolved.sessionId, mark);
      const state = mapStatus(outcome.reasonKind);
      updateTask(task, {
        state,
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

  /** One JSON-RPC method call. Throws A2AError for protocol failures. */
  async function dispatch(method, params) {
    const args = params === null || typeof params !== "object" ? {} : params;
    switch (method) {
      case "message/send": {
        const { task, session } = await submit(args);
        return taskResult(task, session);
      }
      case "tasks/get": {
        const id = String(requireParam(args, "id"));
        const task = tasks.get(id);
        if (task === void 0) throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + id);
        return taskSnapshot(task);
      }
      case "tasks/cancel": {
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
      case "tasks/pushNotificationConfig/set": {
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
      case "tasks/pushNotificationConfig/get": {
        const taskId = String(requireParam(args, "taskId"));
        if (!tasks.has(taskId)) throw new A2AError(ERROR_TASK_NOT_FOUND, "task not found: " + taskId);
        const stored = pushConfigs.get(taskId);
        if (stored === void 0) {
          throw new A2AError(ERROR_TASK_NOT_FOUND, "push notification config not found: " + taskId);
        }
        return { taskId, pushNotificationConfig: stored };
      }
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

  async function handleRpc(req, res) {
    let body;
    try {
      body = await deps.readBody(req, maxBodyBytes);
    } catch (error) {
      deps.sendJson(
        res,
        200,
        jsonRpcError(null, ERROR_INVALID_REQUEST, "invalid JSON body: " + String((error && error.message) || error)),
      );
      return;
    }
    if (Array.isArray(body)) {
      deps.sendJson(res, 200, jsonRpcError(null, ERROR_INVALID_REQUEST, "batch requests are not supported"));
      return;
    }
    const id = body && body.id !== void 0 ? body.id : null;
    const method = body && typeof body.method === "string" ? body.method : "";
    if (method === "") {
      deps.sendJson(res, 200, jsonRpcError(id, ERROR_INVALID_REQUEST, 'missing "method"'));
      return;
    }
    const params = body.params === void 0 ? {} : body.params;
    const args = params === null || typeof params !== "object" ? {} : params;

    // Streaming methods own the socket, so they are answered before dispatch.
    if (method === "message/stream" || method === "tasks/resubscribe") {
      try {
        if (method === "message/stream") {
          const payload = await submit(args);
          await streamFinished(res, payload, void 0);
          return;
        }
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
      } catch (error) {
        const code = error instanceof A2AError ? error.code : -32603;
        deps.sendJson(res, 200, jsonRpcError(id, code, String((error && error.message) || error)));
      }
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

      if (req.method === "GET" && rest === "/health") {
        deps.sendJson(res, 200, {
          ok: true,
          plugin: "dsh-web-submit",
          prefix,
          sessions: contexts.size(),
          baseline: true,
          tasks: tasks.size,
          version: pluginVersion(),
        });
        return;
      }

      if (req.method === "GET" && rest === "/.well-known/agent-card.json") {
        // Both come from the live web server: the port is whatever the host
        // actually listens on (it is OS-assigned in the Desktop build), so it
        // is read per request rather than captured at mount time.
        const protocol = resolve(deps.protocol, "http:");
        const host = req.headers.host || "127.0.0.1:" + String(resolve(deps.port, ""));
        deps.sendJson(
          res,
          200,
          buildAgentCard({ url: protocol + "//" + host + prefix, version: pluginVersion() }),
        );
        return;
      }

      if (req.method === "POST" && (rest === "" || rest === "/")) {
        await handleRpc(req, res);
        return;
      }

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
