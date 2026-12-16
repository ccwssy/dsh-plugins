/**
 * dsh-dispatch-hub — A2A 的轮询与推送通知。
 *
 * 0.9.3 从 a2a.js 的 mountA2A 闭包里搬出，函数体一字未改。
 *
 * 两件事都是「等」：等这一轮的 turn/end（waitForTurn），以及在任务落终态后
 * 通知登记过的 webhook（notifyPush）。超时与失败累计的判据都在注释里，别改。
 *
 * @author 小鱼2
 */
import { resolveTurn } from "./a2a-records.js";
import { taskSnapshot } from "./a2a-card.js";

/** Give up (rather than hang) when a push-notification receiver is slow. */
const PUSH_TIMEOUT_MS = 10_000;

/**
 * How many consecutive history-read failures end the wait.
 *
 * Three at the default 1500 ms poll is ~4.5 s — long enough to ride out one slow
 * read, short enough that a permanently broken transport (401, wrong endpoint,
 * dead session) fails the task in seconds instead of holding the caller for the
 * full maxWaitMs.
 */
const MAX_READ_FAILURES = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param options.deps - A2A capability set（readHistory 等）。
 * @param options.pollIntervalMs/maxWaitMs - 轮询间隔与总上限。
 * @param options.historyPage - 一次历史读的条数（HISTORY_PAGE）。
 * @param options.pushConfigs - taskId → push 配置的 Map（mountA2A 持有）。
 * @param options.warn - 告警函数。
 * @returns {{waitForTurn, notifyPush}}
 */
export function createPoller(options) {
  const deps = options.deps;
  const pollIntervalMs = options.pollIntervalMs;
  const maxWaitMs = options.maxWaitMs;
  const historyPage = options.historyPage;
  const pushConfigs = options.pushConfigs;
  const warn = options.warn;

  /**
   * One failed history read: warn, and decide whether the wait is over.
   *
   * Returns the failure outcome once the consecutive-failure budget is spent,
   * undefined while there is still budget left (one hiccup is not a dead
   * transport).
   */
  function readFailure(sessionId, failures, error) {
    warn(
      "history read failed for " +
        sessionId +
        " (" +
        failures +
        "/" +
        MAX_READ_FAILURES +
        "): " +
        String((error && error.message) || error),
    );
    if (failures < MAX_READ_FAILURES) return void 0;
    return {
      done: true,
      turn: null,
      step: null,
      text: "",
      reasonKind: "read-failed",
      endSeq: null,
      error: String((error && error.message) || error),
    };
  }

  /**
   * Poll the session until a turn past "mark" ends.
   *
   * A read failure must NOT be retried silently until the deadline. Measured on
   * a Desktop host: every readHistory call answered HTTP 401, the old
   * catch-continue swallowed it, and the caller sat on a 28-minute poll while
   * the turn had already finished server-side — the answer existed, the poll
   * just could never see it. One failure is a hiccup; a few in a row mean the
   * transport cannot read history at all, so surface it as read-failed.
   */
  async function waitForTurn(sessionId, mark) {
    const deadline = Date.now() + maxWaitMs;
    let lastError = null;
    let consecutiveFailures = 0;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let history;
      try {
        history = await deps.readHistory(sessionId, historyPage);
        consecutiveFailures = 0;
      } catch (error) {
        lastError = error;
        consecutiveFailures += 1;
        const failure = readFailure(sessionId, consecutiveFailures, error);
        if (failure !== void 0) return failure;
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

  return { notifyPush, waitForTurn };
}
