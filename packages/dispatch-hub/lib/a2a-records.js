/**
 * dsh-dispatch-hub — A2A 记录解析与 JSON-RPC 信封工具。
 *
 * 0.9.3 从 a2a.js 原样搬出：这些函数都是纯函数（记录进、结构出），与 mountA2A
 * 的闭包状态无关。a2a.js 仍然 re-export 这些名字，外部导入路径不变。
 *
 * @author 小鱼2
 */
import { randomUUID } from "node:crypto";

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
  return {
    type: typeof event.type === "string" ? event.type : "",
    seq: Number(event.seq ?? -1),
    turn: finiteOrZero(event.turn ?? data.turn),
    step: finiteOrZero(event.step ?? data.step),
    data,
  };
}

/** Log numbers may be strings or absent; anything non-finite reads as 0. */
function finiteOrZero(value) {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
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
  const joined = joinedTextParts(content);
  if (joined !== void 0) return joined;
  if (typeof data.text === "string") return data.text;
  if (event && typeof event.text === "string") return event.text;
  return "";
}

/** Concatenate the text parts of a content array; undefined when there are none. */
function joinedTextParts(content) {
  if (!Array.isArray(content)) return void 0;
  const parts = [];
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    const isText = part.type === "text" || part.kind === "text";
    if (isText && typeof part.text === "string") parts.push(part.text);
  }
  return parts.length > 0 ? parts.join("") : void 0;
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

  const ended = pickEndingTurn(events, base);
  if (ended === null) {
    return { done: false, turn: null, step: null, text: "", reasonKind: null, endSeq: null };
  }

  const winner = pickAnswer(events, ended.turn);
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

/**
 * Several turns can end while we poll; the oldest one past the mark is the one
 * this submission started.
 */
function pickEndingTurn(events, base) {
  let ended = null;
  for (const event of events) {
    if (event.type !== "turn/end") continue;
    if (!(event.turn > base)) continue;
    if (ended === null || event.turn < ended.turn) ended = event;
  }
  return ended;
}

/** Highest step of the ending turn wins (pager order is not guaranteed). */
function pickAnswer(events, turn) {
  let winner = null;
  for (const event of events) {
    if (event.type !== "assistant/message") continue;
    if (event.turn !== turn) continue;
    if (winner === null) {
      winner = event;
      continue;
    }
    if (event.step > winner.step) winner = event;
    else if (event.step === winner.step && event.seq > winner.seq) winner = event;
  }
  return winner;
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
