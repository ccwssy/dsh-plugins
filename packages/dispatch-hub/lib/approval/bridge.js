/**
 * `approval/request` 的接管点 —— 本插件唯一改变宿主行为的地方。
 *
 * 官方机制（`dsh-user-approval/lib/index.js:197-214`）：`decide()` 跑一条
 * waterfall，任何监听器返回一个 outcome 就占住决策位；没人接管则落到
 * 兜底 `() => 'unavailable'`。桌面版另有一个 Web UI 监听器
 * （`dsh-client-ui-approval`），它把请求挂到界面上**等人点**——无人值守时
 * 就永久停在 `approval/asked`，这正是需求书 §1.2 描述的死锁。
 *
 * 本模块的解法是**抢在最前、但同时把链放下去**：
 *
 *   ```
 *   our listener (prepend, 最外层)
 *     ├─ next()  ──> UI / ACP / SDK 照常拿到请求（R4：人工点击仍是合法路径）
 *     └─ 发快照给主控 ──> 主控回填 allowed-once / rejected
 *   谁先给出**决定**谁赢；超时兜底判 rejected（R3）。
 *   ```
 *
 * 关键判据是 {@link DOWNSTREAM_DECISIONS}：`unavailable` **不算**决定。
 * 无头进程里下游立刻返回 unavailable（没有 UI 应答者），如果把 unavailable
 * 当结果就轮不到主控开口了。
 *
 * @author 小鱼2
 */
import { PendingApprovals, describeRequest } from './pending.js';

/**
 * 一次转发的完整生命周期产物，供上层做日志与健康检查。
 *
 * @param options.pending - 登记表。
 * @param options.logger - 日志接收者。
 * @param options.onPending - `(snapshot) => void`，新待决时的旁路观察（可选）。
 * @returns `{ listener, lastError }`；`listener` 直接交给 `ctx.on`。
 */
export function createApprovalRelay(options = {}) {
    const pending = options.pending;
    if (!(pending instanceof PendingApprovals) && typeof pending?.open !== 'function') {
        throw new Error('createApprovalRelay needs a pending registry');
    }
    const logger = options.logger ?? console;
    const onPending = typeof options.onPending === 'function' ? options.onPending : null;
    const onSettled = typeof options.onSettled === 'function'
        ? options.onSettled
        : (options.ctx && typeof options.ctx.emit === 'function'
            ? (payload) => options.ctx.emit('approval/settled', payload)
            : null);
    const state = { forwarded: 0, settledByDownstream: 0, lastError: null };

    /**
     * waterfall 监听器。
     *
     * 刻意写成普通函数（不是箭头函数）：cordis 会把它 bind 到受作用域限制的
     * 载体上，`this` 与请求的 agent 作用域有关，改成箭头函数会丢掉这层绑定。
     *
     * @param request - `approval/request` 的 req。
     * @param next - waterfall 的下一环。
     * @returns 一个合法 outcome。
     */
    function listener(request, next) {
        const record = pending.open(request);
        state.forwarded += 1;
        if (onPending !== null) {
            try {
                onPending(describeRequest(record));
            } catch (error) {
                warn('onPending failed: ' + String(error?.message ?? error));
            }
        }

        // 先把链条放下去：UI / ACP / SDK 必须照常收到这条请求。
        // 下游抛错不改变本插件的行为——错误由官方 decide() 的 catch 归一成
        // unavailable，这里只保证自己不被它带崩。
        let downstream;
        try {
            downstream = Promise.resolve().then(() => next());
        } catch (error) {
            downstream = Promise.reject(error);
        }
        downstream.then(
            (value) => {
                if (!PendingApprovals.isDecision(value)) return;
                state.settledByDownstream += 1;
                pending.settle(record.id, value, 'downstream');
            },
            (error) => {
                state.lastError = String(error?.message ?? error);
                warn(`downstream answerer threw for ${record.id}: ` + state.lastError + ' (waiting for master/timeout)');
            },
        );

        // 唯一出口：记录被某条路径推到终态后 resolve。
        // 三条路径 —— 主控回填 / 下游作答 / 超时兜底 —— 都会走到这里。
        if (onSettled !== null) {
            record.promise.then((outcome) => {
                try {
                    onSettled({
                        sessionId: record.sessionId,
                        approvalId: record.id,
                        callId: record.callId ?? null,
                        toolName: record.toolName,
                        outcome,
                    });
                } catch (error) {
                    warn('onSettled failed: ' + String(error?.message ?? error));
                }
            }, () => {});
        }
        return record.promise;
    }

    function warn(message) {
        try {
            logger?.warn?.('dsh-dispatch-hub approvals: ' + message);
        } catch {
            // 日志不能影响审批
        }
    }

    return { listener, state, pending };
}

