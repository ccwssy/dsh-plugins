/**
 * 登记表与 id 解析的单测 —— 锁死「回填一定要打中那一条」。
 *
 * 这里断言的不是「函数存在」，而是需求书 R1/R2/R3/A5 的判据本身：
 * 超时必须收尾、终态再回填必须报错、unavailable 不算决定。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DECISION_OUTCOMES,
    ERROR_INVALID_OUTCOME,
    ERROR_SETTLED,
    ERROR_UNKNOWN,
    PendingApprovals,
    PendingError,
    describeRequest,
    findApprovalId,
    parseRequestedMode,
} from '../lib/pending.js';

/** 造一个最小的 `approval/request` req。 */
function makeRequest(overrides = {}) {
    const session = overrides.session ?? { id: 'session-1', log: [] };
    return {
        agent: { session },
        toolName: overrides.toolName ?? 'write',
        callId: overrides.callId,
        reason: overrides.reason,
        signal: overrides.signal,
        ...(overrides.extra ?? {}),
    };
}

/** 造一条会话事件。 */
function evt(type, data) {
    return { type, data };
}

test('DECISION_OUTCOMES 只含两种决定，不含 cancelled/unavailable', () => {
    assert.deepEqual([...DECISION_OUTCOMES], ['allowed-once', 'rejected']);
});

test('findApprovalId 取日志尾部未 decided 的那条 approval/asked', () => {
    const log = [
        evt('turn/start', { turn: 1 }),
        evt('approval/asked', { id: 'a-1', toolName: 'write', callId: 'c-1' }),
        evt('approval/decided', { id: 'a-1', outcome: 'rejected' }),
        evt('approval/asked', { id: 'a-2', toolName: 'write', callId: 'c-2' }),
    ];
    const id = findApprovalId({ log }, { toolName: 'write', callId: 'c-2' });
    assert.equal(id, 'a-2');
});

test('findApprovalId 跳过已 decided 的同名请求', () => {
    const log = [
        evt('turn/start', { turn: 1 }),
        evt('approval/asked', { id: 'a-1', toolName: 'write' }),
        evt('approval/decided', { id: 'a-1', outcome: 'allowed-once' }),
    ];
    assert.equal(findApprovalId({ log }, { toolName: 'write' }), '');
});

test('findApprovalId 不跨 turn：上一轮的 asked 不会被认成本次', () => {
    const log = [
        evt('approval/asked', { id: 'stale', toolName: 'write' }),
        evt('turn/end', { turn: 1 }),
        evt('turn/start', { turn: 2 }),
    ];
    assert.equal(findApprovalId({ log }, { toolName: 'write' }), '');
});

test('findApprovalId 在日志不可读时返回空串（调用方回退自造 id）', () => {
    assert.equal(findApprovalId(undefined, { toolName: 'write' }), '');
    assert.equal(findApprovalId({}, { toolName: 'write' }), '');
    assert.equal(findApprovalId({ log: 'nope' }, { toolName: 'write' }), '');
});

test('findApprovalId 对 callId 不一致的 asked 不认', () => {
    const log = [evt('turn/start', {}), evt('approval/asked', { id: 'a-9', toolName: 'write', callId: 'other' })];
    assert.equal(findApprovalId({ log }, { toolName: 'write', callId: 'mine' }), '');
});

test('parseRequestedMode 认得沙箱升权理由，认不出返回 null', () => {
    assert.equal(parseRequestedMode('escalate sandbox to danger-full-access: need to write P:'), 'danger-full-access');
    assert.equal(parseRequestedMode('escalate sandbox to workspace-write: x'), 'workspace-write');
    assert.equal(parseRequestedMode('something else'), null);
    assert.equal(parseRequestedMode(undefined), null);
});

test('open 用官方 approval/asked 的 id，缺失时自造并与官方区分', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const session = { id: 's-1', log: [evt('turn/start', {}), evt('approval/asked', { id: 'a-real', toolName: 'write' })] };
    const record = pending.open(makeRequest({ session }));
    try {
        assert.equal(record.id, 'a-real');
        assert.equal(record.idSource, 'approval-asked');
    } finally {
        pending.close();
    }
    const other = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const fallback = other.open(makeRequest({ session: { id: 's-2', log: [] } }));
    try {
        assert.equal(fallback.idSource, 'local');
        assert.ok(fallback.id.startsWith('local-'));
    } finally {
        other.close();
    }
});

test('describeRequest 覆盖 R1 的六个字段', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const session = { id: 's-1', log: [evt('turn/start', {}), evt('approval/asked', { id: 'a-real', toolName: 'write', callId: 'c-1' })] };
    const record = pending.open(makeRequest({
        session,
        callId: 'c-1',
        reason: 'escalate sandbox to danger-full-access: 越界写 P:',
    }));
    try {
        const snapshot = describeRequest(record);
        assert.equal(snapshot.sessionId, 's-1');
        assert.equal(snapshot.toolName, 'write');
        assert.equal(snapshot.callId, 'c-1');
        assert.equal(snapshot.reason, 'escalate sandbox to danger-full-access: 越界写 P:');
        assert.equal(snapshot.requestedMode, 'danger-full-access');
        assert.equal(snapshot.id, 'a-real');
        assert.equal(snapshot.timeoutMs, 5000);
    } finally {
        pending.close();
    }
});

