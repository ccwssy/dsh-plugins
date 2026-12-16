/**
 * dsh-dispatch-hub — /x/headless* 各端点的处理体。
 *
 * 0.9.3 从 index.js 的 handler 里按「一个分支族一个函数」搬出，行为零变化：
 * 分支顺序、状态码、响应体字段逐字保留。handler 本体只剩「两道门 → health →
 * 依次分派 → 404」。
 *
 * 为什么 health 没搬过来：它的响应字面量被 transport.test.mjs 按 index.js 源码
 * 形状锁定（键名 + 缩进），搬走会让那条回归网失去靶子。这条约束写进报告。
 *
 * 每个 handleX(req, res, path[, url]) 命中返回 true，不命中返回 false —— 分派
 * 顺序就是原来 if 链的顺序。
 *
 * @author 小鱼2
 */
import { randomUUID } from "node:crypto";
import {
  HEARTBEAT_MS,
  readInstances,
  registryDir,
  restartSpawnOptions,
  restartSupervision,
  spawnDesktopRestart,
} from "../platform/index.js";
import { resolveRoutes } from "./apply-config.js";

/**
 * @param deps.rpc/readHistory/liveSession/ensureWorkspace/attachSession/setSessionPermission - index.js 提供。
 * @param deps.cancelOnce - createCancelHandler() 的结果。
 * @param deps.optionalString/readBody/sendJson - 传输层小工具。
 * @param deps.codeBadRequest - CODE_BAD_REQUEST（保持常量只有一处定义）。
 * @param deps.supportedDshRange - SUPPORTED_DSH_RANGE。
 * @param deps.config/ctx/dshVersion/dshCompatible/allowUnsupported - apply() 的装配结果。
 */
