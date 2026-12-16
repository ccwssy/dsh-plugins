/**
 * 接管点单测 —— 锁死三条变异判据（M1/M2/M3）。
 *
 * 用一个假的 waterfall 复刻 cordis 的语义
 * （@deepseek-ai/cordis/lib/index.js:903-918）：监听器按注册顺序从外到内，
 * 不调 next() 就截断，最后一环是兜底。这样能在没有宿主的条件下，
 * 把「谁赢」这件事断得死死的。
 *
 * 通知通路（`createNotifier`）另有一组用例：本机回环起桩接收端，验
 * `Authorization` 头带与不带、以及失败分支的日志脱敏（0.3.3 的 token，
 * 0.3.4 起还有 URL 的 userinfo 与非法原串）。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApprovalRelay, createNotifier, mountApprovalRelay } from '../lib/approval/bridge.js';
import { PendingApprovals } from '../lib/approval/pending.js';

/** 造一个 req。 */
function makeRequest(overrides = {}) {
    return {
        agent: { session: overrides.session ?? { id: 'session-1', log: [] } },
        toolName: overrides.toolName ?? 'write',
        callId: overrides.callId,
        reason: overrides.reason,
        signal: overrides.signal,
    };
}

/**
 * 复刻 cordis 的 waterfall：callbacks 从外到内，fallback 是最内环。
 *
 * @param callbacks - 按注册顺序排列的监听器。
 * @param fallback - 兜底（官方是 () => 'unavailable'）。
 * @param args - 传给监听器的参数。
 */
