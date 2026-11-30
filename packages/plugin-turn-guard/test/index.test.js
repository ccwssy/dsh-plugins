import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, Config } from '../lib/index.js';
import { resolveConfig } from '../lib/config.js';
import {
    buildResumeText,
    createResumeMessage,
    decideResume,
    readAssistantRecord,
    readFinishKind,
} from '../lib/guard.js';

/** 造一条 assistant/message session 事件。 */
function assistantEvent({ turn = 1, step = 1, blocks = [], finish = 'stop', interrupted = false } = {}) {
    return {
        type: 'assistant/message',
        data: {
            turn,
            step,
            message: { role: 'assistant', content: blocks, source: { kind: 'model', provider: 'p', model: 'm' } },
            stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: finish } } }],
            ...(interrupted ? { interrupted: true } : {}),
        },
    };
}

/** 极简 host 替身：只实现插件用到的那几个入口；stderr 捕获覆盖整个测试生命周期。 */
function mountHost(t, config) {
    const handlers = new Map();
    const injected = [];
    const logs = [];
    const session = { id: 'session-test' };
    const agent = { session, inject: (message) => injected.push(message) };
    const ctx = {
        on(event, handler) {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
    };
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
        logs.push(String(chunk));
        return true;
    };
    t.after(() => {
        process.stderr.write = originalWrite;
    });
    apply(ctx, config);
    const emit = (event, ...args) => {
        for (const handler of handlers.get(event) ?? []) handler(...args);
    };
    return {
        injected,
        logs,
        session,
        agent,
        appendEvent: (event) => emit('session/event', session, event),
        stopTurn: (turn = 1, signal) => handlers.get('agent/turn-stopping')[0]({ agent, turn, signal }),
    };
}

test('导出形状符合 loadable 插件契约', () => {
    assert.equal(name, 'dsh-guard-turn-complete');
    assert.ok(Array.isArray(inject));
    assert.equal(typeof apply, 'function');
    assert.equal(typeof Config['~standard'].validate, 'function');
});

test('Config 同步校验并回退非法值', () => {
    const base = { enabled: true, maxResume: 1, dryRun: true, promisePattern: undefined, donePattern: undefined };
    assert.deepEqual(Config['~standard'].validate({}).value, base);
    assert.deepEqual(Config['~standard'].validate({ enabled: false, maxResume: 3 }).value,
        { ...base, enabled: false, maxResume: 3 });
    assert.equal(Config['~standard'].validate({ enabled: 'yes' }).issues.length, 1);
    assert.equal(Config['~standard'].validate({ maxResume: 99 }).issues.length, 1);
    assert.deepEqual(resolveConfig({ maxResume: -1 }), base);
    assert.deepEqual(resolveConfig({ maxResume: 0 }), { ...base, maxResume: 0 });
    assert.equal(Config['~standard'].validate({ dryRun: 'no' }).issues.length, 1);
});

test('判定特征词可配置：默认覆盖中英文，自填正则生效', () => {
    // 默认值必须中英文都能命中 —— 写死单一语言就是不通用
    assert.equal(readAssistantRecord(assistantEvent({
        turn: 1, step: 2, blocks: [{ type: 'text', text: 'Let me check the file first.' }],
    })).hasPromise, true);
    assert.equal(readAssistantRecord(assistantEvent({
        turn: 1, step: 2, blocks: [{ type: 'text', text: 'All done, everything passed.' }],
    })).hasDoneClaim, true);
    // 自填日语正则
    const ja = { promisePattern: /これから|次に/ };
    assert.equal(readAssistantRecord(assistantEvent({
        turn: 1, step: 2, blocks: [{ type: 'text', text: 'これから修正します。' }],
    }), ja).hasPromise, true);
    // 自填正则不该再命中默认词表里、但它自己不包含的词
    assert.equal(readAssistantRecord(assistantEvent({
        turn: 1, step: 2, blocks: [{ type: 'text', text: 'Let me check.' }],
    }), ja).hasPromise, false);
});

