/**
 * dsh-dispatch-hub — 会话侧能力（工作区、探活、事件分页）。
 *
 * 0.9.3 从 index.js 的 apply() 闭包里搬出。这些函数原来直接在闭包里取 `rpc`
 * 与 `ctx`，搬出来只是把两者变成工厂参数，函数体一字未改。
 *
 * 为什么集中在 /x、A2A 两个面共享：a2a.js 通过 deps 拿到的就是这几个函数，
 * 两边各写一份会让「会话活着没有」「历史分页到哪」在两个面上漂移。
 *
 * @author 小鱼2
 */

/** Inclusive log cut: a value at or beyond the newest sequence returns the tail. */
const MAX_SEQ = 9007199254740991;

/** 工作区解析的重试次数与退避（best-effort 侧信道，失败降级不阻塞）。 */
const WORKSPACE_ATTEMPTS = 3;
const WORKSPACE_RETRY_DELAY_MS = 200;

/**
 * @param options.rpc - the /api RPC closure from apply().
 * @param options.ctx - the cordis context (sessions / permissionPresets live there).
 * @returns {{ensureWorkspace, attachSession, liveSession, setSessionPermission, readHistory}}
 */
export function createSessionOps(options) {
  const rpc = options.rpc;
  const ctx = options.ctx;

  /**
   * The Web UI groups sessions per workspace, so a session created with a bare
   * cwd never appears in its sidebar. Ask the workspace registry for the
   * workspace owning this path (creating it when absent) and cache its id;
   * harnesses without the workspace RPC return undefined and keep cwd creation.
   *
   * The registry call is a best-effort side channel, so a transient failure
   * used to degrade silently into a sidebar-invisible session. It now gets
   * two retries with a fixed backoff and a single warning line on total
   * failure, which callers surface to the client as workspace "unresolved".
   */
  const workspaceByPath = new Map();

  async function ensureWorkspace(path) {
    if (workspaceByPath.has(path)) return workspaceByPath.get(path);
    let lastError;
    for (let attempt = 1; attempt <= WORKSPACE_ATTEMPTS; attempt += 1) {
      try {
        const created = await rpc("workspace.create", { path });
        const workspaceId = created && created.workspace ? created.workspace.workspaceId : void 0;
        if (workspaceId !== void 0) {
          workspaceByPath.set(path, workspaceId);
          return workspaceId;
        }
        lastError = new Error("workspace.create returned no workspaceId");
      } catch (err) {
        lastError = err;
      }
      if (attempt < WORKSPACE_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, WORKSPACE_RETRY_DELAY_MS));
      }
    }
    const message = String((lastError && lastError.message) || lastError);
    console.warn(
      "dsh-dispatch-hub: no workspace resolved for " + path + " after " + WORKSPACE_ATTEMPTS +
        " attempts (" + message + "); the session is created with a bare cwd and stays " +
        "invisible in the Web UI sidebar",
    );
    return void 0;
  }

  /**
   * Place an already-accounted session in the workspace order. The harness only
   * reorders existing members, so a session that was never accounted returns
   * false and the caller reports it instead of pretending success.
   */
  async function attachSession(sessionId, workspaceId) {
    try {
      await rpc("workspace.insertSessionBefore", { workspaceId, sessionId });
      return true;
    } catch {
      return false;
    }
  }

  /** The live Session instance for an id, through the in-process sessions service. */
  function liveSession(sessionId) {
    const sessions = ctx.get("sessions") ?? ctx.root?.get?.("sessions");
    return sessions !== void 0 && typeof sessions.get === "function"
      ? sessions.get(sessionId)
      : void 0;
  }

  /**
   * Apply one permission preset to a single live session. `danger-full-access`
   * carries approval=never, so unattended automation can run without sending
   * approval prompts to the Web UI.
   */
  function setSessionPermission(sessionId, preset) {
    const presets = ctx.get("permissionPresets") ?? ctx.root?.get?.("permissionPresets");
    const session = liveSession(sessionId);
    if (presets === void 0 || typeof presets.set !== "function" || session === void 0) return false;
    try {
      presets.set(session, preset);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read a session event page. dsh 0.4.0 keeps `session/events` (with
   * `session/page` and `session/history` removed); 0.3.0-rc.4/rc.5 already
   * expose `session/events` alongside the removed legacy `session/page`.
   */
  async function readHistory(sessionId, maxMessages) {
    const request = {
      address: { kind: "session", sessionId },
      throughSeq: MAX_SEQ,
      maxMessages,
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const page = await rpc("session.events", request);
        return { events: page.records || [], hasMore: !!page.hasMore };
      } catch (error) {
        const message = String((error && error.message) || error);
        // The log cut may not sit past the live cursor; the Host reports the cursor.
        // Text drifted across harness versions: "past cursor N" (older) and
        // "session history cut N exceeds <cursor>" (dsh 0.2.2-rc.3, the number is
        // the live cursor, not the offending cut). Match both.
        const cursor = message.match(/past cursor (\d+)/) ?? message.match(/exceeds (\d+)/);
        if (cursor !== null) {
          request.throughSeq = Number(cursor[1]);
          continue;
        }
        if (!message.includes("HTTP 404")) throw error;
        const history = await rpc("session.history", { sessionId, maxMessages });
        return { events: history.events || [], hasMore: !!history.hasMore };
      }
    }
    throw new Error("session.events rejected every log cut");
  }

  return { attachSession, ensureWorkspace, liveSession, readHistory, setSessionPermission };
}
