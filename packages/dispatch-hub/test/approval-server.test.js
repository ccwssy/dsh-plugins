/**
 * 审批面「登记表 → HTTP 语义」单测 —— 不再自己起监听。
 *
 * 0.1.0 这份测试用 `startApprovalServer()` 起一个独立端口，验鉴权与状态码；
 * 0.2.0 起那套 HTTP 实现整个搬进了 `dsh-dispatch-hub`（同一个端口、同一份
 * `authorizeRequest`/`rejectForgedRequest`），本包只剩纯函数：
 *
 *   `createApprovalRegistry({pending})` → `{ list, stats, settled, decide }`
 *
 * **真接线的端到端测试在 `dsh-dispatch-hub/approvals-host.test.mjs`**：那里起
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
import { ERROR_INVALID_OUTCOME, ERROR_SETTLED, ERROR_UNKNOWN, PendingApprovals, PendingError } from '../lib/approval/pending.js';
import { createApprovalRegistry, statusForError } from '../lib/approval/registry.js';

const quiet = { warn() {} };

/** 造一张登记表。 */
function makePending(options = {}) {
    return new PendingApprovals({
        timeoutMs: options.timeoutMs ?? 5000,
        retentionMs: 60000,
        logger: quiet,
    });
}

/**
 * 造一条待决记录（真走 `open`，id 来源与超时都按生产路径）。
 *
 * `overrides.session === null` = 非会话来源（没有 `sessionId`）。
 */
function openOne(pending, overrides = {}) {
    const session = overrides.session !== undefined ? overrides.session : { id: overrides.sessionId ?? 's-1', log: [] };
    return pending.open({
        agent: session === null ? undefined : { session },
        toolName: overrides.toolName ?? 'write',
        callId: overrides.callId,
    });
}

test('statusForError 把三类回填失败映射成可判读的状态码', () => {
    assert.equal(statusForError(new PendingError(ERROR_UNKNOWN, 'x')), 404);
    assert.equal(statusForError(new PendingError(ERROR_SETTLED, 'x')), 409);
    assert.equal(statusForError(new PendingError(ERROR_INVALID_OUTCOME, 'x')), 400);
    assert.equal(statusForError(new Error('boom')), 500, '非登记表错误一律 500');
    assert.equal(statusForError('not even an error'), 500);
});

test('registry 只暴露宿主需要的方法（其余一概不外泄）', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    assert.deepEqual(Object.keys(registry).sort(), ['decide', 'list', 'settled', 'stats']);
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

// ── 0.3.0：`GET /approvals` 新增 retained 明细 ───────────────────────────

test('stats() 展开带出 retained 明细，且老字段逐字不变', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    registry.decide({ id: record.id, outcome: 'allowed-once' });
    const stats = registry.stats();
    assert.equal(stats.pendingCount, 0);
    assert.equal(stats.retainedCount, 1, 'retainedCount 仍是数字，语义不变');
    assert.equal(typeof stats.retainedCount, 'number');
    assert.equal(Array.isArray(stats.retained), true);
    assert.equal(stats.retained.length, 1);
    assert.deepEqual(stats.retained[0], {
        id: record.id,
        toolName: 'write',
        outcome: 'allowed-once',
        decidedBy: 'master',
        settledAt: pending.lookup(record.id).settledAt,
        sessionId: 's-1',
        callId: null,
    });
    assert.equal('pending' in stats, false, 'stats 里仍不许有 pending 键');
    pending.close();
});

test('settled() 与 stats().retained 同源同序', () => {
    // 时钟必须可控：同一毫秒收尾的两条 settledAt 相等，顺序就无从断言。
    let now = 1000;
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 60000, now: () => now, logger: quiet });
    const registry = createApprovalRegistry({ pending });
    const first = openOne(pending, { sessionId: 's-1' });
    registry.decide({ id: first.id, outcome: 'rejected' });
    now += 10;
    const second = openOne(pending, { sessionId: 's-2' });
    registry.decide({ id: second.id, outcome: 'allowed-once' });
    assert.deepEqual(registry.settled(), registry.stats().retained);
    assert.deepEqual(registry.settled().map((item) => item.id), [second.id, first.id], '最新在前');
    pending.close();
});