export function createHeadlessRoutes(deps) {
  const rpc = deps.rpc;
  const readHistory = deps.readHistory;
  const liveSession = deps.liveSession;
  const ensureWorkspace = deps.ensureWorkspace;
  const attachSession = deps.attachSession;
  const setSessionPermission = deps.setSessionPermission;
  const cancelOnce = deps.cancelOnce;
  const optionalString = deps.optionalString;
  const readBody = deps.readBody;
  const sendJson = deps.sendJson;
  const config = deps.config;
  const ctx = deps.ctx;
  const dshVersion = deps.dshVersion;
  const dshCompatible = deps.dshCompatible;
  const allowUnsupported = deps.allowUnsupported;
  const routes = resolveRoutes(config);

  // ── POST /x/headless/restart ────────────────────────────────────────────
  async function countRunningSessions() {
    const list = await rpc("session.list", {});
    return ((list && list.items) || [])
      .filter((item) => item.running === true && item.parentSessionId === void 0).length;
  }

  /** One warn line naming the exe, log and scheduled task the helper uses. */
  function announceDesktopHelper(supervision, helper) {
    console.warn(
      "dsh-dispatch-hub: restart requested over HTTP; task-scheduled helper will relaunch " +
        supervision.exe + " (log " + helper.logPath + ", task " + helper.taskName + ")",
    );
  }

  function restartViaDesktop(res, supervision) {
    // The Desktop shell watches this host child: a non-zero exit opens its
    // fatal-recovery dialog and never relaunches. So the whole shell is
    // torn down and brought back by a detached helper instead — this
    // process just answers and waits to be killed with its parent.
    let helper;
    try {
      helper = spawnDesktopRestart(supervision.exe, restartSpawnOptions());
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        managed: true,
        mode: supervision.mode,
        error: "cannot start the restart helper: " + String((err && err.message) || err),
      });
      return;
    }
    announceDesktopHelper(supervision, helper);
    sendJson(res, 202, {
      ok: true,
      // 试运行只落盘助手脚本，不真重启：调用方据此判断「识别对了没有」。
      restarting: helper.dryRun !== true,
      dryRun: helper.dryRun === true,
      // 计划任务没注册成功就等于没重启 —— 必须如实回给调用方，别让 UI 报「已触发」。
      scheduled: helper.scheduled !== false,
      // 失败时把 powershell 的原始报错带出去：只回 scheduled:false 时，
      // 现场只能看到「失败」，分不清是权限、路径还是超时。
      detail: helper.detail === void 0 ? null : helper.detail,
      managed: true,
      mode: supervision.mode,
      unit: supervision.unit,
      log: helper.logPath,
      task: helper.taskName,
      // The shell picks a fresh random port, so the caller must not assume
      // this URL still answers afterwards.
      portMayChange: helper.dryRun !== true && helper.scheduled !== false,
    });
  }


  /** 409: nothing on this machine supervises the process, so nothing can relaunch it. */
  function answerNotManaged(res, supervision) {
    sendJson(res, 409, {
      ok: false,
      managed: false,
      mode: supervision.mode,
      error:
        "this dsh process is supervised by neither systemd nor the Desktop shell; restart it manually",
    });
  }

  /** 500: the idle state could not be confirmed, and a restart could kill a live turn. */
  function answerIdleUnknown(res, supervision, err) {
    sendJson(res, 500, {
      ok: false,
      managed: true,
      mode: supervision.mode,
      error: "cannot confirm the process is idle: " + String((err && err.message) || err),
    });
  }

  /** 409: a live turn is running; refusing is the point. */
  function answerBusy(res, supervision, running) {
    sendJson(res, 409, {
      ok: false,
      managed: true,
      mode: supervision.mode,
      active: running,
      error: running + " task(s) still running; refusing to restart",
    });
  }

  function restartViaSystemd(res, supervision) {
    const unit = supervision.unit;
    console.warn("dsh-dispatch-hub: restart requested over HTTP; exiting for " + unit + " to relaunch");
    sendJson(res, 202, {
      ok: true,
      restarting: true,
      managed: true,
      mode: supervision.mode,
      unit,
      portMayChange: false,
    });
    // A non-zero exit is what Restart=on-failure reacts to; the short delay
    // lets this response flush before the process goes away.
    setTimeout(() => process.exit(75), 300);
  }

  /**
   * POST /x/headless/restart : hand the process back to whatever supervises
   * it — systemd on Linux, the Desktop shell on Windows — so a newly
   * installed plugin version takes effect.
   */
  async function restart(req, res, path) {
    if (req.method !== "POST" || path !== routes.restart) return false;
    const supervision = restartSupervision();
    if (supervision.mode === "none") {
      answerNotManaged(res, supervision);
      return true;
    }
    let running;
    try {
      running = await countRunningSessions();
    } catch (err) {
      // Without a confirmed idle state a restart could kill a live turn.
      answerIdleUnknown(res, supervision, err);
      return true;
    }
    if (running > 0) {
      answerBusy(res, supervision, running);
      return true;
    }
    if (supervision.mode === "desktop") {
      restartViaDesktop(res, supervision);
      return true;
    }
    restartViaSystemd(res, supervision);
    return true;
  }

  // ── GET /x/headless/instances ───────────────────────────────────────────
  //
  // This is the read side of the registry that apply() publishes into. It
  // answers "which dsh web processes are alive and on what ports" without
  // the caller having to scan anything — the port may be OS-assigned and
  // changes on every restart, so a caller cannot know it in advance.
  //
  // "this" marks the entry that answered this very request, so a caller
  // can tell "found myself" from "found another instance". Stale entries
  // are returned too (with live:false) rather than filtered out: a caller
  // debugging "why does discovery return nothing" needs to see the dead
  // ones, not just the empty list.
  async function instances(req, res, path) {
    if (req.method !== "GET" || path !== routes.instances) return false;
    try {
      const list = readInstances().map((item) => ({
        ...item,
        this: item.pid === process.pid && item.port === ctx.webServer.port,
      }));
      sendJson(res, 200, {
        ok: true,
        registry: registryDir() ?? null,
        heartbeatMs: HEARTBEAT_MS,
        count: list.length,
        live: list.filter((item) => item.live === true).length,
        instances: list,
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
    }
    return true;
  }

  // ── GET /x/headless/active ──────────────────────────────────────────────
  /** GET /x/headless/active : top-level sessions whose turn is still running. */
  async function active(req, res, path) {
    if (req.method !== "GET" || path !== routes.active) return false;
    try {
      const list = await rpc("session.list", {});
      const running = ((list && list.items) || [])
        .filter((item) => item.running === true && item.parentSessionId === void 0)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map((item) => ({
          sessionId: item.sessionId,
          cwd: item.cwd ?? null,
          updatedAt: item.updatedAt ?? null,
        }));
      sendJson(res, 200, { ok: true, count: running.length, active: running });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
    return true;
  }

  // ── POST /x/headless/adopt ──────────────────────────────────────────────
  /** POST /x/headless/adopt : register an existing session in its workspace. */
  async function adopt(req, res, path) {
    if (req.method !== "POST" || path !== routes.adopt) return false;
    try {
      const body = await readBody(req, config.maxBodyBytes);
      const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
      if (!sessionId) {
        sendJson(res, 400, { ok: false, error: "missing 'sessionId'" });
        return true;
      }
      const list = await rpc("session.list", {});
      const summary = ((list && list.items) || []).find((item) => item.sessionId === sessionId);
      const cwd = summary && summary.cwd;
      if (typeof cwd !== "string" || cwd === "") {
        sendJson(res, 404, { ok: false, error: "session not found or has no cwd" });
        return true;
      }
      const workspaceId = await ensureWorkspace(cwd);
      if (workspaceId === void 0) {
        sendJson(res, 500, { ok: false, error: "cannot resolve a workspace for " + cwd });
        return true;
      }
      const attached = await attachSession(sessionId, workspaceId);
      if (!attached) {
        sendJson(res, 409, {
          ok: false,
          sessionId,
          workspaceId,
          cwd,
          error: "session is not accounted in that workspace; the workspace API only reorders existing members",
        });
        return true;
      }
      sendJson(res, 200, { ok: true, sessionId, workspaceId, cwd });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
    return true;
  }

  // ── POST /x/headless/cancel ─────────────────────────────────────────────
  //
  // Mounted on this same loopback webServer, behind the same two gates —
  // no extra port and no extra auth surface. External callers
  // (the A2A bridge's interrupt) get cancellation without ever holding a
  // /api credential.
  async function cancel(req, res, path) {
    if (req.method !== "POST" || path !== routes.cancel) return false;
    let body;
    try {
      body = await readBody(req, config.maxBodyBytes);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        code: deps.codeBadRequest,
        message: String((err && err.message) || err),
      });
      return true;
    }
    const outcome = await cancelOnce(body && body.sessionId);
    sendJson(res, outcome.status, outcome.body);
    return true;
  }

  // ── POST /x/headless ────────────────────────────────────────────────────

  /**
   * Model fields are all-or-nothing once any of them is present. Returns the
   * parsed fields, or the exact 400 message the caller used to get.
   */
  function readModelFields(body) {
    const providerField = optionalString(body.provider);
    const modelField = optionalString(body.model);
    const effortField = optionalString(body.reasoningEffort);
    const asked = providerField.present || modelField.present || effortField.present;
    if (asked && !(providerField.ok && modelField.ok && effortField.ok)) {
      return { error: "'provider', 'model' and 'reasoningEffort' must be non-empty strings" };
    }
    if (asked && (providerField.value === "" || modelField.value === "")) {
      return { error: "'provider' and 'model' are required once any of the three model fields is sent" };
    }
    return { asked, providerField, modelField, effortField };
  }

  /**
   * ---- 续轮：body.sessionId 存在时复用该会话，不再新建 ----
   * 历史包袱：早期实现完全忽略 body.sessionId（直接 session.create），
   * 所以「带 sessionId 也拿到新会话」。这里改成显式分支：
   *   · 会话存活 → 直接 session.prompt 追加到同一会话，历史自然延续
   *   · 会话已不存在 → 按新会话处理，并回 replyToSession: "missing"
   * 让调用方能区分「续轮成功」和「退化成新会话」，而不是默默换会话。
   */
  async function resolveTargetSession(body, cwd, workspaceId) {
    let reused = false;
    let reuseFallback = null;
    let sessionId = "";
    let agentPreset = null;
    if (typeof body.sessionId === "string" && body.sessionId.trim() !== "") {
      const wanted = body.sessionId.trim();
      const live = liveSession(wanted);
      if (live === void 0) {
        reuseFallback = "session-not-found";
      } else {
        sessionId = wanted;
        reused = true;
        agentPreset = typeof live.agentPreset === "string" ? live.agentPreset : null;
      }
    }
    if (!reused) {
      const createReq = workspaceId === void 0 ? { cwd } : { workspaceId };
      if (body.preset) createReq.agentPreset = body.preset;
      const created = await rpc("session.create", createReq);
      sessionId = created.sessionId;
      agentPreset = created.agentPreset || null;
      if (workspaceId !== void 0) await attachSession(sessionId, workspaceId);
    }
    return { agentPreset, reuseFallback, reused, sessionId };
  }

  /**
   * Model selection is session-scoped and applies from the next request on, so
   * it must land between create and prompt. All three fields absent means no
   * call at all, and no side effect either.
   *
   * Returns { model } on success, { error } when the harness refused: the
   * session then stays in the Web UI, because the harness exposes no session
   * remove/delete RPC (its session controller offers list/search/create/
   * selectModel/modelCatalog/rename/fork/prompt/updateQueue/cancel/attachment/
   * page/projections/openWorkspacePath only).
   */
  async function selectModelFor(sessionId, fields) {
    const selection = { provider: fields.providerField.value, model: fields.modelField.value };
    // Absent reasoningEffort stays absent: the harness resolves its own
    // default per model instead of being handed a made-up value.
    if (fields.effortField.value !== "") selection.reasoningEffort = fields.effortField.value;
    let picked;
    try {
      picked = await rpc("session.selectModel", {
        sessionId,
        ...selection,
      });
    } catch (selectError) {
      return { error: String((selectError && selectError.message) || selectError) };
    }
    // rpc() hands back the remote value unwrapped; use the harness's
    // normalized selection when it has the shape we expect, and the
    // requested values otherwise.
    const selected = picked && picked.selected;
    const model = selected && typeof selected.provider === "string" && typeof selected.model === "string"
      ? {
          provider: selected.provider,
          model: selected.model,
          reasoningEffort: selected.reasoningEffort ?? null,
        }
      : {
          provider: selection.provider,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort ?? null,
        };
    return { model };
  }

  /**
   * Read and validate one submission body.
   *
   * Returns undefined when the request was already answered with a 400 (missing
   * task or a bad model-field combination); an unreadable body still throws, so
   * the caller's catch answers it with the same 500 as before.
   */
  async function readSubmitInput(req, res) {
    const body = await readBody(req, config.maxBodyBytes);
    const task = typeof body.task === "string" ? body.task.trim() : "";
    if (!task) {
      sendJson(res, 400, { ok: false, error: "missing 'task'" });
      return void 0;
    }
    const fields = readModelFields(body);
    if (fields.error !== void 0) {
      sendJson(res, 400, { ok: false, error: fields.error });
      return void 0;
    }
    const cwd = body.cwd || process.cwd();
    const workspaceId = await ensureWorkspace(cwd);
    return { body, cwd, fields, task, workspaceId };
  }

  /** Apply the requested permission preset; ok:false means the caller must 500. */
  function readPermission(sessionId, body) {
    const requestedPermission = typeof body.permission === "string"
      ? body.permission
      : config.defaultPermission;
    if (requestedPermission.trim() === "") return { ok: true, permission: null };
    const permission = requestedPermission.trim();
    if (!setSessionPermission(sessionId, permission)) return { ok: false, permission };
    return { ok: true, permission };
  }

  /**
   * Model selection failed after the session existed. The harness exposes no
   * session remove/delete RPC (its session controller offers list/search/create/
   * selectModel/modelCatalog/rename/fork/prompt/updateQueue/cancel/attachment/
   * page/projections/openWorkspacePath only), so the orphan session is returned
   * to the caller instead of being cleaned up silently.
   */
  function answerModelFailure(res, sessionId, message) {
    sendJson(res, 500, {
      ok: false,
      sessionId,
      model: null,
      cleanup: "unavailable",
      error:
        "model selection failed for the new session; session was created in the Web UI " +
        "but no task was sent and it was not cleaned up automatically (the harness " +
        "offers no session delete/remove RPC): " + message,
    });
  }

  /** Permission preset refused: same orphan session, same "cleanup unavailable" note. */
  function answerPermissionFailure(res, sessionId, permission) {
    sendJson(res, 500, {
      ok: false,
      sessionId,
      cleanup: "unavailable",
      error:
        "cannot apply permission preset '" + permission + "' to the new session; " +
        "session was created in the Web UI but no task was sent and it was not " +
        "cleaned up automatically (the harness offers no session delete/remove RPC)",
    });
  }

  /** POST /x/headless : create a session in the web process and prompt it. */
  async function submit(req, res, path) {
    if (req.method !== "POST" || path !== routes.headless) return false;
    if (dshCompatible === false && !allowUnsupported) {
      answerUnsupportedHost(res);
      return true;
    }
    try {
      const input = await readSubmitInput(req, res);
      if (input === void 0) return true;
      await deliverSubmission(res, input);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
    return true;
  }

  /** 409: the host dsh is outside the supported range and the override is off. */
  function answerUnsupportedHost(res) {
    sendJson(res, 409, {
      ok: false,
      dshVersion,
      supportedDsh: deps.supportedDshRange,
      error:
        "host dsh " + dshVersion + " is outside the supported range " + deps.supportedDshRange +
        "; upgrade/downgrade dsh, install a matching plugin version, or set allowUnsupportedDsh=true to override",
    });
  }

  /** Create-or-continue the session, select the model, apply the preset, prompt. */
  async function deliverSubmission(res, input) {
    const target = await resolveTargetSession(input.body, input.cwd, input.workspaceId);
    let model = null;
    if (input.fields.asked) {
      const picked = await selectModelFor(target.sessionId, input.fields);
      if (picked.error !== void 0) {
        answerModelFailure(res, target.sessionId, picked.error);
        return;
      }
      model = picked.model;
    }
    const permission = readPermission(target.sessionId, input.body);
    if (!permission.ok) {
      answerPermissionFailure(res, target.sessionId, permission.permission);
      return;
    }
    await promptSession(target.sessionId, input.body, input.task);
    answerAccepted(res, input, target, model, permission.permission);
  }

  /** One session.prompt call, exactly the shape the /x surface has always sent. */
  async function promptSession(sessionId, body, task) {
    await rpc("session.prompt", {
      requestId: randomUUID(),
      sessionId,
      mode: body.mode === "steer" ? "steer" : "queue",
      content: [{ type: "text", text: task }],
      clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  }

  /** 200: the accepted submission, including the two degraded-path markers. */
  function answerAccepted(res, input, target, model, permission) {
    sendJson(res, 200, {
      ok: true,
      sessionId: target.sessionId,
      agentPreset: target.agentPreset,
      permission,
      model,
      // reused=true 表示这次真的追加到了已有会话；调用方可据此判断历史是否延续。
      reused: target.reused,
      // 仅在请求带了 sessionId 但会话已不存在时出现：本次退化为新建会话。
      ...(target.reuseFallback === null ? {} : { replyToSession: target.reuseFallback }),
      // Present only on the degraded path: no workspace id means the
      // session was created with a bare cwd and will not show up in the
      // Web UI sidebar, so the caller can tell it apart from success.
      ...(input.workspaceId === void 0 ? { workspace: "unresolved" } : {}),
    });
  }

  // ── GET /x/headless/history ─────────────────────────────────────────────
  //
  // GET /x/headless/history?sessionId=...&max=... : the RAW records the
  // turn poller sees. A2A could not resolve a finished turn on a Desktop
  // host while /status on the same session showed it, and both go through
  // readHistory — so expose the underlying records verbatim (turn, step,
  // type, seq) instead of a mapped projection that drops them.
  async function history(req, res, path, url) {
    if (req.method !== "GET" || path !== routes.history) return false;
    const sid = url.searchParams.get("sessionId");
    if (!sid) {
      sendJson(res, 400, { ok: false, error: "missing sessionId" });
      return true;
    }
    const maxRaw = Number(url.searchParams.get("max"));
    const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(maxRaw, 2000) : 400;
    try {
      const page = await readHistory(sid, max);
      const records = (page.events || []).map(mapHistoryRecord);
      const turns = records.filter((r) => r.type === "turn/end").map((r) => r.turn);
      sendJson(res, 200, {
        ok: true,
        sessionId: sid,
        count: records.length,
        hasMore: !!page.hasMore,
        maxTurn: turns.length > 0 ? Math.max(...turns) : 0,
        turns,
        records,
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
    return true;
  }

  /** Log numbers may be absent; anything non-finite reads as null. */
  function finiteOrNull(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  /** One RAW history record, flattened once (pager may wrap it in {event}). */
  function mapHistoryRecord(record) {
    const ev = record.event || record;
    const data = ev.data && typeof ev.data === "object" ? ev.data : {};
    return {
      type: ev.type,
      seq: ev.seq,
      turn: finiteOrNull(ev.turn ?? data.turn),
      step: finiteOrNull(ev.step ?? data.step),
      reason: data.reason === void 0 ? null : data.reason,
    };
  }

  // ── GET /x/headless/status ──────────────────────────────────────────────
  async function status(req, res, path, url) {
    if (req.method !== "GET" || path !== routes.status) return false;
    const sid = url.searchParams.get("sessionId");
    if (!sid) {
      sendJson(res, 400, { ok: false, error: "missing sessionId" });
      return true;
    }
    try {
      const page = await readHistory(sid, 60);
      const events = (page.events || []).map((e) => {
        const ev = e.event || e;
        return { type: ev.type, seq: ev.seq, time: ev.time, data: ev.data };
      });
      sendJson(res, 200, {
        ok: true,
        sessionId: sid,
        events,
        hasMore: !!page.hasMore,
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
    }
    return true;
  }

  // ── GET /x/headless/events ──────────────────────────────────────────────
  /** Open the SSE response head and the 2 s client retry hint. */
  function openEventStream(res) {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write("retry: 2000\n\n");
  }

  /**
   * Watch the socket and write only while it is still there.
   *
   * A client that hangs up must stop the poll loop. res.writableEnded only says
   * "this end called end()" — it stays false when the PEER disconnects, which is
   * the normal way an SSE consumer stops ("curl -N … | head", Ctrl-C, a browser
   * tab close). Measured before the fix: after an abort the loop kept calling
   * readHistory and writing to a dead socket until the process ended, leaking
   * one timer plus a monotonic seen set per interruption.
   */
  function watchClient(req, res) {
    let clientGone = false;
    const markGone = () => {
      clientGone = true;
    };
    req.on("close", markGone);
    res.on("close", markGone);
    const alive = () => !clientGone && !res.destroyed && !res.writableEnded;
    return {
      alive,
      /** Write only while the socket is still there; a failed write means gone. */
      send(chunk) {
        if (!alive()) return false;
        return res.write(chunk) !== false;
      },
      /** Undo the listeners and close the response. */
      release() {
        req.off("close", markGone);
        res.off("close", markGone);
        if (!res.writableEnded) res.end();
      },
    };
  }

  /** Write one page of unseen frames; true when a turn/end showed up. */
  function writeFrames(page, seen, send) {
    let ended = false;
    for (const e of page.events || []) {
      const ev = e.event || e;
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      const frame = { type: ev.type, seq: ev.seq, time: ev.time, data: ev.data };
      send("data: " + JSON.stringify(frame) + "\n\n");
      if (ev.type === "turn/end") ended = true;
    }
    return ended;
  }

  /**
   * Bail out of the sleep as soon as the peer leaves: waiting a full poll
   * interval here would keep a dead client's timer alive.
   */
  function sleepUntilClose(req, res, intervalMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      timer.unref?.();
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      req.once("close", stop);
      res.once("close", stop);
    });
  }

  /** GET /x/headless/events?sessionId=...  (SSE live stream, poll-based) */
  async function events(req, res, path, url) {
    if (req.method !== "GET" || path !== routes.events) return false;
    const sid = url.searchParams.get("sessionId");
    if (!sid) {
      sendJson(res, 400, { ok: false, error: "missing sessionId" });
      return true;
    }
    openEventStream(res);
    const seen = new Set();
    let sawEnd = false;
    let drain = 0;
    const client = watchClient(req, res);
    try {
      while (client.alive()) {
        const page = await readHistory(sid, 40);
        if (writeFrames(page, seen, client.send)) {
          sawEnd = true;
          drain = 0;
        }
        if (sawEnd) {
          drain += 1;
          if (drain >= 3) {
            client.send("data: " + JSON.stringify({ type: "stream/end", sessionId: sid }) + "\n\n");
            break;
          }
        }
        await sleepUntilClose(req, res, config.pollIntervalMs);
      }
    } catch {
      // stream ends on error; client can fall back to /status
    } finally {
      client.release();
    }
    return true;
  }

  /**
   * 按原来的 if 链顺序分派：命中返回 true（响应已发出），全部不命中返回 false。
   *
   * 这层存在的唯一理由是让 index.js 的 handler 只留「两道门 → health → 分派 →
   * 404」，从而把复杂度留在每个端点自己的函数里。
   */
  async function dispatch(req, res, url) {
    const path = url.pathname;
    if (await restart(req, res, path)) return true;
    if (await instances(req, res, path)) return true;
    if (await active(req, res, path)) return true;
    if (await adopt(req, res, path)) return true;
    if (await cancel(req, res, path)) return true;
    if (await submit(req, res, path)) return true;
    if (await history(req, res, path, url)) return true;
    if (await status(req, res, path, url)) return true;
    if (await events(req, res, path, url)) return true;
    return false;
  }

  return { active, adopt, cancel, dispatch, events, history, instances, restart, status, submit };
}