function waterfall(callbacks, fallback, ...args) {
    const dispatch = () => {
        const callback = callbacks.shift();
        if (callback === undefined) return Promise.resolve(fallback());
        let called = false;
        const next = () => {
            if (called) throw new Error('next() called multiple times');
            called = true;
            return dispatch();
        };
        return Promise.resolve(callback(...args, next));
    };
    return dispatch();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { warn() {} };

/**
 * 起一个本机桩接收端（只 bind 回环，测试绝不连外网）。
 *
 * @param handler - `(req, res) => void`。
 * @returns `{ url, requests, close }`；`requests[i].headers` 即桩收到的请求头。
 */
async function startStub(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
        req.resume();
        requests.push({ method: req.method, headers: req.headers });
        handler(req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}/notify`,
        requests,
        async close() {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

/** 桩的「收下并回 ok」应答。 */
function acceptOk(_req, res) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
}

test('主控回填 allowed-once 后，waterfall 返回 allowed-once（不是 unavailable）', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({ pending, logger: quiet });
    let downstreamCalls = 0;
    const downstream = () => {
        downstreamCalls += 1;
        return new Promise(() => {}); // 模拟「挂着等人点」的 UI 应答者
    };
    const run = waterfall([listener, downstream], () => 'unavailable', makeRequest());
    await sleep(10);
    const [record] = pending.listPending();
    pending.decide(record.id, 'allowed-once');
    assert.equal(await run, 'allowed-once');
    assert.equal(downstreamCalls, 1, '下游必须照常收到请求');
    pending.close();
});

test('主控回填 rejected 后返回 rejected', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({ pending, logger: quiet });
    const run = waterfall([listener], () => 'unavailable', makeRequest());
    await sleep(10);
    pending.decide(pending.listPending()[0].id, 'rejected');
    assert.equal(await run, 'rejected');
    pending.close();
});

test('M2 反向：主控不回应时，超时兜底让 waterfall 在有限时间内收尾', async () => {
    const pending = new PendingApprovals({ timeoutMs: 30, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({ pending, logger: quiet });
    const hanging = () => new Promise(() => {});
    const started = Date.now();
    const outcome = await waterfall([listener, hanging], () => 'unavailable', makeRequest());
    const elapsed = Date.now() - started;
    assert.equal(outcome, 'rejected', '无人回应必须结算为 rejected');
    assert.ok(elapsed >= 25, '必须是超时兜底而非立刻返回，实测 ' + elapsed + 'ms');
    assert.ok(elapsed < 2000, '收尾时间必须有界，实测 ' + elapsed + 'ms');
    pending.close();
});

test('下游 UI 先作答时采纳下游的决定，不再等主控', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener, state } = createApprovalRelay({ pending, logger: quiet });
    const downstream = () => Promise.resolve('rejected');
    const outcome = await waterfall([listener, downstream], () => 'unavailable', makeRequest());
    assert.equal(outcome, 'rejected');
    await sleep(5);
    assert.equal(state.settledByDownstream, 1);
    pending.close();
});

test('下游返回 unavailable 不算决定，插件继续等主控（无头场景的关键判据）', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({ pending, logger: quiet });
    const run = waterfall([listener], () => 'unavailable', makeRequest());
    await sleep(20);
    // 20ms 过去了，如果 unavailable 被当成决定，这里就已经结算成 unavailable 了。
    assert.equal(pending.stats().pendingCount, 1, 'unavailable 之后请求必须仍处在待决');
    pending.decide(pending.listPending()[0].id, 'allowed-once');
    assert.equal(await run, 'allowed-once');
    pending.close();
});

test('下游抛错不拖垮审批：仍然等主控/超时', async () => {
    const warnings = [];
    const logger = { warn: (line) => warnings.push(String(line)) };
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger });
    const { listener } = createApprovalRelay({ pending, logger });
    const failing = () => Promise.reject(new Error('ui exploded'));
    const run = waterfall([listener, failing], () => 'unavailable', makeRequest());
    await sleep(10);
    assert.ok(warnings.some((line) => line.includes('ui exploded')), '下游异常必须留痕');
    pending.decide(pending.listPending()[0].id, 'rejected');
    assert.equal(await run, 'rejected');
    pending.close();
});

test('M3 反向：监听器不接管（直接透传 next）时，下游长期不答会一直挂着', async () => {
    // 这条锁死「为什么必须接管」。如果实现退化成直接透传，
    // 在 UI 应答者挂着不点的部署里，turn 会永久停在 approval/asked。
    const hanging = () => new Promise(() => {});
    const passthrough = (_request, next) => next();
    const race = await Promise.race([
        waterfall([passthrough, hanging], () => 'unavailable', makeRequest()),
        sleep(120).then(() => 'STILL-HANGING'),
    ]);
    assert.equal(race, 'STILL-HANGING', '不接管时应当挂死 —— 这正是本插件要修的现象');
});

test('onPending 回调拿到 R1 快照', async () => {
    const seen = [];
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({
        pending,
        logger: quiet,
        onPending: (snapshot) => seen.push(snapshot),
    });
    const run = waterfall([listener], () => 'unavailable', makeRequest({
        session: { id: 's-9', log: [{ type: 'turn/start', data: {} }, { type: 'approval/asked', data: { id: 'a-9', toolName: 'write' } }] },
        reason: 'escalate sandbox to danger-full-access: 越界',
    }));
    await sleep(10);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].id, 'a-9');
    assert.equal(seen[0].sessionId, 's-9');
    assert.equal(seen[0].requestedMode, 'danger-full-access');
    pending.decide('a-9', 'rejected');
    await run;
    pending.close();
});

test('onPending 抛错不影响审批继续进行', async () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { listener } = createApprovalRelay({
        pending,
        logger: quiet,
        onPending: () => { throw new Error('observer died'); },
    });
    const run = waterfall([listener], () => 'unavailable', makeRequest());
    await sleep(10);
    pending.decide(pending.listPending()[0].id, 'allowed-once');
    assert.equal(await run, 'allowed-once');
    pending.close();
});

test('mountApprovalRelay 用 prepend 注册，且返回可用的 disposer', () => {
    const calls = [];
    const ctx = {
        on(event, handler, options) {
            calls.push({ event, handler, options });
            return () => calls.push({ disposed: true });
        },
    };
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const { dispose, state } = mountApprovalRelay({ ctx, pending, logger: quiet });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].event, 'approval/request');
    assert.equal(calls[0].options.prepend, true, '必须抢占最外层，否则排在永不返回的 UI 后面');
    assert.equal(typeof dispose, 'function');
    assert.equal(state.forwarded, 0);
    pending.close();
});

test('createNotifier 在 url 为空时是空操作', async () => {
    const notify = createNotifier({ url: '' });
    assert.equal(await notify({ id: 'x' }), false);
});

test('createNotifier 不抛：目标不可达时只返回 false', async () => {
    const warnings = [];
    const notify = createNotifier({
        url: 'http://127.0.0.1:1/never',
        timeoutMs: 200,
        logger: { warn: (line) => warnings.push(String(line)) },
    });
    assert.equal(await notify({ id: 'x' }), false);
    assert.ok(warnings.length >= 1);
});

test('带 token：桩收到的 Authorization 恰好是 Bearer <token>', async () => {
    const stub = await startStub(acceptOk);
    try {
        const token = 'n0tify-T0KEN-9f2c';
        const notify = createNotifier({ url: stub.url, timeoutMs: 2000, token, logger: quiet });
        assert.equal(await notify({ id: 'a-1' }), true);
        assert.equal(stub.requests.length, 1);
        assert.equal(stub.requests[0].headers.authorization, `Bearer ${token}`);
        // 其余请求形状不变：仍是 POST JSON。
        assert.equal(stub.requests[0].method, 'POST');
        assert.equal(stub.requests[0].headers['content-type'], 'application/json');
    } finally {
        await stub.close();
    }
});

test('空 token：桩收不到 Authorization 头（与 0.3.2 逐字一致）', async () => {
    const stub = await startStub(acceptOk);
    try {
        for (const token of ['', undefined, null]) {
            const notify = createNotifier({ url: stub.url, timeoutMs: 2000, token, logger: quiet });
            assert.equal(await notify({ id: 'a-2' }), true);
        }
        assert.equal(stub.requests.length, 3);
        for (const request of stub.requests) {
            assert.equal('authorization' in request.headers, false, '空 token 不许加头');
            assert.equal(request.headers['content-type'], 'application/json');
        }
    } finally {
        await stub.close();
    }
});

test('非 2xx：走 warn，且 warn 文本不含 token', async () => {
    const stub = await startStub((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"ok":false,"error":"unauthorized"}');
    });
    const warnings = [];
    try {
        const token = 'n0tify-T0KEN-9f2c';
        const notify = createNotifier({
            url: stub.url,
            timeoutMs: 2000,
            token,
            logger: { warn: (line) => warnings.push(String(line)) },
        });
        assert.equal(await notify({ id: 'a-3' }), false);
        assert.ok(warnings.some((line) => line.includes('HTTP 401')), '失败必须留痕');
        assert.ok(warnings.every((line) => !line.includes(token)), 'warn 里不许出现 token 明文');
    } finally {
        await stub.close();
    }
});

test('超时：走 warn，且 warn 文本不含 token', async () => {
    // 桩收到请求但不回应 —— 触发 AbortSignal.timeout。
    const stub = await startStub(() => {});
    const warnings = [];
    try {
        const token = 'n0tify-T0KEN-9f2c';
        const notify = createNotifier({
            url: stub.url,
            timeoutMs: 50,
            token,
            logger: { warn: (line) => warnings.push(String(line)) },
        });
        assert.equal(await notify({ id: 'a-4' }), false);
        assert.ok(warnings.some((line) => line.includes('notify failed')), '失败必须留痕');
        assert.ok(warnings.every((line) => !line.includes(token)), 'warn 里不许出现 token 明文');
    } finally {
        await stub.close();
    }
});

test('B1：URL 带 userinfo 时，失败 warn 里凭据整段换成 ***（B3 第一条）', async () => {
    // 不用桩也不用网络：fetch 在构造请求阶段就拒掉带凭据的 URL，
    // 那条错误消息正是 0.3.3 把密码拼进日志的路径。
    const warnings = [];
    const user = 'rt-operator';
    const password = 'n0tify-PASS-7d1e';
    const notify = createNotifier({
        url: `http://${user}:${password}@127.0.0.1:1/notify`,
        timeoutMs: 200,
        logger: { warn: (line) => warnings.push(String(line)) },
    });
    assert.equal(await notify({ id: 'u-1' }), false);
    assert.ok(warnings.length >= 1, '失败必须留痕');
    const text = warnings.join('\n');
    assert.equal(text.includes(password), false, 'warn 里不许出现 URL 的密码');
    assert.equal(text.includes(user), false, 'userinfo 整段都脱敏，用户名也不留');
    assert.ok(text.includes('***@'), '要保留可诊断的脱敏形态（协议 + ***@ + 主机:端口 + 路径）');
});

test('B2：URL 解析失败时不回显原串，只报 <无法解析>（B3 第二条）', async () => {
    const warnings = [];
    const raw = 'http://[::bad';
    const notify = createNotifier({
        url: raw,
        timeoutMs: 200,
        logger: { warn: (line) => warnings.push(String(line)) },
    });
    assert.equal(await notify({ id: 'u-2' }), false);
    assert.ok(warnings.length >= 1, '失败必须留痕');
    const text = warnings.join('\n');
    assert.equal(text.includes(raw), false, '不得把解析不了的原始 URL 整条拼进 warn');
    assert.ok(text.includes('<无法解析>'), '给一个明确的可诊断标记，不静默');
});

test('createApprovalRelay 拒绝没有登记表', () => {
    assert.throws(() => createApprovalRelay({}), /pending registry/);
});
