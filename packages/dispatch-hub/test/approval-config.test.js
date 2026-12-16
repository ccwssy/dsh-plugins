/**
 * 配置与「要不要接管」判据单测 —— 锁死 R4（装而未启用时行为不变）。
 *
 * 0.2.0 起配置里没有端口也没有 token：审批面挂在 `dsh-dispatch-hub` 的监听上，
 * 于是「有没有回填通道」这个问题改由宿主回答（`host.available()`），
 * 本包只负责拿到那个答案后决定要不要接管 `approval/request`。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    Config,
    DEFAULT_CONFIG,
    MAX_NOTIFY_TOKEN_LENGTH,
    normalizeName,
    normalizeRange,
    normalizeToken,
    normalizeUrl,
    resolveConfig,
} from '../lib/approval/config.js';

test('默认配置：超时 120s、终态保留 10min、服务名固定', () => {
    assert.equal(DEFAULT_CONFIG.timeoutMs, 120000);
    assert.equal(DEFAULT_CONFIG.retentionMs, 600000);
    assert.equal(DEFAULT_CONFIG.serviceName, 'webSubmitApprovals');
    assert.equal(DEFAULT_CONFIG.enabled, true);
});

test('0.2.0 起配置里不再有端口与 token 字段（自开监听已退役）', () => {
    for (const key of ['listenPort', 'listenHost', 'token', 'tokenEnv']) {
        assert.equal(key in DEFAULT_CONFIG, false, key + ' 必须随 0.1.0 一起删除');
        assert.equal(key in resolveConfig({ listenPort: 19913, token: 'x' }), false, key + ' 不许被归一化进来');
    }
});

test('resolveConfig 对空/垃圾输入回退默认值', () => {
    for (const input of [undefined, null, {}, 'x', 42]) {
        const resolved = resolveConfig(input);
        assert.equal(resolved.timeoutMs, 120000);
        assert.equal(resolved.enabled, true);
        assert.equal(resolved.serviceName, 'webSubmitApprovals');
    }
});

test('normalizeName 只收合法标识符，其余回退默认（服务名写错会静默不工作）', () => {
    assert.equal(normalizeName('webSubmitApprovals', 'fallback'), 'webSubmitApprovals');
    assert.equal(normalizeName('  x_1 ', 'fallback'), 'x_1');
    assert.equal(normalizeName('has-dash', 'fallback'), 'fallback');
    assert.equal(normalizeName('1abc', 'fallback'), 'fallback');
    assert.equal(normalizeName(42, 'fallback'), 'fallback');
    assert.equal(normalizeName('', 'fallback'), 'fallback');
});

test('normalizeRange 越界与非数字回退默认值', () => {
    assert.equal(normalizeRange(5000, 120000, 1000, 3600000), 5000);
    assert.equal(normalizeRange(1, 120000, 1000, 3600000), 120000);
    assert.equal(normalizeRange(Number.NaN, 120000, 1000, 3600000), 120000);
    assert.equal(normalizeRange(Number.POSITIVE_INFINITY, 120000, 1000, 3600000), 120000);
    assert.equal(normalizeRange('5000', 120000, 1000, 3600000), 120000);
});

test('normalizeUrl 接受空串与 http(s)，其余抛错（静默忽略等于没配）', () => {
    assert.equal(normalizeUrl(''), '');
    assert.equal(normalizeUrl(undefined), '');
    assert.equal(normalizeUrl('https://example.test/hook'), 'https://example.test/hook');
    assert.throws(() => normalizeUrl('not a url'), /notifyUrl/);
    assert.throws(() => normalizeUrl('ftp://example.test/'), /http\/https/);
});

test('normalizeToken 只收非空无空白字符串，其余抛清晰错误（默认不含明文）', () => {
    assert.equal(normalizeToken(undefined), '');
    assert.equal(normalizeToken(null), '');
    assert.equal(normalizeToken(''), '');
    assert.equal(normalizeToken('   '), '');
    assert.equal(normalizeToken('  abc123  '), 'abc123');
    assert.throws(() => normalizeToken(42), /notifyToken 必须是字符串/);
    assert.throws(() => normalizeToken('a b'), /空白/);
    assert.throws(() => normalizeToken('a\nb'), /空白/);
    assert.throws(() => normalizeToken('x'.repeat(MAX_NOTIFY_TOKEN_LENGTH + 1)), /长度/);
    assert.equal(normalizeToken('x'.repeat(MAX_NOTIFY_TOKEN_LENGTH)).length, MAX_NOTIFY_TOKEN_LENGTH);
});

test('notifyToken 默认是空串，且默认值里没有明文凭据', () => {
    assert.equal(DEFAULT_CONFIG.notifyToken, '');
    assert.equal(resolveConfig({}).notifyToken, '');
    assert.equal(resolveConfig({ notifyToken: 'k-1' }).notifyToken, 'k-1');
    assert.equal(MAX_NOTIFY_TOKEN_LENGTH, 512);
});

test('Config 校验：类型错误给出 issues，正确输入给出归一化值', () => {
    const badTimeout = Config['~standard'].validate({ timeoutMs: 1 });
    assert.ok(Array.isArray(badTimeout.issues));
    const badEnabled = Config['~standard'].validate({ enabled: 'yes' });
    assert.ok(Array.isArray(badEnabled.issues));
    const badUrl = Config['~standard'].validate({ notifyUrl: 'nope' });
    assert.ok(Array.isArray(badUrl.issues));
    const badService = Config['~standard'].validate({ serviceName: 'has-dash' });
    assert.ok(Array.isArray(badService.issues));
    const good = Config['~standard'].validate({ timeoutMs: 30000 });
    assert.equal(good.issues, undefined);
    assert.equal(good.value.timeoutMs, 30000);
    assert.equal(good.value.serviceName, 'webSubmitApprovals');
});

test('Config 校验 notifyToken：坏值给 issues（且 issue 文本不回显 token）', () => {
    const secret = 'leaky-token-value';
    for (const bad of [123, `${secret} tail`, 'x'.repeat(MAX_NOTIFY_TOKEN_LENGTH + 1)]) {
        const result = Config['~standard'].validate({ notifyToken: bad });
        assert.ok(Array.isArray(result.issues), '坏 notifyToken 必须在校验期报出来');
        for (const issue of result.issues) {
            assert.equal(String(issue.message).includes(secret), false, 'issue 文本不许回显 token');
        }
    }
    const good = Config['~standard'].validate({ notifyToken: '  ok-token  ' });
    assert.equal(good.issues, undefined);
    assert.equal(good.value.notifyToken, 'ok-token');
});