test('带 g 标志的自填正则不会因 lastIndex 漏判', () => {
    const g = { promisePattern: /let me/gi };
    for (let i = 0; i < 3; i += 1) {
        assert.equal(readAssistantRecord(assistantEvent({
            turn: 1, step: 2, blocks: [{ type: 'text', text: 'let me do it' }],
        }), g).hasPromise, true, `第 ${i + 1} 次必须仍命中`);
    }
});

test('非法正则被 Config 拒收，而不是静默吞掉', () => {
    assert.equal(Config['~standard'].validate({ promisePattern: '([' }).issues.length, 1);
    assert.equal(Config['~standard'].validate({ donePattern: 123 }).issues.length, 1);
    // 合法字符串会被解析成 RegExp
    const v = Config['~standard'].validate({ promisePattern: 'let me' }).value;
    assert.ok(v.promisePattern instanceof RegExp);
    assert.equal(v.promisePattern.test('Let me go'), true);
});

test('readFinishKind 取流里最后一个 finish', () => {
    assert.equal(readFinishKind([]), undefined);
    assert.equal(readFinishKind([{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }]), 'max-tokens');
});

test('readAssistantRecord 提取判定事实', () => {
    const record = readAssistantRecord(assistantEvent({ blocks: [{ type: 'text', text: '我先读一下 §3.3' }] }));
    assert.deepEqual(record, { turn: 1, step: 1, hasToolCall: false, hasText: true, finish: 'stop', hasPromise: true, hasDoneClaim: false });
    assert.equal(readAssistantRecord(assistantEvent({ interrupted: true })), undefined);
    assert.equal(readAssistantRecord({ type: 'turn/end', data: {} }), undefined);
});

test('decideResume 覆盖 C1-C5 各分支', () => {
    const record = { turn: 2, step: 25, hasToolCall: false, hasText: true, finish: 'stop', hasPromise: true, hasDoneClaim: false };
    const base = { enabled: true, aborted: false, turn: 2, record, resumeCount: 0, maxResume: 1 };
    assert.equal(decideResume(base).resume, true);

    assert.deepEqual(decideResume({ ...base, enabled: false }).why, 'disabled');
    assert.deepEqual(decideResume({ ...base, aborted: true }).why, 'aborted');
    assert.deepEqual(decideResume({ ...base, turn: 3 }).why, 'stale-turn');
    assert.deepEqual(decideResume({ ...base, record: { ...record, finish: 'max-tokens' } }).why, 'finish=max-tokens');
    assert.deepEqual(decideResume({ ...base, record: { ...record, hasToolCall: true } }).why, 'has-tool-call');
    assert.deepEqual(decideResume({ ...base, record: { ...record, hasText: false } }).why, 'empty-text');
    assert.deepEqual(decideResume({ ...base, record: { ...record, hasPromise: false } }).why, 'no-promise');
    assert.deepEqual(decideResume({ ...base, record: { ...record, hasDoneClaim: true } }).why, 'done-claimed');
    assert.deepEqual(decideResume({ ...base, resumeCount: 1 }).why, 'max-resume-reached');
});

test('续跑文案与消息形状符合 §4.2 与 session 落库校验', () => {
    const text = buildResumeText(1, 1);
    assert.match(text, /只输出了文字计划，没有任何工具调用/);
    assert.match(text, /这是一次自动续跑（第 1\/1 次）。/);
    const message = createResumeMessage(text, 'id-1');
    assert.equal(message.role, 'user');
    assert.equal(message.id, 'id-1');
    assert.equal(typeof message.source.kind, 'string');
    assert.equal(message.content[0].type, 'text');
});