/**
 * 把监听器挂到宿主上下文上。
 *
 * `prepend: true` 是必须的：waterfall 外层先执行，不抢占外层就只能排在
 * UI 应答者后面，而后者永不返回，本插件永远轮不到（正是要修的那个死锁）。
 *
 * @param options.ctx - cordis 上下文（需要 `ctx.on`）。
 * @param options.pending - 登记表。
 * @param options.logger - 日志接收者。
 * @returns `{ dispose, state }`。
 */
export function mountApprovalRelay(options = {}) {
    const ctx = options.ctx;
    if (typeof ctx?.on !== 'function') throw new Error('mountApprovalRelay needs ctx.on');
    const relay = createApprovalRelay(options);
    const dispose = ctx.on('approval/request', relay.listener, { prepend: true });
    return { dispose, state: relay.state, relay };
}

/** URL 解析不出来时的替身：只报「解析不了」，绝不回显原串。 */
const UNPARSEABLE_URL = '<无法解析>';

/**
 * 把 URL 降级成可安全写进日志的形态：`http://***@host:port/path`。
 *
 * `notifyUrl` 允许带 userinfo（`http://user:pass@host/path`），而 fetch 的两条
 * 失败消息都会把 URL **原样**拼进去（带凭据 → `Request cannot be constructed
 * from a URL that includes credentials: <原串>`；填错 → `Failed to parse URL
 * from <原串>`），密码与内网拓扑就跟着落进日志。这里只留「协议 + 主机 + 端口
 * + 路径」，够判断是哪一跳出问题，不含凭据；解析不出来时连主机都没有，
 * 只给 {@link UNPARSEABLE_URL}。
 *
 * @param raw - 原始 URL。
 * @returns 脱敏后的形态。
 */
export function redactUrl(raw) {
    let parsed;
    try {
        parsed = new URL(raw);
    } catch {
        return UNPARSEABLE_URL;
    }
    const userinfo = parsed.username !== '' || parsed.password !== '' ? '***@' : '';
    return parsed.protocol + '//' + userinfo + parsed.host + parsed.pathname;
}

/**
 * 把失败消息里的 URL 也过一遍脱敏。
 *
 * 先按本插件持有的原串整条替换（解析不了就换成标记），再用宽匹配兜住
 * 消息里以别的形态出现的 userinfo —— 脱敏不许依赖「fetch 逐字回显」这个
 * 未写进文档的细节。
 *
 * @param message - 原始失败消息。
 * @param raw - 本插件持有的原始 URL。
 * @returns 可直接写进日志的文本。
 */
function scrubUrlInMessage(message, raw) {
    let text = String(message);
    if (raw !== '') text = text.split(raw).join(redactUrl(raw));
    return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, '$1***@');
}

/**
 * 推送请求快照给主控（`notifyUrl`）。
 *
 * 失败**不重试也不抛**：这条通路只是「通知」，主控随时可以主动拉取
 * `GET /approvals`。为一条通知去重试，反而会把审批本身拖慢。
 *
 * @param options.url - 目标地址；空串表示不推送。
 * @param options.timeoutMs - 单次超时。
 * @param options.token - 可选 Bearer 凭据；空串表示**不带** `Authorization` 头。
 * @param options.logger - 日志接收者。
 * @returns `async (snapshot) => boolean`，是否送达。
 */
export function createNotifier(options = {}) {
    const url = typeof options.url === 'string' ? options.url.trim() : '';
    const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : 5000;
    const token = typeof options.token === 'string' ? options.token.trim() : '';
    const logger = options.logger ?? console;
    if (url === '') return async () => false;
    return async function notify(snapshot) {
        // 空 token 时整条 headers 与 0.3.2 逐字一致：不带 Authorization 头，
        // 未配置接收端凭据的老部署行为零变化。
        const headers = { 'content-type': 'application/json' };
        if (token !== '') headers.authorization = 'Bearer ' + token;
        try {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ event: 'approval/request', approval: snapshot }),
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (!response.ok) {
                logger?.warn?.('dsh-dispatch-hub approvals: notify answered HTTP ' + response.status);
                return false;
            }
            return true;
        } catch (error) {
            // 目标地址一律以脱敏形态出现，失败消息也先过一遍脱敏：凭据/内网
            // 地址属于「泄露时最致命、诊断时最不需要」的部分。
            logger?.warn?.(
                'dsh-dispatch-hub approvals: notify failed: ' + redactUrl(url) +
                ' — ' + scrubUrlInMessage(error?.message ?? error, url),
            );
            return false;
        }
    };
}
