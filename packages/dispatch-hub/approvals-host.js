/**
 * dsh-dispatch-hub —— `/approvals` 前缀的宿主（零新增端口）。
 *
 * 为什么有这个文件：`dsh-approval-rt` 要把无人值守会话里的沙箱升权审批
 * 送到**另一台机器**上的主控手里，而本进程里唯一跨机可达的监听是
 * `a2a-server.js` 开的那个。给审批面再开一个监听就等于多一个端口、多一份
 * token、多一份伪造闸 —— 用户明确否决了这个做法。所以审批挂在既有监听上，
 * 作为它的第二个路由前缀。
 *
 * 职责划分（这一版的核心取舍）：
 *
 *   - **HTTP 面归本包**：路由、状态码、JSON 读写。因为监听本来就归本包。
 *   - **审批状态归 `dsh-approval-rt`**：待决表、id 来源、超时、404/409 区分。
 *     它通过 {@link createApprovalsHost} 的 `mount()` 把自己的登记表挂上来。
 *   - **鉴权与伪造闸不在这里**：`a2a-server.js` 在请求进到本模块之前就已经
 *     跑过它自己的 `authorizeRequest` 与 `rejectForgedRequest`，所以
 *     `/approvals` 与 `/a2a` 是**同一份实现**在把关，不存在第二份。
 *
 * 没挂载任何登记表时这里什么都不路由：只装 dispatch-hub 而不装审批插件时，
 * `/approvals/*` 一律 404 —— 这个前缀在有人挂载之前根本不存在（R4）。
 *
 * @author 小鱼2
 */
import { pluginVersion } from "./a2a.js";

/** 其他插件 `inject` 这个服务名来拿到挂载点。 */
export const APPROVALS_SERVICE_NAME = "webSubmitApprovals";

/** 审批面在独立监听上的路径前缀。 */
export const APPROVALS_PREFIX = "/approvals";

/** 单次回填的请求体上限：只有几个短字段，64 KiB 已很宽裕。 */
const MAX_DECIDE_BODY_BYTES = 65_536;

/** 登记表必须提供的三个方法。少一个就是接线错误，不是运行时容错。 */
const REQUIRED_METHODS = ["list", "stats", "decide"];

/**
 * 建一个挂载点。
 *
 * @param options.logger - 告警接收者，默认 console。
 * @param options.getTransport - `() => 监听句柄 | null`。句柄是
 *   `startA2AServer` 的返回值；它的 `error` 一旦被置位说明绑定失败，
 *   {@link createApprovalsHost} 的 `available()` 就返回 false。
 * @returns 挂载点对象；调用方用 `ctx.provide(APPROVALS_SERVICE_NAME, host)` 暴露它。
 */
