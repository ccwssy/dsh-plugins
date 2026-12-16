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
    const base = {
        enabled: true, maxResume: 1, dryRun: false,
        promisePattern: undefined, donePattern: undefined,
        extraPromisePattern: undefined, extraDonePattern: undefined,
    };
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
    assert.deepEqual(record, {
        turn: 1, step: 1, hasToolCall: false, hasText: true, finish: 'stop',
        hasPromise: true, hasDoneClaim: false,
        // v0.2.1 新增判据：否定/客套、部分完成、子动作完成
        negated: false, partial: false, subStep: false,
        // v0.4.0 新增事实：是否存在非空 reasoning 块（与对外文本分离）
        hasReasoning: false,
    });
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
    // v0.3.0：不续跑原因要在日志层可区分 —— 这里只允许一行 why=no-promise，
    // 不许出现耗尽告警（那是「模型真在空转」，与「护栏本不该拦」完全不同）。
    assert.deepEqual(host.logs, ['dsh: turn-guard: 未续跑（why=no-promise, turn=1, step=2）\n']);
});

test('dryRun:true 时只打 [dry-run] 日志、不注入、不消耗续跑次数', async (t) => {
    // v0.2.1 起默认值是 false（旧默认 true 导致「装了等于没装」）。
    // 想观察命中率必须显式写 dryRun: true —— 这是有意的选择。
    const host = mountHost(t, { dryRun: true });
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
    // 前两行是既有格式，逐字不变；第 3 次命中已达上限，另有一行耗尽告警。
    assert.deepEqual(host.logs, [
        'dsh: turn-guard: 第 1 次续跑（turn=1, step=1, reason=最后一步无 tool call）\n',
        'dsh: turn-guard: 第 2 次续跑（turn=1, step=1, reason=最后一步无 tool call）\n',
        'dsh: turn-guard: 续跑额度已耗尽（why=max-resume-reached, maxResume=2, resumeCount=2, turn=1, step=1）\n',
    ]);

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
    // v0.3.0：禁用也留一行可辨认的痕迹，与 no-promise / aborted / 耗尽互不混淆。
    assert.deepEqual(host.logs, ['dsh: turn-guard: 未续跑（why=disabled, turn=1, step=1）\n']);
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
// ── v0.2.1：消掉实测的 4 处误判 / 3 处漏判 ────────────────────────────────
// 每条都是 2026-12-03 用真实/构造样本实测出来的，不是猜的。
// 判据变化：只匹配末段、剥代码块、否定/客套排除、部分完成与子步骤完成。

/** 用一条完整的 turn 跑插件，返回最终注入次数与日志。 */
async function runOneTurn(t, config, text, extra = {}) {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false, ...config });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ blocks: [{ type: 'text', text }], ...extra }));
    await host.stopTurn(1);
    return host;
}

const verdictCases = [
    // ── 曾误判：不该注入却注入 ──
    ['英文收尾客套（let me know）', 'Everything checks out. Let me know if you need more.', 0],
    ['代码块注释里的承诺词', '已修复。\n```js\n// 下一步我将重试\n```\n改动已保存。', 0],
    ['否定句（我不会再去）', '我不会再去修改这个文件了，它已经正确。', 0],
    ['描述他物状态（服务马上就会…）', '服务马上就会重启完成，日志在 run.log。', 0],
    // ── 曾漏判：该注入却没注入 ──
    ['英文子步骤完成', 'I finished reading config.js. Now I need to update it, so I will do that next.', 1],
    ['部分完成（第 N 个接下来）', '已完成前三个文件的重构，第 4 个文件接下来我会处理。', 1],
    // ── 回归护栏：原本就对的不能弄坏 ──
    ['典型承诺无完成词', '接下来我将列出当前目录的所有文件。', 1],
    ['第一人称马上就去', '我马上去修复这个错误。', 1],
    ['正常收尾报告', '本次审计完成，共发现 6 处问题，详见报告。', 0],
];

for (const [label, text, expected] of verdictCases) {
    test(`判定质量：${label} -> 注入 ${expected} 次`, async (t) => {
        const host = await runOneTurn(t, {}, text);
        assert.equal(host.injected.length, expected, `${label}: 实际 ${host.injected.length} 次`);
    });
}

test('判定质量：日语默认不命中，加 extraPromisePattern 后命中', async (t) => {
    const text = 'これから設定を修正します。';
    const before = await runOneTurn(t, {}, text);
    assert.equal(before.injected.length, 0, '默认词表不含日语，不该误注入');

    const after = await runOneTurn(t, { extraPromisePattern: 'これから|次に' }, text);
    assert.equal(after.injected.length, 1, '增补词表后应当命中');
});

