/**
 * 审批面「登记表 → HTTP 语义」单测 —— 不再自己起监听。
 *
 * 0.1.0 这份测试用 `startApprovalServer()` 起一个独立端口，验鉴权与状态码；
 * 0.2.0 起那套 HTTP 实现整个搬进了 `dsh-web-submit`（同一个端口、同一份
 * `authorizeRequest`/`rejectForgedRequest`），本包只剩纯函数：
 *
 *   `createApprovalRegistry({pending})` → `{ list, stats, decide }`
 *
 * **真接线的端到端测试在 `dsh-web-submit/approvals-host.test.mjs`**：那里起
 * 真监听、发真请求，验 401 / 415 / 403 / 404 / 409 与未挂载时的 404。
 * 两层分开，是因为本包不该反向依赖宿主包（跨包相对路径一独立安装就断）。
 *
 * 这里锁的是**状态码口径**与**登记表语义**：404 与 409 必须可区分（前者
 * 「这个 id 从来不存在」，后者「你晚了」），混成一个主控就无法判断自己
 * 的回执是慢了还是 id 填错了。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_INVALID_OUTCOME, ERROR_SETTLED, ERROR_UNKNOWN, PendingApprovals, PendingError } from '../lib/pending.js';
import { createApprovalRegistry, statusForError } from '../lib/registry.js';

const quiet = { warn() {} };

/** 造一张登记表。 */
function makePending(options = {}) {
    return new PendingApprovals({
        timeoutMs: options.timeoutMs ?? 5000,
        retentionMs: 60000,
        logger: quiet,
    });
}

/** 造一条待决记录（真走 `open`，id 来源与超时都按生产路径）。 */
function openOne(pending, overrides = {}) {
    return pending.open({
        agent: { session: { id: overrides.sessionId ?? 's-1', log: [] } },
        toolName: overrides.toolName ?? 'write',
    });
}

test('statusForError 把三类回填失败映射成可判读的状态码', () => {
    assert.equal(statusForError(new PendingError(ERROR_UNKNOWN, 'x')), 404);
    assert.equal(statusForError(new PendingError(ERROR_SETTLED, 'x')), 409);
    assert.equal(statusForError(new PendingError(ERROR_INVALID_OUTCOME, 'x')), 400);
    assert.equal(statusForError(new Error('boom')), 500, '非登记表错误一律 500');
    assert.equal(statusForError('not even an error'), 500);
});

test('registry 只暴露宿主需要的三个方法', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    assert.deepEqual(Object.keys(registry).sort(), ['decide', 'list', 'stats']);
    pending.close();
});

test('createApprovalRegistry 对不像登记表的输入直接抛（接线错误要在挂载期炸）', () => {
    assert.throws(() => createApprovalRegistry({}), /PendingApprovals/);
    assert.throws(() => createApprovalRegistry({ pending: { listPending() {}, stats() {} } }), /PendingApprovals/);
    assert.equal(createApprovalRegistry({ pending: makePending() }).list().length, 0);
});

test('list() 给出待决快照，stats() 不含 pending 键（不许覆盖列表）', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    const list = registry.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, record.id);
    assert.equal(list[0].toolName, 'write');
    const stats = registry.stats();
    assert.equal(stats.pendingCount, 1);
    assert.equal('pending' in stats, false, 'stats 里不许有 pending 键');
    pending.close();
});

test('A3：decide(allowed-once) 返回 200 且等待方拿到 allowed-once', async () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    const answer = registry.decide({ id: record.id, outcome: 'allowed-once' });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.ok, true);
    assert.equal(answer.body.approval.outcome, 'allowed-once');
    assert.equal(answer.body.approval.decidedBy, 'master');
    assert.equal(await record.promise, 'allowed-once');
    pending.close();
});

test('A4：decide(rejected) 返回 200 且等待方拿到 rejected', async () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    const answer = registry.decide({ id: record.id, outcome: 'rejected' });
    assert.equal(answer.status, 200);
    assert.equal(await record.promise, 'rejected');
    pending.close();
});

test('A5：已收尾再回填 409 且带终态，不静默吞掉', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    registry.decide({ id: record.id, outcome: 'rejected' });
    const again = registry.decide({ id: record.id, outcome: 'allowed-once' });
    assert.equal(again.status, 409);
    assert.equal(again.body.ok, false);
    assert.equal(again.body.error.code, 'approval-settled');
    assert.equal(again.body.error.outcome, 'rejected');
    assert.equal(again.body.error.decidedBy, 'master');
    pending.close();
});

test('未知 id 回填 404，与「已收尾」可区分', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const answer = registry.decide({ id: 'nope', outcome: 'rejected' });
    assert.equal(answer.status, 404);
    assert.equal(answer.body.error.code, 'approval-unknown');
    pending.close();
});

test('非法 outcome 返回 400，且不会把记录弄脏', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    const answer = registry.decide({ id: record.id, outcome: 'cancelled' });
    assert.equal(answer.status, 400);
    assert.equal(answer.body.error.code, 'approval-invalid-outcome');
    assert.equal(pending.lookup(record.id).state, 'pending', '非法回填不许改变状态');
    pending.close();
});

test('缺 id / id 非字符串返回 400', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    for (const payload of [{ outcome: 'allowed-once' }, { id: '', outcome: 'rejected' }, { id: 42 }, null, undefined]) {
        const answer = registry.decide(payload);
        assert.equal(answer.status, 400, JSON.stringify(payload));
        assert.equal(answer.body.error.code, 'approval-missing-id');
    }
    pending.close();
});

test('A2 的反向证明：主控不回应由超时兜底，不靠 HTTP 面', async () => {
    const pending = makePending({ timeoutMs: 40 });
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    assert.equal(await record.promise, 'rejected');
    const after = registry.decide({ id: record.id, outcome: 'allowed-once' });
    assert.equal(after.status, 409);
    assert.equal(after.body.error.decidedBy, 'timeout');
    pending.close();
});
