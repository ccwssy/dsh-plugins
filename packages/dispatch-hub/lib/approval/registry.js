/**
 * 审批登记表 → HTTP 语义的适配层。
 *
 * 0.1.0 里这个角色由 `lib/server.js` 兼任：它自己 `createServer`、自己校验
 * Bearer token、自己建伪造闸。用户否决了「为审批再开一个端口」之后，那两件事
 * 都归 `dsh-dispatch-hub` 的独立监听所有了 —— 同一份 `authorizeRequest`、
 * 同一份 `rejectForgedRequest`，不存在第二份实现。
 *
 * 于是这里只剩「把一次回填翻译成一个状态码」这一件事：`{status, body}`。
 * 路由、鉴权、请求体读取、JSON 写出全在宿主那边，本模块不碰任何 `req`/`res`。
 *
 * 状态码口径与 0.1.0 逐条一致（主控靠状态码判读，不靠文案）：
 *
 * | HTTP | `error.code` | 含义 |
 * |---|---|---|
 * | 200 | — | 回填生效 |
 * | 400 | `approval-invalid-outcome` | outcome 不是 allowed-once / rejected |
 * | 400 | `approval-missing-id` | 缺 `body.id` |
 * | 404 | `approval-unknown` | 从未见过这个 id |
 * | 409 | `approval-settled` | 已收尾（含超时），带终态 |
 *
 * **404 与 409 必须分开**：前者是「这个 id 从来不存在」，后者是「你晚了」。
 * 混成一个错误码，主控就无法判断自己的回执是慢了还是 id 填错了。
 *
 * @author 小鱼2
 */
import { PendingError, describeSettled } from './pending.js';

/** 宿主挂载点要求的三个方法名（见 dispatch-hub 的 `approvals-host.js`）。 */
export const REGISTRY_METHODS = Object.freeze(['list', 'stats', 'decide']);

/**
 * 把回填失败翻译成 HTTP 状态码。
 *
 * @param error - 任意错误。
 * @returns 404 / 409 / 400 之一；非登记表错误一律 500。
 */
export function statusForError(error) {
    if (!(error instanceof PendingError)) return 500;
    switch (error.code) {
        case 'approval-unknown':
            return 404;
        case 'approval-settled':
            return 409;
        case 'approval-invalid-outcome':
            return 400;
        default:
            return 500;
    }
}

/** 统一的失败应答体；`code` 稳定，`message` 只供人读。 */
function failure(error) {
    return {
        status: statusForError(error),
        body: {
            ok: false,
            error: {
                code: error instanceof PendingError ? error.code : 'approval-internal',
                message: String(error?.message ?? error),
                outcome: error?.outcome ?? null,
                decidedBy: error?.decidedBy ?? null,
            },
        },
    };
}

/**
 * 把一张待决登记表包装成宿主可挂载的 registry。
 *
 * 只暴露宿主需要的那三个方法 —— 登记表本身的 API 不外泄，宿主也就没有机会
 * 绕过本模块的状态码口径。
 *
 * @param options.pending - {@link PendingApprovals} 实例。
 * @returns `{ list, stats, settled, decide }`。
 * @throws 当 `pending` 不像一张登记表时（接线错误要在挂载期炸）。
 */
export function createApprovalRegistry(options = {}) {
    const pending = options.pending;
    if (pending === null || typeof pending !== 'object'
        || typeof pending.listPending !== 'function'
        || typeof pending.listSettled !== 'function'
        || typeof pending.stats !== 'function'
        || typeof pending.decide !== 'function') {
        throw new Error('createApprovalRegistry needs a PendingApprovals instance');
    }

    return {
        /** 当前待决列表（给 `GET /approvals`）。 */
        list() {
            return pending.listPending();
        },

        /**
         * 建表统计。
         *
         * 刻意不含 `pending` 键：宿主会把 `stats()` 展开进应答体，同名键会
         * 静默把待决**列表**覆盖成一个数字。
         *
         * `retained` 明细走这里而不是新开一个方法，是因为宿主只展开
         * `list()` 与 `stats()`（`approvals-host.js`）—— 明细必须由这两者之一
         * 带出去，否则外部消费方永远读不到 `decidedBy`。
         */
        stats() {
            return { ...pending.stats(), retained: pending.listSettled() };
        },

        /**
         * 已收尾明细（按 `settledAt` 倒序，最新在前）。
         *
         * `outcome` 只有 `allowed-once` / `rejected` 两种取值，超时与主控回填
         * 在它上面分不开；来源信息在 `decidedBy` 里，只能靠这份明细外泄。
         */
        settled() {
            return pending.listSettled();
        },

        /**
         * 回填一个决定。
         *
         * @param payload - 请求体，形如 `{ id, outcome }`。
         * @returns `{ status, body }`，由宿主原样写出。
         */
        decide(payload) {
            const id = typeof payload?.id === 'string' ? payload.id.trim() : '';
            if (id === '') {
                return {
                    status: 400,
                    body: {
                        ok: false,
                        error: { code: 'approval-missing-id', message: 'body.id is required' },
                    },
                };
            }
            try {
                const record = pending.decide(id, payload?.outcome);
                return { status: 200, body: { ok: true, approval: describeSettled(record) } };
            } catch (error) {
                return failure(error);
            }
        },
    };
}
