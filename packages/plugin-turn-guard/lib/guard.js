/**
 * 判定与文案：纯函数，不碰 ctx、不碰 inbox，便于单测锁定行为。
 *
 * 判定条件为 C1-C5（v1.0.1：C2 必须与 C3+C4 联合判定）。
 */

/**
 * C3 —— 未兑现承诺特征词（默认值，覆盖中英文）。
 *
 * 末步文本命中任一，说明模型在「说要做什么」而不是「报告做了什么」。
 * 用户可通过 config 的 `promisePattern` 换成任意语言/措辞的正则源码字符串。
 */
export const DEFAULT_PROMISE_PATTERN =
    /我先|让我先|接下来|下一步|现在去|我将|下面我|先重新|再修复|再去|然后我|马上|即将|let me|i will|i'll|next i|going to|i am going|let's/i;

/**
 * C4 —— 完成宣告特征词（默认值，覆盖中英文）。
 *
 * 末步文本命中任一，说明模型已经声明完成，此时尊重它的判断不干预。
 * 用户可通过 config 的 `donePattern` 覆盖。
 */
export const DEFAULT_DONE_PATTERN =
    /已完成|已交付|全部完成|全部通过|交付完成|验收通过|已完成验收|总结如下|任务完成|all done|completed|finished|done\.|task complete|summary below/i;

/** 兼容旧导出名（默认值）。 */
export const PROMISE_PATTERN = DEFAULT_PROMISE_PATTERN;
export const DONE_PATTERN = DEFAULT_DONE_PATTERN;

/**
 * 取出 assistant 消息里的纯文本（reasoning 块不计入判定）。
 * @param event - `assistant/message` 事件。
 * @returns 拼接后的文本；无文本时返回空串。
 */
export function readAssistantText(event) {
    const blocks = event?.data?.message?.content;
    if (!Array.isArray(blocks)) return '';
    return blocks
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n');
}

/**
 * 允许干预的完成原因。
 *
 * 这两者是 `agent-loop` 判定 `turnEnds.kind === 'completed'` 的来源：
 * finish 为 `stop`/`tool-calls` 且该 step 无 tool call 时，`step()` 返回
 * `{kind:'completed'}`（`dsh-agent-loop/lib/index.js:960-962`）。
 * `max-tokens`/`aborted`/`error` 一律不碰，避免掩盖真实错误。
 */
export const RESUMABLE_FINISH_KINDS = Object.freeze(['stop', 'tool-calls']);

/**
 * 从一条 `assistant/message` 事件里提取判定所需的事实。
 * @param event - session 事件。
 * @returns 判定记录；非 assistant/message 或被中断的消息返回 undefined。
 */
export function readAssistantRecord(event, patterns = {}) {
    if (event === null || typeof event !== 'object') return undefined;
    if (event.type !== 'assistant/message') return undefined;
    const data = event.data;
    if (data === null || typeof data !== 'object') return undefined;
    if (data.interrupted === true) return undefined;
    const message = data.message;
    const blocks = Array.isArray(message?.content) ? message.content : [];
    const text = readAssistantText(event);
    const promisePattern = patterns.promisePattern ?? DEFAULT_PROMISE_PATTERN;
    const donePattern = patterns.donePattern ?? DEFAULT_DONE_PATTERN;
    return {
        turn: data.turn,
        step: data.step,
        hasToolCall: blocks.some((block) => block?.type === 'tool-call'),
        hasText: text.trim() !== '',
        finish: readFinishKind(data.stream),
        hasPromise: matches(promisePattern, text),
        hasDoneClaim: matches(donePattern, text),
    };
}

/**
 * 安全地跑一次正则匹配。用户自填的正则带 `g`/`y` 标志时 `test()` 会记忆
 * `lastIndex`，连续调用会漏判 —— 这里每次都把 `lastIndex` 归零并复位。
 * @param pattern - 正则。
 * @param text - 被检文本。
 * @returns 是否命中。
 */
function matches(pattern, text) {
    if (!(pattern instanceof RegExp)) return false;
    pattern.lastIndex = 0;
    return pattern.test(text);
}

/**
 * 读取流里最后一个 finish 块的原因。
 * @param stream - `AssistantStreamRecord[]`。
 * @returns finish 的 kind；流里没有 finish 块时返回 undefined。
 */
export function readFinishKind(stream) {
    if (!Array.isArray(stream)) return undefined;
    for (let index = stream.length - 1; index >= 0; index -= 1) {
        const record = stream[index];
        if (record?.type !== 'chunk') continue;
        const chunk = record.chunk;
        if (chunk?.type !== 'finish') continue;
        return chunk.reason?.kind;
    }
    return undefined;
}

/**
 * 判定这一次 turn 结束是否该注入续跑消息。
 * @param input - 判定输入。
 * @returns `{resume}` 与判定理由（理由进日志，便于事后复盘）。
 */
export function decideResume(input) {
    if (!input.enabled) return { resume: false, why: 'disabled' };
    if (input.aborted) return { resume: false, why: 'aborted' };
    const record = input.record;
    if (record === undefined) return { resume: false, why: 'no-assistant-record' };
    if (record.turn !== input.turn) return { resume: false, why: 'stale-turn' };
    if (!RESUMABLE_FINISH_KINDS.includes(record.finish)) return { resume: false, why: `finish=${String(record.finish)}` };
    if (record.hasToolCall) return { resume: false, why: 'has-tool-call' };
    if (!record.hasText) return { resume: false, why: 'empty-text' };
    // v1.0.1 真值表：无 tool call 时，只有「有承诺且无完成宣告」才干预。
    if (!record.hasPromise) return { resume: false, why: 'no-promise' };
    if (record.hasDoneClaim) return { resume: false, why: 'done-claimed' };
    if (input.resumeCount >= input.maxResume) return { resume: false, why: 'max-resume-reached' };
    return { resume: true, why: 'promise-without-tool-call' };
}

/**
 * 构造续跑消息正文（固定模板）。
 * @param attempt - 本次是第几次续跑（从 1 起）。
 * @param maxResume - 续跑上限。
 * @returns 注入给模型的文本。
 */
export function buildResumeText(attempt, maxResume) {
    return [
        '你上一步只输出了文字计划，没有任何工具调用，但内核正准备把本轮判为 completed。',
        '若任务已完成：立刻输出交付报告，不要再说「我接下来要做什么」。',
        '若任务未完成：立刻调用工具继续执行，不要只描述计划。',
        `这是一次自动续跑（第 ${attempt}/${maxResume} 次）。`,
    ].join('\n');
}

/**
 * 构造一条可直接交给 `agent.inject()` 的用户消息。
 *
 * session 落库只校验 id 非空、role='user'、source.kind 非空、content 是数组
 * （`dsh-session/lib/index.js:1235-1250`），手搓即可，无需依赖 createUserMessage。
 * @param text - 正文。
 * @param id - 消息 id。
 * @returns 冻结前的用户消息对象。
 */
export function createResumeMessage(text, id) {
    return {
        id,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
    };
}
