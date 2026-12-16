/**
 * 待决审批登记表 —— 本插件的状态核心。
 *
 * 三条不变量，全部来自需求书：
 *
 *  1. **不挂死**（R3）：每条待决都有一个有限超时；超时以 `rejected` 收尾，
 *     等待方一定拿到确定结果。
 *  2. **不静默**（R2/A5）：已收尾的记录再回填一律报错并带上终态，
 *     绝不假装生效。
 *  3. **不串味**：id 取自官方 `approval/asked` 事件，回填打中的就是那一条。
 *
 * @author 小鱼2
 */

/** 合法的回填取值：只允许这两种。`cancelled` / `unavailable` 不是「决定」。 */
export const DECISION_OUTCOMES = Object.freeze(['allowed-once', 'rejected']);

/**
 * 一个决定能算作「下游已作答」的取值集合。
 *
 * `unavailable` 刻意不在集合里：它表示「下游没有人能决定这件事」，
 * 不是「有人拒绝了」。把它当决定会让本插件在无头进程上永远轮不到开口。
 */
const DECIDED_OUTCOMES = Object.freeze(['allowed-once', 'rejected', 'cancelled']);

/** 回填失败的错误分类。主控靠 code 判读，不靠中文文案。 */
export const ERROR_UNKNOWN = 'approval-unknown';
export const ERROR_SETTLED = 'approval-settled';
export const ERROR_INVALID_OUTCOME = 'approval-invalid-outcome';

/** 回填被拒时抛的错误，带稳定的 `code` 与终态信息。 */
export class PendingError extends Error {
    /**
     * @param code - 上面三个常量之一。
     * @param message - 人读文案。
     * @param detail - 附加字段（`outcome` / `decidedBy` / `settledAt`）。
     */
    constructor(code, message, detail = {}) {
        super(message);
        this.name = 'PendingError';
        this.code = code;
        Object.assign(this, detail);
    }
}

/**
 * 从会话日志里找出本次审批的**官方 id**。
 *
 * `ApprovalService.request()` 先 `session.append('approval/asked', {id, ...})`
 * 再走 waterfall（`dsh-user-approval/lib/index.js:156-163`），所以监听器进来时
 * 那条事件已经在 `session.log` 里了。用它自己的 id 回填，语义上就绑定在
 * 官方审计对上，而不是另造一个旁路编号。
 *
 * 关联规则：从日志尾部往前，跳过已有 `approval/decided` 的 id，第一条
 * `toolName` 相同（且 `callId` 一致）的 `approval/asked` 就是它。
 *
 * @param session - 发起请求的 live Session（`request.agent.session`）。
 * @param request - `approval/request` 的 req。
 * @returns 官方 id；日志不可读或对不上时返回空串（调用方回退自造 id）。
 */
export function findApprovalId(session, request) {
    const log = session !== null && typeof session === 'object' && Array.isArray(session.log)
        ? session.log
        : null;
    if (log === null) return '';
    const decided = new Set();
    for (let index = log.length - 1; index >= 0; index -= 1) {
        const event = log[index];
        const type = event?.type;
        if (type === 'approval/decided') {
            const id = event?.data?.id;
            if (typeof id === 'string') decided.add(id);
            continue;
        }
        // 上一轮之前的事件与本轮无关，继续往前扫只会认错。
        if (type === 'turn/start') break;
        if (type !== 'approval/asked') continue;
        const data = event.data ?? {};
        const id = typeof data.id === 'string' ? data.id : '';
        if (id === '' || decided.has(id)) continue;
        if (data.toolName !== request.toolName) continue;
        if (request.callId !== undefined && data.callId !== request.callId) continue;
        return id;
    }
    return '';
}

/**
 * 从申请理由里解析「申请的是什么权限」。
 *
 * 沙箱升权理由的拼法固定（`dsh-sandbox/lib/index.js:178`）：
 * `escalate sandbox to <mode>: <justification>`。解析不出来不算错误 ——
 * 需求书只要求「能推出就行」，所以原文照旧一并给主控。
 *
 * @param reason - 申请理由原文。
 * @returns 目标沙箱模式，或 null。
 */
export function parseRequestedMode(reason) {
    if (typeof reason !== 'string') return null;
    const match = /^escalate sandbox to ([A-Za-z-]+):/.exec(reason.trim());
    return match === null ? null : match[1];
}

/**
 * 拼出给主控的请求快照（R1 的全部字段）。
 * @param record - 内部记录。
 * @returns 纯 JSON 快照。
 */
export function describeRequest(record) {
    return {
        id: record.id,
        idSource: record.idSource,
        sessionId: record.sessionId,
        toolName: record.toolName,
        callId: record.callId ?? null,
        reason: record.reason ?? null,
        requestedMode: record.requestedMode ?? null,
        timeoutMs: record.timeoutMs,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
    };
}

