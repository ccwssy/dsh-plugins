/**
 * 回填通道单测 —— 锁死鉴权、伪造闸，以及 A2–A5 的 HTTP 语义。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    authorizeRequest,
    bearerToken,
    constantTimeEqual,
    normalizePrefix,
    rejectForgedRequest,
    startApprovalServer,
    statusForError,
} from '../lib/server.js';
import { ERROR_INVALID_OUTCOME, ERROR_SETTLED, ERROR_UNKNOWN, PendingApprovals, PendingError } from '../lib/pending.js';

const TOKEN = 'test-token-abc123';
const quiet = { warn() {} };

/** 起一个只服务审批面的监听，端口由系统分配。 */
async function boot(t, options = {}) {
    const pending = options.pending ?? new PendingApprovals({
        timeoutMs: options.timeoutMs ?? 5000,
        retentionMs: 60000,
        logger: quiet,
    });
    const server = startApprovalServer({
        host: '127.0.0.1',
        port: 0,
        token: () => options.token ?? TOKEN,
        pending,
        logger: quiet,
    });
    t.after(async () => {
        await server.close();
        pending.close();
    });
    // 等 listen 真正完成（port 0 时端口要等事件循环走一圈才可读）。
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (server.port > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    if (server.port === 0) throw new Error('listener did not bind: ' + String(server.error?.message ?? 'unknown'));
    const base = 'http://127.0.0.1:' + server.port;
    return { pending, server, base };
}

/** 发一个带 Bearer 的请求。 */
function call(base, path, options = {}) {
    const headers = { ...(options.headers ?? {}) };
    if (options.auth !== false) headers.authorization = 'Bearer ' + (options.token ?? TOKEN);
    if (options.body !== undefined) headers['content-type'] = options.contentType ?? 'application/json';
    return fetch(base + path, {
        method: options.method ?? 'GET',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
}

test('constantTimeEqual 对长短不同的输入也返回 false', () => {
    assert.equal(constantTimeEqual('abc', 'abc'), true);
    assert.equal(constantTimeEqual('abc', 'abd'), false);
    assert.equal(constantTimeEqual('abc', 'abcd'), false);
    assert.equal(constantTimeEqual('', ''), true);
});

test('bearerToken 只认 Bearer 形状', () => {
    assert.equal(bearerToken({ authorization: 'Bearer xx' }), 'xx');
    assert.equal(bearerToken({ authorization: 'bearer xx' }), 'xx');
    assert.equal(bearerToken({ authorization: 'Basic xx' }), '');
    assert.equal(bearerToken({}), '');
    assert.equal(bearerToken(undefined), '');
});

test('authorizeRequest：expected 为空一律拒绝（运行期 token 清空 = 关闭监听面）', () => {
    assert.equal(authorizeRequest({ authorization: 'Bearer ' + TOKEN }, TOKEN), true);
    assert.equal(authorizeRequest({ authorization: 'Bearer ' + TOKEN }, ''), false);
    assert.equal(authorizeRequest({ authorization: 'Bearer wrong' }, TOKEN), false);
    assert.equal(authorizeRequest({}, TOKEN), false);
});

test('rejectForgedRequest：跨源与非法 content-type 必须拦下', () => {
    assert.equal(rejectForgedRequest({ method: 'GET', headers: {} }), undefined);
    const textPlain = rejectForgedRequest({ method: 'POST', headers: { 'content-type': 'text/plain' } });
    assert.equal(textPlain.status, 415);
    const jsonOk = rejectForgedRequest({ method: 'POST', headers: { 'content-type': 'application/json' } });
    assert.equal(jsonOk, undefined);
    const crossSite = rejectForgedRequest({ method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSite.status, 403);
    const nullOrigin = rejectForgedRequest({ method: 'POST', headers: { 'content-type': 'application/json', origin: 'null' } });
    assert.equal(nullOrigin.status, 403);
});

test('normalizePrefix 收敛成单前导斜杠、无尾斜杠', () => {
    assert.equal(normalizePrefix(''), '/approvals');
    assert.equal(normalizePrefix('approvals'), '/approvals');
    assert.equal(normalizePrefix('/approvals/'), '/approvals');
    assert.equal(normalizePrefix('/custom/path//'), '/custom/path');
});

test('statusForError 把三类回填失败映射成可判读的状态码', () => {
    assert.equal(statusForError(new PendingError(ERROR_UNKNOWN, 'x')), 404);
    assert.equal(statusForError(new PendingError(ERROR_SETTLED, 'x')), 409);
    assert.equal(statusForError(new PendingError(ERROR_INVALID_OUTCOME, 'x')), 400);
    assert.equal(statusForError(new Error('boom')), 500);
});

test('GET /approvals 列出待决且必须带 token', async (t) => {
    const { pending, base } = await boot(t);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    const unauthorized = await call(base, '/approvals', { auth: false });
    assert.equal(unauthorized.status, 401);
    const ok = await call(base, '/approvals');
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.ok, true);
    assert.equal(body.pending.length, 1);
    assert.equal(body.pending[0].id, record.id);
    assert.equal(body.pending[0].toolName, 'write');
});

test('A3：POST /approvals/decide allowed-once 后等待方拿到 allowed-once', async (t) => {
    const { pending, base } = await boot(t);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    const response = await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'allowed-once' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.approval.outcome, 'allowed-once');
    assert.equal(body.approval.decidedBy, 'master');
    assert.equal(await record.promise, 'allowed-once');
});

test('A4：POST /approvals/decide rejected 后等待方拿到 rejected', async (t) => {
    const { pending, base } = await boot(t);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    const response = await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'rejected' } });
    assert.equal(response.status, 200);
    assert.equal(await record.promise, 'rejected');
});

