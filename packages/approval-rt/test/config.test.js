/**
 * 配置与挂载判据单测 —— 锁死 R4（不装/没配时行为不变）。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    Config,
    DEFAULT_CONFIG,
    hasTransport,
    normalizePort,
    normalizeRange,
    normalizeUrl,
    resolveConfig,
    resolveToken,
} from '../lib/config.js';

test('默认配置：监听关闭、超时 120s、终态保留 10min', () => {
    assert.equal(DEFAULT_CONFIG.listenPort, 0);
    assert.equal(DEFAULT_CONFIG.timeoutMs, 120000);
    assert.equal(DEFAULT_CONFIG.retentionMs, 600000);
    assert.equal(DEFAULT_CONFIG.tokenEnv, 'DSH_APPROVAL_RT_TOKEN');
});

test('resolveConfig 对空/垃圾输入回退默认值', () => {
    for (const input of [undefined, null, {}, 'x', 42]) {
        const resolved = resolveConfig(input);
        assert.equal(resolved.listenPort, 0);
        assert.equal(resolved.timeoutMs, 120000);
        assert.equal(resolved.enabled, true);
    }
});

test('normalizePort 只接受 0..65535 的整数', () => {
    assert.equal(normalizePort(19913), 19913);
    assert.equal(normalizePort(0), 0);
    assert.equal(normalizePort(-1), 0);
    assert.equal(normalizePort(70000), 0);
    assert.equal(normalizePort(12.5), 0);
    assert.equal(normalizePort('8080'), 0);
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

test('resolveToken：配置优先，其次环境变量，都没有则为空', () => {
    const base = resolveConfig({ listenPort: 19913 });
    assert.equal(resolveToken(base, {}), '');
    assert.equal(resolveToken(base, { DSH_APPROVAL_RT_TOKEN: 'from-env' }), 'from-env');
    const withToken = resolveConfig({ listenPort: 19913, token: 'from-config' });
    assert.equal(resolveToken(withToken, { DSH_APPROVAL_RT_TOKEN: 'from-env' }), 'from-config');
});

test('R4：没有监听端口 = 无回填通道 = 不接管', () => {
    assert.equal(hasTransport(resolveConfig({}), { DSH_APPROVAL_RT_TOKEN: 'x' }), false);
    assert.equal(hasTransport(resolveConfig({ listenPort: 19913 }), {}), false, '没有 token 也不接管');
    assert.equal(hasTransport(resolveConfig({ listenPort: 19913 }), { DSH_APPROVAL_RT_TOKEN: 'x' }), true);
    assert.equal(hasTransport(resolveConfig({ enabled: false, listenPort: 19913, token: 't' }), {}), false);
});

test('Config 校验：类型错误给出 issues，正确输入给出归一化值', () => {
    const badPort = Config['~standard'].validate({ listenPort: 99999 });
    assert.ok(Array.isArray(badPort.issues));
    const badTimeout = Config['~standard'].validate({ timeoutMs: 1 });
    assert.ok(Array.isArray(badTimeout.issues));
    const badEnabled = Config['~standard'].validate({ enabled: 'yes' });
    assert.ok(Array.isArray(badEnabled.issues));
    const badUrl = Config['~standard'].validate({ notifyUrl: 'nope' });
    assert.ok(Array.isArray(badUrl.issues));
    const good = Config['~standard'].validate({ listenPort: 19913, timeoutMs: 30000 });
    assert.equal(good.issues, undefined);
    assert.equal(good.value.listenPort, 19913);
    assert.equal(good.value.timeoutMs, 30000);
});