/** 拼出给主控的终态快照。 */
export function describeSettled(record) {
    return {
        ...describeRequest(record),
        state: record.state,
        outcome: record.outcome ?? null,
        decidedBy: record.decidedBy ?? null,
        settledAt: record.settledAt ?? null,
    };
}

/**
 * 待决审批登记表。
 *
 * 一个实例 = 一个进程内的一张表。记录先进 `pending`，被以下四条路径之一
 * 推到终态：主控回填、下游（UI/ACP/SDK）作答、超时、请求方中止。
 */
export class PendingApprovals {
    /**
     * @param options.timeoutMs - 每条待决的存活上限。
     * @param options.retentionMs - 终态记录保留时长（过期回填与未知请求靠它区分）。
     * @param options.notify - `async (record) => void`，新待决时的推送回调（可选）。
     * @param options.now - 时钟，默认 `Date.now`。
     * @param options.logger - 日志接收者，默认 console。
     */
    constructor(options = {}) {
        this.timeoutMs = options.timeoutMs;
        this.retentionMs = options.retentionMs;
        this.notify = typeof options.notify === 'function' ? options.notify : null;
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this.logger = options.logger ?? console;
        /** id -> 记录。终态记录也留在这里，直到过了保留期。 */
        this.records = new Map();
        this.timers = new Set();
        this.closed = false;
    }