test('配置语义：promisePattern 整体替换优先于 extraPromisePattern', async (t) => {
    // 整体替换后默认词表失效：中文承诺词不再命中。
    const host = await runOneTurn(
        t,
        { promisePattern: '完全不同的词', extraPromisePattern: 'これから' },
        '接下来我将列出文件。',
    );
    assert.equal(host.injected.length, 0);
});

test('配置语义：extraDonePattern 可增补完成宣告词', async (t) => {
    // 日语「完了しました」不在默认 C4 表里；增补后应压制注入。
    const host = await runOneTurn(t, { extraDonePattern: '完了しました' }, '接下来我将处理，但已经完了しました。');
    assert.equal(host.injected.length, 0);
});

test('判定质量：只看末段，远处噪声不影响结论', async (t) => {
    // 前面写了上万字「接下来我要」的历史描述，末句是明确的完成报告。
    const noise = '接下来我将列出文件。'.repeat(200);
    const host = await runOneTurn(t, {}, `${noise}\n\n全部完成，共 3 项，详见报告。`);
    assert.equal(host.injected.length, 0);
});

// ── v0.3.0：续跑耗尽不再静默，四种「不续跑」原因在日志层可区分 ─────────────
// 现场断点：装了护栏、日志「正常」、turn 照样 completed，而运维无法判断是
// 「护栏本不该拦」还是「续跑到上限模型仍在空转」。这组测试锁死两者的区分。

test('耗尽告警：续跑达到 maxResume 后，下一次空 tool call 必须留可 grep 的告警', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ turn: 1, step: 25, blocks: [{ type: 'text', text: '我接下来继续读改动后的文件。' }] }));
    await host.stopTurn(1);
    await host.stopTurn(1);

    assert.equal(host.injected.length, 1, '耗尽后不得再注入');
    const exhausted = host.logs.filter((line) => line.includes('续跑额度已耗尽'));
    assert.equal(exhausted.length, 1, `耗尽告警应恰好一条，实际日志：${JSON.stringify(host.logs)}`);
    // 文案必须同时含：上限值、已续跑次数、turn、最后一步的 step。
    assert.match(exhausted[0], /^dsh: turn-guard: 续跑额度已耗尽（why=max-resume-reached, maxResume=1\b/);
    assert.match(exhausted[0], /resumeCount=1\b/);
    assert.match(exhausted[0], /turn=1\b/);
    assert.match(exhausted[0], /step=25\b/);
    // 既有那行续跑日志一秒都没变。
    assert.match(host.logs[0], /^dsh: turn-guard: 第 1 次续跑（turn=1, step=25, reason=最后一步无 tool call）\n$/);
});

test('耗尽告警：maxResume 换值后文案跟着变（不是写死常量）', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 3, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 2 } });
    for (let i = 0; i < 4; i += 1) {
        host.appendEvent(assistantEvent({ turn: 2, step: 10 + i, blocks: [{ type: 'text', text: '我接下来继续处理。' }] }));
        await host.stopTurn(2);
    }

    assert.equal(host.injected.length, 3, '上限 3 只允许注入 3 次');
    const exhausted = host.logs.filter((line) => line.includes('续跑额度已耗尽'));
    assert.equal(exhausted.length, 1, `耗尽告警应恰好一条，实际日志：${JSON.stringify(host.logs)}`);
    assert.match(exhausted[0], /maxResume=3\b/);
    assert.match(exhausted[0], /resumeCount=3\b/);
    assert.match(exhausted[0], /step=13\b/);
});

