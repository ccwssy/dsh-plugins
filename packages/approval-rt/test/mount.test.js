/**
 * 挂载路径单测 —— 锁死 R4 的另一半：**没有回填通道就不接管**。
 *
 * 0.2.0 的「有没有回填通道」不再由本包的 `listenPort` 回答，而是由宿主
 * 挂载点回答（`host.available()`：监听没起来 / 绑定失败 → false）。
 * 一旦这里判错，宿主会把原本「立即 unavailable」的明确失败拖成一次等满
 * 超时的假挂起 —— 那是 0.1.0 就写明要避免的退化。
 *
 * @author 小鱼2
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, mountOn } from '../lib/index.js';
import { PendingApprovals } from '../lib/pending.js';
import { createApprovalRegistry } from '../lib/registry.js';

const quiet = { warn() {} };

/**
 * 造一个最小的宿主挂载点（形状同 web-submit 的 `createApprovalsHost()`）。
 *
 * 刻意不 import 宿主包：跨包相对路径在独立安装后会断。
 *
 * @param options.available - `available()` 的返回值。
 * @param options.mountResult - `mount()` 的返回值；省略则真挂载。
 */
function fakeHost(options = {}) {
    let registry = null;
    const calls = [];
    return {
        calls,
        get registry() {
            return registry;
        },
        available: () => options.available ?? true,
        mount(candidate) {
            calls.push('mount');
            if (options.mountResult !== undefined) return options.mountResult;
            registry = candidate;
            return { ok: true, prefix: '/approvals', dispose: () => { registry = null; } };
        },
        unmount() {
            calls.push('unmount');
            registry = null;
        },
        attachment: () => registry,
        mounted: () => registry !== null,
    };
}

/** 造一个假 ctx：只提供本插件用到的两个面（`on` / `effect`）。 */
function fakeCtx(host, options = {}) {
    const registered = [];
    const effects = [];
    const ctx = {
        webSubmitApprovals: host,
        on(event, handler, opts) {
            registered.push({ event, handler, opts });
            return () => registered.push({ disposed: event });
        },
        effect(fn) {
            effects.push(fn);
            return () => {};
        },
    };
    return { ctx, registered, effects };
}

test('R4：宿主没有可用监听时完全不接管审批', () => {
    const host = fakeHost({ available: false });
    const { ctx, registered } = fakeCtx(host);
    apply(ctx, {});
    assert.equal(registered.length, 0, '不接管 = 一个监听器都不挂');
    assert.equal(host.calls.includes('mount'), false, '监听没起来就不许挂载');
});

test('R4：config.enabled = false 时同样不接管', () => {
    const host = fakeHost();
    const { ctx, registered } = fakeCtx(host);
    apply(ctx, { enabled: false });
    assert.equal(registered.length, 0);
    assert.equal(host.calls.length, 0);
});

test('宿主可用时：挂载 registry 并以 prepend 接管 approval/request', () => {
    const host = fakeHost();
    const { ctx, registered, effects } = fakeCtx(host);
    apply(ctx, { timeoutMs: 4000 });
    assert.deepEqual(host.calls, ['mount']);
    assert.ok(host.registry !== null, '必须真的挂上登记表');
    for (const method of ['list', 'stats', 'decide']) {
        assert.equal(typeof host.registry[method], 'function', 'registry 缺 ' + method + '()');
    }
    assert.equal(registered.length, 1);
    assert.equal(registered[0].event, 'approval/request');
    assert.equal(registered[0].opts.prepend, true, '必须抢占最外层，否则排在永不返回的 UI 后面');
    assert.equal(effects.length, 1, '必须注册卸载 effect');
});

test('挂载日志里的 notifyUrl 同样脱敏：userinfo 换成 ***@', () => {
    const host = fakeHost();
    const { ctx, effects } = fakeCtx(host);
    const lines = [];
    const original = process.stderr.write;
    process.stderr.write = (chunk) => {
        lines.push(String(chunk));
        return true;
    };
    try {
        apply(ctx, { notifyUrl: 'http://rt-operator:n0tify-PASS-7d1e@127.0.0.1:1/notify' });
    } finally {
        process.stderr.write = original;
        for (const fn of effects) {
            const disposer = fn();
            if (typeof disposer === 'function') disposer();
        }
    }
    const text = lines.join('');
    assert.ok(text.includes('mounted:'), '挂载日志仍要留痕');
    assert.equal(text.includes('n0tify-PASS-7d1e'), false, '启动日志不许回显 notifyUrl 的凭据');
    assert.equal(text.includes('rt-operator'), false, 'userinfo 整段都脱敏');
    assert.ok(text.includes('http://***@127.0.0.1:1/notify'), '诊断信息保留到 协议+主机+路径');
});

test('挂载失败（已被别人占）时不接管，也不留半截状态', () => {
    const host = fakeHost({ mountResult: { ok: false, reason: 'already-mounted' } });
    const { ctx, registered } = fakeCtx(host);
    apply(ctx, {});
    assert.equal(host.calls.filter((c) => c === 'mount').length, 1);
    assert.equal(registered.length, 0, '挂不上去就一个监听器都不许挂');
});

test('服务形状不对（没 mount()）时不接管，不抛', () => {
    const { ctx, registered } = fakeCtx({ available: () => true });
    assert.doesNotThrow(() => apply(ctx, {}));
    assert.equal(registered.length, 0);
});

test('卸载 effect：先摘监听器，再摘登记表', () => {
    const order = [];
    const host = {
        available: () => true,
        mount() {
            return { ok: true, prefix: '/approvals', dispose: () => order.push('unmount') };
        },
        attachment: () => null,
        mounted: () => true,
    };
    let listener = null;
    const ctx = {
        webSubmitApprovals: host,
        on(event, _handler) {
            listener = event;
            return () => order.push('listener');
        },
        effect(fn) {
            const disposer = fn();
            if (typeof disposer === 'function') ctx.__disposer = disposer;
            return () => {};
        },
    };
    apply(ctx, {});
    assert.equal(listener, 'approval/request');
    ctx.__disposer();
    assert.deepEqual(order, ['listener', 'unmount']);
});

test('mountOn 给测试/诊断用：挂上就是能用的 registry', async () => {
    const host = fakeHost();
    const { pending, registry, mounted } = mountOn(host, { timeoutMs: 5000 });
    assert.equal(mounted.ok, true);
    assert.equal(host.registry, registry);
    const record = pending.open({ agent: { session: { id: 's-1', log: [] } }, toolName: 'write' });
    assert.equal(registry.list().length, 1);
    const answer = registry.decide({ id: record.id, outcome: 'allowed-once' });
    assert.equal(answer.status, 200);
    assert.equal(await record.promise, 'allowed-once');
    pending.close();
});

test('createApprovalRegistry 的形状与宿主约定一致（别的方法一概不暴露）', () => {
    const pending = new PendingApprovals({ timeoutMs: 5000, retentionMs: 60000, logger: quiet });
    const registry = createApprovalRegistry({ pending });
    assert.deepEqual(Object.keys(registry).sort(), ['decide', 'list', 'settled', 'stats']);
    pending.close();
});