test('A5：过期/已收尾回填返回 409 且带终态，不静默吞掉', async (t) => {
    const { pending, base } = await boot(t);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'rejected' } });
    const again = await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'allowed-once' } });
    assert.equal(again.status, 409);
    const body = await again.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'approval-settled');
    assert.equal(body.error.outcome, 'rejected');
    assert.equal(body.error.decidedBy, 'master');
});

test('未知 id 回填返回 404，与「已收尾」可区分', async (t) => {
    const { base } = await boot(t);
    const response = await call(base, '/approvals/decide', { method: 'POST', body: { id: 'nope', outcome: 'rejected' } });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, 'approval-unknown');
});

test('非法 outcome 返回 400，且不会把记录弄脏', async (t) => {
    const { pending, base } = await boot(t);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    const response = await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'cancelled' } });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, 'approval-invalid-outcome');
    assert.equal(pending.lookup(record.id).state, 'pending');
});

test('缺 id 返回 400', async (t) => {
    const { base } = await boot(t);
    const response = await call(base, '/approvals/decide', { method: 'POST', body: { outcome: 'allowed-once' } });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, 'approval-missing-id');
});

test('A2 的反向证明：A2 里主控不回应由超时兜底，不靠 HTTP 面', async (t) => {
    const { pending, base } = await boot(t, { timeoutMs: 40 });
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    assert.equal(await record.promise, 'rejected');
    const after = await call(base, '/approvals/decide', { method: 'POST', body: { id: record.id, outcome: 'allowed-once' } });
    assert.equal(after.status, 409);
    const body = await after.json();
    assert.equal(body.error.decidedBy, 'timeout');
});

test('前缀之外的路径一律 404，这个端口上没有别的东西', async (t) => {
    const { base } = await boot(t);
    for (const path of ['/', '/x/headless/health', '/api', '/approvals/../api']) {
        const response = await call(base, path);
        assert.equal(response.status, 404, path + ' 必须 404');
    }
});

test('健康检查不鉴权，且不含任何审批内容', async (t) => {
    const { base } = await boot(t);
    const response = await fetch(base + '/approvals/health');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.plugin, 'dsh-approval-rt');
    assert.equal(body.pending, undefined);
});

test('运行期 token 被清空后监听面关闭（不是敞开）', async (t) => {
    let token = TOKEN;
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const server = startApprovalServer({ host: '127.0.0.1', port: 0, token: () => token, pending, logger: quiet });
    t.after(async () => { await server.close(); pending.close(); });
    for (let attempt = 0; attempt < 100; attempt += 1) {
        if (server.port > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const base = 'http://127.0.0.1:' + server.port;
    assert.equal((await call(base, '/approvals')).status, 200);
    token = '';
    assert.equal((await call(base, '/approvals')).status, 401);
});