export function createApprovalsHost(options = {}) {
  const logger = options.logger ?? console;
  const getTransport =
    typeof options.getTransport === "function" ? options.getTransport : () => null;
  /** 当前挂着的登记表；null = 没人挂载 = 这段前缀不存在。 */
  let registry = null;

  const warn = (message) => {
    try {
      logger.warn("dsh-dispatch-hub approvals: " + message);
    } catch {
      // 日志永远不能影响请求处理
    }
  };

  /**
   * 有没有一条真能把决定送回去的监听？
   *
   * 这是 R4 的判据：监听没起来就不能接管 `approval/request` —— 接管了却没
   * 回填通道，会把宿主原本「立即 unavailable」的明确失败拖成一次等满超时的
   * 假挂起。判断放在调用方（审批插件）那里，因为它才是决定要不要接管的人。
   *
   * @returns true 表示监听在跑且没报绑定错误。
   */
  function available() {
    const transport = getTransport();
    if (transport === null || transport === void 0) return false;
    return transport.error === null || transport.error === void 0;
  }

  /**
   * 把一份审批登记表挂到这个前缀上。
   *
   * 同一时刻只允许一份：两个插件抢同一个前缀必然是配置事故，静默让后者
   * 覆盖前者只会让主控看到一份「自己不知道是谁填的」待决列表。
   *
   * @param candidate - `{ list(), stats(), decide(payload) }`。
   * @returns `{ ok: true, prefix, dispose }` 或 `{ ok: false, reason }`。
   * @throws 当登记表缺方法时（接线错误要在挂载期炸，不要等到第一次请求）。
   */
  function mount(candidate) {
    if (candidate === null || typeof candidate !== "object") {
      throw new Error("mount() needs an approval registry object");
    }
    for (const method of REQUIRED_METHODS) {
      if (typeof candidate[method] !== "function") {
        throw new Error("the approval registry is missing '" + method + "()'");
      }
    }
    if (registry !== null) return { ok: false, reason: "already-mounted" };
    registry = candidate;
    warn("mounted at " + APPROVALS_PREFIX);
    return {
      ok: true,
      prefix: APPROVALS_PREFIX,
      dispose: () => {
        if (registry === candidate) registry = null;
      },
    };
  }

  /** 摘下登记表；此后 `/approvals/*` 又变回 404。 */
  function unmount() {
    registry = null;
  }

  /** 当前挂着的登记表，没挂载时为 null。 */
  function attachment() {
    return registry;
  }

  /** 是否有可路由的前缀（= 有人挂载）。 */
  function mounted() {
    return registry !== null;
  }

  /** 挂载状态，供诊断与 health 使用。 */
  function status() {
    return {
      prefix: APPROVALS_PREFIX,
      mounted: registry !== null,
      available: available(),
    };
  }

  /**
   * `GET /approvals/health` 的应答体 —— **免鉴权**。
   *
   * 探活要能在没有密钥的情况下问「这个面上线了吗」，所以这里只回活性与
   * 挂载状态，不含任何待决 id、会话 id、工具名。
   *
   * @returns 纯 JSON 应答体。
   */
  function healthBody() {
    return {
      ok: true,
      plugin: "dsh-dispatch-hub",
      routePrefix: "/a2a",
      prefix: APPROVALS_PREFIX,
      mounted: registry !== null,
      version: pluginVersion(),
    };
  }

  /**
   * 处理一条落在审批前缀下的请求。
   *
   * 调用方（`a2a-server.js`）已经过了 Bearer token 与伪造闸，这里只决定
   * **该跑哪一个审批动作**。
   *
   * @param context - `{ req, res, path, readBody, sendJson }`。
   * @returns true 表示这里应答了；false 表示没人挂载、调用方继续找路由（最终 404）。
   */
  async function dispatch(context) {
    const { req, res, path, readBody, sendJson } = context;
    if (registry === null) return false;
    const method = String(req.method ?? "").toUpperCase();
    const suffix = path.slice(APPROVALS_PREFIX.length);

    if (suffix === "" || suffix === "/") {
      if (method !== "GET") {
        sendJson(res, 405, { ok: false, error: "method not allowed; use GET" });
        return true;
      }
      // `stats()` 刻意不含 `pending` 键：下面的展开会把列表覆盖成一个数字，
      // 主控就只看到一个计数而拿不到待决项（0.1.0 实测踩过）。
      const stats = registry.stats();
      sendJson(res, 200, { ok: true, pending: registry.list(), ...stats });
      return true;
    }

    if (suffix === "/decide") {
      if (method !== "POST") {
        sendJson(res, 405, { ok: false, error: "method not allowed; use POST" });
        return true;
      }
      if (typeof readBody !== "function") {
        sendJson(res, 500, { ok: false, error: "internal error" });
        return true;
      }
      let payload;
      try {
        payload = await readBody(req, MAX_DECIDE_BODY_BYTES);
      } catch {
        sendJson(res, 400, {
          ok: false,
          error: { code: "approval-bad-body", message: "body must be JSON" },
        });
        return true;
      }
      let answer;
      try {
        answer = await registry.decide(payload);
      } catch (error) {
        warn("decide failed: " + String((error && error.message) || error));
        sendJson(res, 500, { ok: false, error: "internal error" });
        return true;
      }
      sendJson(res, answer.status, answer.body);
      return true;
    }

    // 前缀内的其它路径（含 /approvals/health，它由调用方在鉴权前先应答）。
    sendJson(res, 404, { ok: false, error: "not found" });
    return true;
  }

  return {
    name: APPROVALS_SERVICE_NAME,
    prefix: APPROVALS_PREFIX,
    maxDecideBodyBytes: MAX_DECIDE_BODY_BYTES,
    available,
    mount,
    unmount,
    attachment,
    mounted,
    status,
    healthBody,
    dispatch,
  };
}

/**
 * `path` 是不是那条**免鉴权**的探活路径。
 *
 * 与 `/a2a/health` 同一个口径：探活只回活性，不含内容，所以放在鉴权之前。
 * 没挂载时必须返回 false —— 否则未启用的部署上这个路径会「存在」，B6 就破了。
 *
 * @param host - {@link createApprovalsHost} 的返回值。
 * @param path - 已解析的 pathname。
 * @returns true 表示这是可应答的探活请求。
 */
export function isApprovalsHealthPath(host, path) {
  if (host === null || host === void 0 || !host.mounted()) return false;
  return path === host.prefix + "/health";
}

/**
 * `path` 是不是落在审批前缀下（挂载后才算数）。
 *
 * @param host - {@link createApprovalsHost} 的返回值。
 * @param path - 已解析的 pathname。
 * @returns true 表示这条请求归审批面处理。
 */
export function isApprovalsPath(host, path) {
  if (host === null || host === void 0 || !host.mounted()) return false;
  const prefix = host.prefix;
  return path === prefix || path.startsWith(prefix + "/");
}