test('decide(allowed-once) 收尾并把 outcome 交给等待方', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    const settled = pending.decide(record.id, 'allowed-once');
    try {
        assert.equal(settled.state, 'settled');
        assert.equal(settled.outcome, 'allowed-once');
        assert.equal(settled.decidedBy, 'master');
        assert.equal(await record.promise, 'allowed-once');
    } finally {
        pending.close();
    }
});

test('decide(rejected) 同样能收尾', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    pending.decide(record.id, 'rejected');
    try {
        assert.equal(await record.promise, 'rejected');
    } finally {
        pending.close();
    }
});

test('A5：对已收尾的请求回填报 approval-settled 并带终态', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    pending.decide(record.id, 'rejected');
    try {
        assert.throws(
            () => pending.decide(record.id, 'allowed-once'),
            (error) => {
                assert.ok(error instanceof PendingError);
                assert.equal(error.code, ERROR_SETTLED);
                assert.equal(error.outcome, 'rejected');
                assert.equal(error.decidedBy, 'master');
                return true;
            },
        );
    } finally {
        pending.close();
    }
});

test('A5：未知 id 回填报 approval-unknown，不与已收尾混为一谈', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    try {
        assert.throws(
            () => pending.decide('does-not-exist', 'rejected'),
            (error) => error.code === ERROR_UNKNOWN,
        );
    } finally {
        pending.close();
    }
});

test('非决定取值（cancelled/unavailable）回填报 approval-invalid-outcome', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        for (const bad of ['cancelled', 'unavailable', 'allow', '', undefined]) {
            assert.throws(
                () => pending.decide(record.id, bad),
                (error) => error.code === ERROR_INVALID_OUTCOME,
            );
        }
        // 记录仍是待决：非法回填不能把它弄脏。
        assert.equal(pending.lookup(record.id).state, 'pending');
    } finally {
        pending.close();
    }
});

test('R3：没人回应时超时兜底判 rejected', async () => {
    const pending = new PendingApprovals({ timeoutMs: 20, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        assert.equal(await record.promise, 'rejected');
        const settled = pending.lookup(record.id);
        assert.equal(settled.decidedBy, 'timeout');
        assert.equal(settled.state, 'settled');
    } finally {
        pending.close();
    }
});

test('R3：超时后再回填必须报 settled，不能假装生效', async () => {
    const pending = new PendingApprovals({ timeoutMs: 20, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        await record.promise;
        assert.throws(
            () => pending.decide(record.id, 'allowed-once'),
            (error) => error.code === ERROR_SETTLED && error.decidedBy === 'timeout',
        );
    } finally {
        pending.close();
    }
});

test('下游先作答时，主控回填报 settled 且归因 downstream', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        pending.settle(record.id, 'rejected', 'downstream');
        assert.equal(await record.promise, 'rejected');
        assert.throws(
            () => pending.decide(record.id, 'allowed-once'),
            (error) => error.code === ERROR_SETTLED && error.decidedBy === 'downstream',
        );
    } finally {
        pending.close();
    }
});

test('settle 幂等：第二次调用返回 false，不覆盖首次结果', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        assert.equal(pending.settle(record.id, 'allowed-once', 'master'), true);
        assert.equal(pending.settle(record.id, 'rejected', 'timeout'), false);
        assert.equal(await record.promise, 'allowed-once');
        assert.equal(pending.lookup(record.id).decidedBy, 'master');
    } finally {
        pending.close();
    }
});

test('isDecision 只认三种真决定，unavailable 不算', () => {
    assert.equal(PendingApprovals.isDecision('allowed-once'), true);
    assert.equal(PendingApprovals.isDecision('rejected'), true);
    assert.equal(PendingApprovals.isDecision('cancelled'), true);
    assert.equal(PendingApprovals.isDecision('unavailable'), false);
    assert.equal(PendingApprovals.isDecision(undefined), false);
});

test('listPending 只列待决，不含已收尾', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const first = pending.open(makeRequest({ session: { id: 's-1', log: [] } }));
    const second = pending.open(makeRequest({ session: { id: 's-2', log: [] } }));
    try {
        pending.decide(first.id, 'rejected');
        const list = pending.listPending();
        assert.equal(list.length, 1);
        assert.equal(list[0].id, second.id);
        assert.equal(pending.stats().pendingCount, 1);
        assert.equal(pending.stats().retainedCount, 2);
    } finally {
        pending.close();
    }
});