test('区分性：no-promise / aborted / disabled / 耗尽 各自可辨认，不许共用一句', async (t) => {
    // ① no-promise：没命中特征词 —— 护栏本不该拦，绝不能出现耗尽告警。
    const noPromise = await runOneTurn(t, {}, '当前目录是空目录，只有 . 和 .. 两个条目。');
    assert.deepEqual(noPromise.logs, ['dsh: turn-guard: 未续跑（why=no-promise, turn=1, step=1）\n']);

    // ② aborted：被中断。
    const abortedHost = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    abortedHost.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    abortedHost.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '我接下来继续处理。' }] }));
    await abortedHost.stopTurn(1, { aborted: true });
    assert.equal(abortedHost.injected.length, 0);
    assert.deepEqual(abortedHost.logs, ['dsh: turn-guard: 未续跑（why=aborted, turn=1, step=1）\n']);

    // ③ disabled：插件被关闭。
    const disabled = await runOneTurn(t, { enabled: false }, '我接下来继续处理。');
    assert.equal(disabled.injected.length, 0);
    assert.deepEqual(disabled.logs, ['dsh: turn-guard: 未续跑（why=disabled, turn=1, step=1）\n']);

    // ④ max-resume-reached：真的空转，措辞与前三种完全不同。
    const exhaustedHost = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    exhaustedHost.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    exhaustedHost.appendEvent(assistantEvent({ blocks: [{ type: 'text', text: '我接下来继续处理。' }] }));
    await exhaustedHost.stopTurn(1);
    await exhaustedHost.stopTurn(1);
    assert.equal(exhaustedHost.logs.filter((line) => line.includes('未续跑（')).length, 0,
        `耗尽不许与其余三种共用措辞，实际日志：${JSON.stringify(exhaustedHost.logs)}`);
    assert.equal(exhaustedHost.logs.filter((line) => line.includes('续跑额度已耗尽')).length, 1);
});

test('dryRun:true 时「本应耗尽」也要有痕迹，且绝不注入', async (t) => {
    const host = mountHost(t, { dryRun: true, maxResume: 1 });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({ turn: 1, step: 5, blocks: [{ type: 'text', text: '我先读一下配置。' }] }));
    await host.stopTurn(1);
    await host.stopTurn(1);

    assert.equal(host.injected.length, 0, 'dryRun 下永不注入');
    assert.match(host.logs[0], /^dsh: turn-guard: \[dry-run\] 本应第 1 次续跑（turn=1, step=5, reason=最后一步无 tool call）\n$/);
    assert.match(host.logs[1], /^dsh: turn-guard: \[dry-run\] 本应已耗尽续跑额度（why=max-resume-reached, maxResume=1, resumeCount=1, turn=1, step=5）\n$/);
});

// ── v0.4.0：reasoning-only stop 结构性空转 ────────────────────────────────
// 现场样本 session-6047aacf seq 119/189/719/1004：末块是 `{type:'reasoning', text}`
// （字段名就是 text，非 reasoning），无对外 text、无 tool-call，finish=stop。
// 旧实现走到 empty-text 早退放行成 completed，模型靠用户手打「继续」才恢复。

test('reasoning-only：finish=stop/tool-calls 首次命中 -> 注入一次，why=reasoning-only', async (t) => {
    for (const finish of ['stop', 'tool-calls']) {
        const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
        host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
        host.appendEvent(assistantEvent({
            turn: 1, step: 20,
            blocks: [{ type: 'reasoning', text: 'Let me check the next file before answering.' }],
            finish,
        }));
        await host.stopTurn(1);

        assert.equal(host.injected.length, 1, `finish=${finish} 必须注入续跑`);
        assert.match(host.injected[0].content[0].text, /自动续跑（第 1\/1 次）/);
        // 既有两行续跑日志逐字不变。
        assert.deepEqual(host.logs, ['dsh: turn-guard: 第 1 次续跑（turn=1, step=20, reason=最后一步无 tool call）\n']);
    }

    const record = readAssistantRecord(assistantEvent({
        turn: 1, step: 20, blocks: [{ type: 'reasoning', text: 'thinking…' }], finish: 'stop',
    }));
    assert.equal(record.hasText, false);
    assert.equal(record.hasReasoning, true);
    assert.equal(decideResume({
        enabled: true, aborted: false, turn: 1, record, resumeCount: 0, maxResume: 1,
    }).why, 'reasoning-only');
});

test('reasoning-only：续跑达到 maxResume 后放行，并留下可 grep 的耗尽告警', async (t) => {
    const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
    host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
    host.appendEvent(assistantEvent({
        turn: 1, step: 104, blocks: [{ type: 'reasoning', text: 'I still need to fix the parser.' }],
    }));
    await host.stopTurn(1);
    await host.stopTurn(1);

    assert.equal(host.injected.length, 1, '上限 1 只允许注入 1 次');
    const exhausted = host.logs.filter((line) => line.includes('续跑额度已耗尽'));
    assert.equal(exhausted.length, 1, `耗尽告警应恰好一条，实际日志：${JSON.stringify(host.logs)}`);
    assert.match(exhausted[0],
        /^dsh: turn-guard: 续跑额度已耗尽（why=max-resume-reached, maxResume=1, resumeCount=1, turn=1, step=104）\n$/);
    assert.equal(host.logs[0],
        'dsh: turn-guard: 第 1 次续跑（turn=1, step=104, reason=最后一步无 tool call）\n');
});