test('超时结局经 registry 可读：outcome=rejected 且 decidedBy=timeout', async () => {
    const pending = makePending({ timeoutMs: 40 });
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    await record.promise;
    const [first] = registry.settled();
    assert.equal(first.id, record.id);
    assert.equal(first.outcome, 'rejected');
    assert.equal(first.decidedBy, 'timeout');
    pending.close();
});

test('retained 明细随 retentionMs 清理，retainedCount 同步', async () => {
    let now = 1000;
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 1000, now: () => now, logger: quiet });
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    registry.decide({ id: record.id, outcome: 'rejected' });
    assert.equal(registry.stats().retainedCount, 1);
    assert.equal(registry.stats().retained.length, 1);
    now += 5000;
    const after = registry.stats();
    assert.equal(after.retainedCount, 0);
    assert.equal(after.retained.length, 0);
    pending.close();
});

test('retained 明细不泄密：无 token、无密码、无文件正文', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending);
    registry.decide({ id: record.id, outcome: 'rejected' });
    const text = JSON.stringify(registry.stats().retained);
    for (const forbidden of ['token', 'password', 'secret', 'escalate sandbox']) {
        assert.equal(text.includes(forbidden), false, '明细里不许出现 ' + forbidden);
    }
    pending.close();
});

// ── 0.3.1：`retained` 补出归属（approval-attrib） ────────────────────────

test('attrib：retained 里 sessionId / callId 与同一 id 的 pending 快照一致', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending, { sessionId: 'sess-attrib', callId: 'call-attrib' });
    const before = registry.list().find((item) => item.id === record.id);
    registry.decide({ id: record.id, outcome: 'allowed-once' });
    const [after] = registry.stats().retained;
    assert.equal(after.id, before.id);
    assert.equal(after.sessionId, before.sessionId);
    assert.equal(after.callId, before.callId);
    assert.equal(after.sessionId, 'sess-attrib');
    assert.equal(after.callId, 'call-attrib');
    pending.close();
});

test('attrib：callId 缺失 → null 且字段存在；sessionId 缺失 → "" 且字段存在', () => {
    const pending = makePending();
    const registry = createApprovalRegistry({ pending });
    const noCall = openOne(pending, { sessionId: 'sess-nocall' });
    const noSession = openOne(pending, { session: null, callId: 'call-nosession' });
    registry.decide({ id: noCall.id, outcome: 'allowed-once' });
    registry.decide({ id: noSession.id, outcome: 'rejected' });
    const byId = new Map(registry.stats().retained.map((item) => [item.id, item]));
    const callEntry = byId.get(noCall.id);
    const sessionEntry = byId.get(noSession.id);
    assert.equal('callId' in callEntry, true, '字段必须存在');
    assert.equal(callEntry.callId, null);
    assert.equal(callEntry.sessionId, 'sess-nocall');
    assert.equal('sessionId' in sessionEntry, true, '字段必须存在');
    assert.equal(sessionEntry.sessionId, '');
    assert.equal(sessionEntry.callId, 'call-nosession');
    pending.close();
});

test('attrib：超时收尾经 registry 也带归属（超时路径不许漏）', async () => {
    const pending = makePending({ timeoutMs: 40 });
    const registry = createApprovalRegistry({ pending });
    const record = openOne(pending, { sessionId: 'sess-timeout', callId: 'call-timeout' });
    await record.promise;
    const [first] = registry.stats().retained;
    assert.equal(first.id, record.id);
    assert.equal(first.decidedBy, 'timeout');
    assert.equal(first.sessionId, 'sess-timeout');
    assert.equal(first.callId, 'call-timeout');
    pending.close();
});