test('close 把剩余待决以 cancelled 收尾，不会留下悬空 promise', async () => {
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    pending.close();
    assert.equal(await record.promise, 'cancelled');
    assert.equal(pending.lookup(record.id).decidedBy, 'shutdown');
    assert.throws(() => pending.open(makeRequest()), /closed/);
});

test('请求方 signal 中止时同步收尾为 cancelled', async () => {
    const controller = new AbortController();
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 60000 });
    const record = pending.open(makeRequest({ signal: controller.signal }));
    try {
        controller.abort();
        assert.equal(await record.promise, 'cancelled');
        assert.equal(pending.lookup(record.id).decidedBy, 'abort');
    } finally {
        pending.close();
    }
});

test('终态记录过保留期后被清掉', async () => {
    let now = 1000;
    const pending = new PendingApprovals({
        timeoutMs: 60000,
        retentionMs: 1000,
        now: () => now,
    });
    const record = pending.open(makeRequest());
    pending.decide(record.id, 'rejected');
    await record.promise;
    now += 5000;
    assert.equal(pending.stats().retainedCount, 0);
    assert.throws(() => pending.lookup(record.id), (error) => error.code === ERROR_UNKNOWN);
    pending.close();
});

// ── 0.3.0：已收尾明细（approval-settled） ───────────────────────────────

test('listSettled：超时收尾的明细里 decidedBy=timeout，outcome 仍是 rejected', async () => {
    const pending = new PendingApprovals({ timeoutMs: 20, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        await record.promise;
        const [first] = pending.listSettled();
        assert.equal(first.id, record.id);
        assert.equal(first.toolName, 'write');
        assert.equal(first.outcome, 'rejected', 'outcome 契约不变：超时也是 rejected');
        assert.equal(first.decidedBy, 'timeout');
        assert.equal(first.settledAt, pending.lookup(record.id).settledAt);
    } finally {
        pending.close();
    }
});

test('listSettled：主控回填的明细里 decidedBy=master', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest());
    try {
        pending.decide(record.id, 'allowed-once');
        const [first] = pending.listSettled();
        assert.equal(first.id, record.id);
        assert.equal(first.outcome, 'allowed-once');
        assert.equal(first.decidedBy, 'master');
    } finally {
        pending.close();
    }
});

test('listSettled：按 settledAt 倒序，最新在前；只含已收尾', () => {
    let now = 1000;
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 60000, now: () => now });
    const older = pending.open(makeRequest({ session: { id: 's-1', log: [] } }));
    now += 10;
    const newer = pending.open(makeRequest({ session: { id: 's-2', log: [] } }));
    const stillPending = pending.open(makeRequest({ session: { id: 's-3', log: [] } }));
    try {
        pending.decide(older.id, 'rejected');
        now += 10;
        pending.decide(newer.id, 'allowed-once');
        const list = pending.listSettled();
        assert.deepEqual(list.map((item) => item.id), [newer.id, older.id], '最新收尾的排第一');
        assert.equal(list.some((item) => item.id === stillPending.id), false, '待决项不在明细里');
    } finally {
        pending.close();
    }
});

test('listSettled：明细只给结局五字段，不带审批正文', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000 });
    const record = pending.open(makeRequest({
        reason: 'escalate sandbox to danger-full-access: 需要写到会话 cwd 之外',
    }));
    try {
        pending.decide(record.id, 'rejected');
        const [first] = pending.listSettled();
        assert.deepEqual(Object.keys(first).sort(), ['decidedBy', 'id', 'outcome', 'settledAt', 'toolName']);
        assert.equal(JSON.stringify(first).includes('escalate sandbox'), false, '明细里不许有正文');
        assert.equal(JSON.stringify(first).includes('session'), false, '明细里不许有会话 id');
    } finally {
        pending.close();
    }
});

test('listSettled：过 retentionMs 后明细消失，与 retainedCount 同步', async () => {
    let now = 1000;
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 1000, now: () => now });
    const record = pending.open(makeRequest());
    try {
        pending.decide(record.id, 'rejected');
        assert.equal(pending.listSettled().length, 1);
        assert.equal(pending.stats().retainedCount, 1);
        now += 5000;
        assert.equal(pending.listSettled().length, 0, '明细必须随保留期一起消失');
        assert.equal(pending.stats().retainedCount, 0, '计数必须同步下降');
    } finally {
        pending.close();
    }
});

test('listSettled：shutdown / abort 收尾同样可读，归因不丢', () => {
    const controller = new AbortController();
    const pending = new PendingApprovals({ timeoutMs: 60000, retentionMs: 60000 });
    const record = pending.open(makeRequest({ signal: controller.signal }));
    controller.abort();
    try {
        const [first] = pending.listSettled();
        assert.equal(first.id, record.id);
        assert.equal(first.outcome, 'cancelled');
        assert.equal(first.decidedBy, 'abort');
    } finally {
        pending.close();
    }
});