test('反向：有对外文本 / 有 tool-call / 非可恢复 finish / 被中断 / 禁用都不注入', async (t) => {
    const reasoning = [{ type: 'reasoning', text: 'Let me think about the plan.' }];
    const cases = [
        // 正常收尾报告：有对外 text（含完成词）-> done-claimed，不注入
        ['normal-text', [{ type: 'text', text: '我先核对了全部条目，全部完成。' }], 'stop', false, 'done-claimed'],
        // 有 tool-call 的 step 即便带 reasoning 也不注入
        ['tool-call', [...reasoning, { type: 'tool-call' }], 'tool-calls', false, 'has-tool-call'],
        // 非可恢复 finish 一律不碰
        ['finish=aborted', reasoning, 'aborted', false, 'finish=aborted'],
        ['finish=max-tokens', reasoning, 'max-tokens', false, 'finish=max-tokens'],
        ['finish=error', reasoning, 'error', false, 'finish=error'],
        // 可恢复 finish，但插件被禁用
        ['disabled', reasoning, 'stop', false, 'disabled'],
        // 信号被中断
        ['aborted-signal', reasoning, 'stop', true, 'aborted'],
    ];
    for (const [label, blocks, finish, signalAborted, why] of cases) {
        const host = mountHost(t, { enabled: why !== 'disabled', maxResume: 1, dryRun: false });
        host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
        host.appendEvent(assistantEvent({ turn: 1, step: 3, blocks, finish }));
        await host.stopTurn(1, signalAborted ? { aborted: true } : undefined);

        assert.equal(host.injected.length, 0, `${label} 不得注入`);
        assert.equal(decideResume({
            enabled: why !== 'disabled',
            aborted: signalAborted,
            turn: 1,
            record: readAssistantRecord(assistantEvent({ turn: 1, step: 3, blocks, finish })),
            resumeCount: 0,
            maxResume: 1,
        }).why, why, `${label} 的判定理由`);
    }
});

test('隔离性：reasoning 里的承诺词 / 完成词不进入对外文本词表，触发只靠结构', async (t) => {
    // reasoning 内容是内部独白：里面有承诺词与完成词，结论仍应由「结构」决定。
    const reasoningText = '接下来我将列出文件。全部完成，提交就是了。';
    const record = readAssistantRecord(assistantEvent({
        turn: 1, step: 7, blocks: [{ type: 'reasoning', text: reasoningText }],
    }));
    assert.equal(record.hasText, false);
    assert.equal(record.hasReasoning, true);
    assert.equal(record.hasPromise, false, 'reasoning 里的承诺词不得进 C3');
    assert.equal(record.hasDoneClaim, false, 'reasoning 里的完成词不得进 C4');

    // ① 带完成词的 reasoning-only 仍注入（完成词不该压制结构性空转）
    const withDone = await runOneTurn(t, {}, undefined, {
        blocks: [{ type: 'reasoning', text: reasoningText }],
    });
    assert.equal(withDone.injected.length, 1);
    assert.match(withDone.logs[0], /^dsh: turn-guard: 第 1 次续跑（/);

    // ② 没有任何承诺词的 reasoning-only 也注入（不是靠 reasoning 内容命中词表）
    const noPromise = await runOneTurn(t, {}, undefined, {
        blocks: [{ type: 'reasoning', text: 'The weather is fine today.' }],
    });
    assert.equal(noPromise.injected.length, 1);

    // ③ 对照：同一段完成词若是对外 text，就按既有真值表走 done-claimed 不注入
    const asText = await runOneTurn(t, {}, '全部完成，提交就是了。');
    assert.equal(asText.injected.length, 0);
});

test('reasoning-only 边界：空 / 空白 reasoning 不算空转，仍按 empty-text 放行', async (t) => {
    for (const blocks of [
        [{ type: 'reasoning', text: '   \n ' }],
        [{ type: 'reasoning' }],
    ]) {
        const record = readAssistantRecord(assistantEvent({ turn: 1, blocks }));
        assert.equal(record.hasReasoning, false);
        assert.equal(decideResume({
            enabled: true, aborted: false, turn: 1, record, resumeCount: 0, maxResume: 1,
        }).why, 'empty-text');

        const host = mountHost(t, { enabled: true, maxResume: 1, dryRun: false });
        host.appendEvent({ type: 'turn/start', data: { turn: 1 } });
        host.appendEvent(assistantEvent({ turn: 1, blocks }));
        await host.stopTurn(1);
        assert.equal(host.injected.length, 0);
        assert.equal(host.logs.length, 0);
    }
});