    /**
     * 登记一条待决审批并开始计时。
     *
     * @param request - `approval/request` 的 req（`agent` / `toolName` / `callId` / `reason` / `signal`）。
     * @param id - 回填标识；空串时自动生成。
     * @returns 记录（含 `promise`：随首次收尾而结算，值为 outcome）。
     */
    open(request, id) {
        if (this.closed) throw new Error('dispatch-hub: this PendingApprovals instance is closed');
        this.#prune();
        const session = request?.agent?.session;
        const officialId = typeof id === 'string' && id !== '' ? id : findApprovalId(session, request);
        const record = {
            id: officialId !== '' ? officialId : `local-${Math.random().toString(16).slice(2)}${this.now().toString(16)}`,
            idSource: officialId !== '' ? 'approval-asked' : 'local',
            sessionId: typeof session?.id === 'string' ? session.id : '',
            toolName: typeof request?.toolName === 'string' ? request.toolName : '',
            callId: typeof request?.callId === 'string' ? request.callId : undefined,
            reason: typeof request?.reason === 'string' ? request.reason : undefined,
            requestedMode: parseRequestedMode(request?.reason),
            timeoutMs: this.timeoutMs,
            createdAt: this.now(),
            expiresAt: this.now() + this.timeoutMs,
            state: 'pending',
            outcome: null,
            decidedBy: null,
            settledAt: null,
            promise: null,
            resolve: null,
        };
        const settled = {};
        record.promise = new Promise((resolve) => {
            settled.resolve = resolve;
        });
        record.resolve = settled.resolve;
        this.records.set(record.id, record);

        // 超时兜底（R3）：到点直接判 rejected，turn 拿到确定结果后自己收尾。
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            this.settle(record.id, 'rejected', 'timeout');
        }, this.timeoutMs);
        if (typeof timer?.unref === 'function') timer.unref();
        this.timers.add(timer);

        // 请求方中止：即使我们还没返回，官方也会按 cancelled 结算，这里同步收尾，
        // 免得留下一条永远不会被真实消费的 pending。
        const signal = request?.signal;
        if (signal !== undefined && typeof signal.addEventListener === 'function') {
            const onAbort = () => this.settle(record.id, 'cancelled', 'abort');
            if (signal.aborted === true) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }

        if (this.notify !== null) {
            // 推送失败不能影响审批本身：主控仍可主动来取。
            Promise.resolve()
                .then(() => this.notify(describeRequest(record)))
                .catch((error) => this.#warn('notify failed for ' + record.id + ': ' + String(error?.message ?? error)));
        }
        return record;
    }

    /**
     * 由主控回填一个决定。
     *
     * @param id - 回填标识。
     * @param outcome - `allowed-once` 或 `rejected`。
     * @returns 收尾后的记录。
     * @throws {PendingError} `approval-invalid-outcome` / `approval-unknown` / `approval-settled`。
     */
    decide(id, outcome) {
        if (!DECISION_OUTCOMES.includes(outcome)) {
            throw new PendingError(
                ERROR_INVALID_OUTCOME,
                `outcome "${String(outcome)}" is not a decision; use one of: ${DECISION_OUTCOMES.join(', ')}`,
                { outcome: outcome ?? null },
            );
        }
        const record = this.lookup(id);
        if (record.state !== 'pending') {
            throw new PendingError(
                ERROR_SETTLED,
                `approval request "${id}" already settled as "${record.outcome}" (by ${record.decidedBy})`,
                { outcome: record.outcome, decidedBy: record.decidedBy, settledAt: record.settledAt },
            );
        }
        this.settle(id, outcome, 'master');
        return record;
    }

    /**
     * 取一条记录（含终态，直到过保留期）。
     * @throws {PendingError} `approval-unknown`。
     */
    lookup(id) {
        this.#prune();
        const key = typeof id === 'string' ? id.trim() : '';
        const record = this.records.get(key);
        if (record === undefined) {
            throw new PendingError(ERROR_UNKNOWN, `unknown approval request "${String(id)}"`, {});
        }
        return record;
    }

    /**
     * 把记录推到终态。**首次生效**，之后的调用一律返回 false ——
     * 四条收尾路径会互相竞争，先到的那个是唯一真相。
     *
     * @param id - 回填标识。
     * @param outcome - 终态取值。
     * @param decidedBy - `master` / `ui` / `timeout` / `abort` / `shutdown`。
     * @returns 本次是否真的收尾了。
     */
    settle(id, outcome, decidedBy) {
        const record = this.records.get(id);
        if (record === undefined || record.state !== 'pending') return false;
        record.state = 'settled';
        record.outcome = outcome;
        record.decidedBy = decidedBy;
        record.settledAt = this.now();
        record.resolve(outcome);
        this.#warn(`settled ${id} as "${outcome}" by ${decidedBy}`);
        return true;
    }

    /** 当前所有待决记录的快照。 */
    listPending() {
        this.#prune();
        const out = [];
        for (const record of this.records.values()) {
            if (record.state === 'pending') out.push(describeRequest(record));
        }
        return out.sort((left, right) => left.createdAt - right.createdAt);
    }

    /**
     * 已收尾明细的快照，按 `settledAt` 倒序（最新在前）。
     *
     * 为什么要有这个：`outcome` 契约不能动（内核只认 `allowed-once` /
     * `rejected`），超时与主控回填在 `outcome` 上无法区分，**来源只在
     * `decidedBy` 里**。没有这份明细，`decidedBy` 就永远出不了进程。
     *
     * 字段是「结局五字段 + 归属两键」：`sessionId` / `callId` 与同一条审批在
     * `pending` 阶段给出的**完全同源**（同一个记录对象，不重新推导），因为
     * 收尾之后消费方还要能回答「这条审批属于哪个会话、哪次工具调用」。
     * 缺值不省略字段：`callId` 缺就是 `null`，`sessionId` 缺就是 `""`——
     * 与 {@link describeRequest} 逐字一致（在 {@link open} 时已归一）。
     * 审批正文（`reason` / `requestedMode`）仍然不出这个门。
     *
     * 保留期与 {@link stats} 的 `retainedCount` 同源：同一个 `#prune()`，
     * 过 `retentionMs` 一起消失，不额外延长。
     */
    listSettled() {
        this.#prune();
        const out = [];
        for (const record of this.records.values()) {
            if (record.state !== 'settled') continue;
            out.push({
                id: record.id,
                toolName: record.toolName,
                outcome: record.outcome,
                decidedBy: record.decidedBy,
                settledAt: record.settledAt,
                sessionId: record.sessionId,
                callId: record.callId ?? null,
            });
        }
        return out.sort((left, right) => right.settledAt - left.settledAt);
    }

    /**
     * 建表统计，供健康检查用。
     *
     * 字段名刻意不叫 `pending`：`GET /approvals` 的应答体里 `pending` 是
     * **待决列表本身**，同名计数字段在展开时会静默覆盖掉列表，主控拿到的
     * 就只是一个数字（实测踩过）。
     */
    stats() {
        this.#prune();
        let pendingCount = 0;
        for (const record of this.records.values()) if (record.state === 'pending') pendingCount += 1;
        return { pendingCount, retainedCount: this.records.size };
    }

    /**
     * 判断下游 waterfall 的返回值算不算「已有人作答」。
     * @param value - `next()` 的结果。
     * @returns true 表示这是真决定，应被采纳。
     */
    static isDecision(value) {
        return DECIDED_OUTCOMES.includes(value);
    }

    /** 关闭：清计时器，剩余待决一律以 cancelled 收尾。 */
    close() {
        this.closed = true;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
        for (const record of [...this.records.keys()]) this.settle(record, 'cancelled', 'shutdown');
    }

    /** 清掉过了保留期的终态记录。 */
    #prune() {
        const cutoff = this.now() - this.retentionMs;
        for (const [id, record] of this.records) {
            if (record.state === 'pending') continue;
            if (record.settledAt !== null && record.settledAt < cutoff) this.records.delete(id);
        }
    }

    #warn(message) {
        try {
            this.logger?.warn?.('dsh-dispatch-hub approvals: ' + message);
        } catch {
            // 日志永远不能影响审批
        }
    }
}