test('V2 场景：说了不做（承诺词、无完成词）-> 注入一次并留下固定前缀日志', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    // 实测样本：第一轮假完成的末文本（未兑现承诺 + 无 tool call）
    host.appendEvent(assistantEvent({ turn: 1, step: 25, blocks: [{ type: 'text', text: '上游的结论已到…我先重新读取改动后的 §3.3，再修复我刚才写脚本时的解析错误。' }] }));

    await host.stopTurn(1);

    assert.equal(host.injected.length, 1);
    assert.match(host.injected[0].content[0].text, /自动续跑（第 1\/1 次）/);
    assert.equal(host.logs.length, 1);
    assert.match(host.logs[0], /^dsh: turn-guard: 第 1 次续跑（turn=1, step=25, reason=最后一步无 tool call）\n$/);
});

test('V3b 场景：正常收尾报告（有承诺词但也有完成词）不注入', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ turn: 1, step: 2, blocks: [{ type: 'text', text: '当前目录是空目录。接下来如需要我可以再帮你找。已完成核对。' }] }));

    await host.stopTurn(1);

    assert.equal(host.injected.length, 0);
    assert.equal(host.logs.length, 0);
});

test('V3c 场景：无承诺词的纯陈述收尾不注入', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ turn: 1, step: 2, blocks: [{ type: 'text', text: '当前目录 /tmp/x 是空目录，只有 . 和 .. 两个条目。' }] }));

    await host.stopTurn(1);

    assert.equal(host.injected.length, 0);
    assert.equal(host.logs.length, 0);
});

test('dryRun：默认只打 [dry-run] 日志、不注入、不消耗续跑次数', async (t) => {
    const host = mountHost(t, {});
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ turn: 1, step: 1, blocks: [{ type: 'text', text: '我先列出目录。' }] }));

    await host.stopTurn(1);
    await host.stopTurn(1);

    assert.equal(host.injected.length, 0);
    assert.equal(host.logs.filter((line) => line.includes('[dry-run]')).length, 2);
    assert.match(host.logs[0], /^dsh: turn-guard: \[dry-run\] 本应第 1 次续跑（turn=1, step=1, reason=最后一步无 tool call）\n$/);
});

test('V3 场景：正常任务（最后一步有 tool call）不注入', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ blocks: [{ type: 'tool-call' }], finish: 'tool-calls' }));

    await host.stopTurn(1);

    assert.equal(host.injected.length, 0);
    assert.equal(host.logs.length, 0);
});

test('V4 场景：只说计划也不会超过 maxResume', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 2, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '我接下来只说计划。' }] }));
    await host.stopTurn(1);
    host.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '我接下来还是只说计划。' }] }));
    await host.stopTurn(1);
    host.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '我接下来第三次只说计划。' }] }));
    await host.stopTurn(1);

    assert.equal(host.injected.length, 2);
    assert.equal(host.logs.length, 2);

    // 换一轮重新计数，护栏是按轮生效的。
    host.appendEvent({ type: 'turn/start', data: { turn: 2 } });
    host.appendEvent(assistantEvent({ turn: 2, blocks: [{ type: 'text', text: '我接下来新一轮只说计划。' }] }));
    await host.stopTurn(2);
    assert.equal(host.injected.length, 3);
});

test('V5 场景：enabled=false 时零行为', async (t) => {
    const host = mountHost(t, { enabled: false, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '只说计划。' }] }));

    await host.stopTurn(1);

    assert.equal(host.injected.length, 0);
    assert.equal(host.logs.length, 0);
});

test('C1 护栏：max-tokens / 中断 / 空文本都不干预', async (t) => {
    for (const [label, event] of [
        ['max-tokens', assistantEvent({ blocks: [{ type: 'text', text: '被截断' }], finish: 'max-tokens' })],
        ['interrupted', assistantEvent({ blocks: [{ type: 'text', text: '被中断' }], interrupted: true })],
        ['empty-text', assistantEvent({ blocks: [] })],
    ]) {
        const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
        host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
        host.appendEvent(event);
        await host.stopTurn(1);
        assert.equal(host.injected.length, 0, label);
    }
});