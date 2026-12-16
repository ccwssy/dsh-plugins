/**
 * dsh-dispatch-hub — A2A 的会话解析（续轮判定、新建、基线 turn）。
 *
 * 0.9.3 从 a2a.js 的 mountA2A 闭包里搬出。函数体一字未改，只把闭包变量换成
 * 工厂参数：deps（宿主能力）、contexts（contextId → 会话表）、warn、historyPage、
 * fallbackCwd。
 *
 * 为什么单独成文件：这一段是「这条消息属于哪个会话」的全部判据，A2A 的续轮
 * 语义全压在这里，混在 mountA2A 的 600 行里没人敢动。
 *
 * @author 小鱼2
 */
import { stickyCwd } from "./a2a-context.js";
import { maxTurn } from "./a2a-records.js";

/**
 * @param options.deps - A2A capability set（rpc/liveSession/ensureWorkspace/...）。
 * @param options.contexts - createContextStore() 的结果。
 * @param options.warn - 告警函数（"dsh-dispatch-hub a2a: " 已由调用方加好前缀）。
 * @param options.historyPage - 一次历史读的条数（HISTORY_PAGE）。
 * @param options.fallbackCwd - () => 进程默认 cwd。
 * @returns {{resolveSession, baselineTurn}}
 */
export function createSessionResolver(options) {
  const deps = options.deps;
  const contexts = options.contexts;
  const warn = options.warn;
  const historyPage = options.historyPage;
  const fallbackCwd = options.fallbackCwd;

  /**
   * Resolve the session a message belongs to.
   *
   * Continuation is decided by the harness's own liveness, not by guessing from
   * an error. liveSession() alone is NOT enough: it only reads the in-memory
   * session store, while the harness can resume a persisted ("cold") session on
   * demand — its session controller calls resume() when the store has no live
   * entry. After a dsh-web restart every session is cold, so a liveSession()-only
   * check reports "not found" for sessions that /x/headless happily continues
   * (verified: same sessionId → /x returns reused:true while this branch created
   * a new session).
   *
   * So liveness is: live in memory OR present in the harness's persisted session
   * list. session.list is the same source /x/headless/adopt reads.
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
    const history = await deps.readHistory(sessionId, historyPage);
    return maxTurn(history.events || []);
  }

  return { baselineTurn, resolveSession };
}
