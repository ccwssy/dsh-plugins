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
 * 判定只看末段的字符数上限。
 *
 * 承诺句在自然语言里总在结尾，所以范围越小噪声越少。但**只按字符数切**
 * 对付不了密集短句：一句「接下来我将列出文件。」重复 200 遍时，末 600 字符
 * 里仍全是这个词，末句的「全部完成」被淹没（实测踩到）。
 * 因此先按段落取最后一段，再用这个上限兜底超长单段。
 */
export const TAIL_CHARS = 600;

/**
 * 剥离围栏代码块与行内代码。
 *
 * 为什么必须剥：注释里的示例文本会被当成模型自述。实测误判 —
 * 「已修复。```js // 下一步我将重试 ``` 改动已保存。」被判成假完成并注入，
 * 可那句「下一步我将重试」是代码注释，不是模型要说的话。
 * @param text - 原始文本。
 * @returns 去掉代码块与行内 code 的文本（保留换行以便分句）。
 */
export function stripCode(text) {
    if (typeof text !== 'string' || text === '') return '';
    return text
        // 围栏块整段替换成空行，避免前后文被粘连成一个假句子。
        .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '\n')
        // 未闭合的围栏（流式截断）一直吃到结尾。
        .replace(/^[ \t]*(```|~~~)[\s\S]*$/m, '\n')
        // 行内 code。
        .replace(/`[^`\n]*`/g, ' ');
}

/**
 * 取出用于判定的末段文本：剥代码块后，只留最后 `TAIL_CHARS` 个字符。
 *
 * 全文匹配是误判的主要来源之一：「Let me know if you need more」这类收尾
 * 客套命中了 `let me`，而真正的承诺在几百字之前根本无关。缩到末段后，
 * 远处噪声与代码块样例都不再影响判定。
 * @param text - 原始文本。
 * @returns 末段纯文本。
 */
export function tailForVerdict(text) {
    const stripped = stripCode(text).trimEnd();
    if (stripped === '') return '';
    // 先按空行分段，取最后一段：一段之内是同一话题，跨段往往已经换了语义
    // （正文 → 收尾报告）。只看字符数会把上一段的承诺词带进来。
    const paragraphs = stripped.split(/\n\s*\n/).filter((part) => part.trim() !== '');
    const last = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1].trim() : stripped;
    if (last.length <= TAIL_CHARS) return last;
    // 单段就超长时（例如一整块无空行的输出），退回到字符数截断。
    return last.slice(-TAIL_CHARS);
}

/**
 * 否定/收尾语境：命中这些就不算「未兑现的承诺」。
 *
 * 实测误判样本：
 *   - 「我不会再去修改这个文件了，它已经正确。」  → `再去` 命中，但这是否定句
 *   - 「服务马上就会重启完成，日志在 run.log。」    → `马上` 命中，但这是描述他物
 *   - 「Everything checks out. Let me know if you need more.」→ `let me` 是客套
 * 它们的共同点是：词表命中处紧邻否定词、或属于让对方向自己提问的客套。
 * @param text - 末段文本。
 * @returns 是否整体处于否定/收尾语境。
 */
export function isNegatedOrCourtesy(text) {
    if (typeof text !== 'string' || text === '') return false;
    const patterns = [
        // 中文否定：不在/无需/不必/不用/别/没有/已无需… + 承诺动词
        /(不|没|无需|不必|不用|别|勿)[^。！？\n]{0,12}(再|去|将|要|会|需要|打算)/,
        // 「已经…」收尾：动作已完成，不是在宣布下一步
        /已经(改|做|修|跑|执行|完成|处理)/,
        // 英文否定与客套
        /\b(no|not|don't|do not|won't|will not|needn't|no need)\b[^.\n]{0,24}\b(next|again|will|going to|need to)\b/i,
        /\blet me know\b/i,
        /\b(let me|i'll|i will)\b[^.\n]{0,20}\b(if|whether|once)\b[^.\n]{0,20}\byou\b/i,
        // 让对方向自己索取信息：收尾客套，不是自己的工作承诺
        /\b(if|whenever)\s+you\s+(need|want|have|'d like)\b/i,
        // 日语否定/收尾
        /(する必要は(ありません|ない)|しません|不要です)/,
        // 描述他物状态，不是自己的承诺：「服务马上就会重启完成」「构建即将结束」。
        // 判据：承诺词前紧邻一个非「我」的施动者。
        /(服务|进程|任务|构建|部署|日志|系统|它|他|她|server|process|build|job|service)\s*(马上|即将|就会|将|会|就要)/i,
        // 假设性提议，不是承诺：「接下来如需要我可以再帮你找」「下一步如果需要的话」。
        // 实测样本 V3b：这句话之后紧接「已完成核对」，属已完成后的客套提议。
        /(接下来|下一步|然后|之后)[^。！？\n]{0,8}(如|如果|若|要是|需要的话|if needed)/i,
        /(如|如果|若|要是)[^。！？\n]{0,10}(需要|要|想)[^。！？\n]{0,10}(我|再)/,
    ];
    return patterns.some((pattern) => {
        pattern.lastIndex = 0;
        return pattern.test(text);
    });
}

/**
 * 「部分完成」识别：说了完成某个局部，但同时还有下一步。
 *
 * 实测漏判：「已完成前三个文件的重构，第 4 个文件接下来我会处理。」
 * 旧实现里 `已完成` 命中 C4 就一票否决，于是整句被放过 —— 可这恰恰是本插件
 * 要拦的形态。判据是「完成词 + 顺序/剩余标记」同时出现。
 * @param text - 末段文本。
 * @returns 是否只是部分完成。
 */
export function isPartialCompletion(text) {
    if (typeof text !== 'string' || text === '') return false;
    const completed = /(已完成|已交付|完成了|全部完成|已修好|已改好|finished|completed|done)/i.test(text);
    if (!completed) return false;
    const remaining = [
        // 中文：第 N 个 / 还剩 / 其余 / 剩下的 / 接下来 / 下一步 / 剩余
        /第\s*[0-9一二三四五六七八九十]+\s*(个|项|步|部分|文件|章|条)/,
        /(还剩|剩下|其余|剩余的|剩下的|余下)/,
        /(接下来|下一步|然后|之后我|后面我)/,
        // 英文：the rest / remaining / next / still need / so i will do that next
        /\b(the rest|remaining|rest of|still need)\b/i,
        /\b(now i|then i|next i|so i|and i)\b[^.\n]{0,40}\b(need|will|'ll|have to|must|am going to)\b/i,
    ];
    return remaining.some((pattern) => {
        pattern.lastIndex = 0;
        return pattern.test(text);
    });
}

/**
 * 「完成的是子动作，不是任务」识别。
 *
 * 实测漏判：`I finished reading config.js. Now I need to update it, so I will
 * do that next.` —— `finished` 命中 C4 完成词，整句被放过；可它完成的是
 * 「读配置」这个子步骤，末句仍是明确的下一步承诺。
 *
 * 与 {@link isPartialCompletion} 共用「后面还有活」的思路，但入口不同：
 * 这条专门认英文 `finished <verb>ing` 这类进行体，以及中文「读完了/看完了」。
 * @param text - 末段文本。
 * @returns 是否只是子动作完成。
 */
export function isSubStepCompletion(text) {
    if (typeof text !== 'string' || text === '') return false;
    const subStep = /(\bfinished\s+\w+ing\b|\bdone\s+\w+ing\b|完成了[^，。\n]{1,20}的|读完了|看完了|跑完了|检查完了)/i.test(text);
    if (!subStep) return false;
    const upcoming = /(\bnow i\b|\bthen i\b|\bnext i\b|\bso i\b|接下来|下一步|然后|还需|仍要|\bwill\b|'ll|\bneed to\b|\bhave to\b)/i.test(text);
    return upcoming;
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
    // 判定只看末段（且已剥掉代码块）：承诺句总在结尾，远处噪声与代码样例
    // 不该影响结论。见 tailForVerdict 的对比说明。
    const tail = tailForVerdict(text);
    const promisePattern = unionPattern(DEFAULT_PROMISE_PATTERN, patterns.promisePattern, patterns.extraPromisePattern);
    const donePattern = unionPattern(DEFAULT_DONE_PATTERN, patterns.donePattern, patterns.extraDonePattern);
    return {
        turn: data.turn,
        step: data.step,
        hasToolCall: blocks.some((block) => block?.type === 'tool-call'),
        hasText: tail.trim() !== '',
        // v0.4.0：只取「是否存在非空 reasoning 块」这一结构事实。内容一律不进
        // 对外文本判定 —— reasoning 是内部独白（实测混多语言、自我对话、被截断
        // 的工具意图），喂进 C3/C4 词表会制造大量误判。
        hasReasoning: blocks.some((block) => block?.type === 'reasoning'
            && typeof block.text === 'string' && block.text.trim() !== ''),
        finish: readFinishKind(data.stream),
        hasPromise: matches(promisePattern, tail),
        hasDoneClaim: matches(donePattern, tail),
        // 下面两条是 v0.2.1 新增判据，专门消掉实测的误判与漏判。
        negated: isNegatedOrCourtesy(tail),
        partial: isPartialCompletion(tail),
        subStep: isSubStepCompletion(tail),
    };
}

/**
 * 组合默认词表、整体替换与增补。
 *
 * 语义分三档，由具体到宽泛：
 *   - `promisePattern` 给了就**整体替换**（用户要自己说了算）；
 *   - `extraPromisePattern` 是**增补**，在默认之上并集（多语言用户的常用姿势）；
 *   - 都不给就用默认。
 * 旧实现只有整体替换，导致加一个日语词要复述整个中英表，漏词就退化那种语言。
 * @param fallback - 内置默认词表。
 * @param override - 整体替换用的正则（可选）。
 * @param extra - 增补用的正则（可选）。
 * @returns 最终使用的正则。
 */
export function unionPattern(fallback, override, extra) {
    if (override instanceof RegExp) return override;
    if (extra instanceof RegExp) {
        // `source` 拼接后统一加 i 标志；两个来源各自可能带标志，取并集语义即可。
        return new RegExp(`${fallback.source}|${extra.source}`, 'i');
    }
    return fallback;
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
    if (!record.hasText) {
        // reasoning-only stop：末步只有非空 reasoning 块、既无对外文本也无 tool call，
        // 是结构性空转。判据只看形状，与 reasoning 里写了什么无关：它既不能命中
        // 承诺词、也不能命中完成词，否则内部独白会把结论带偏。
        if (record.hasReasoning !== true) return { resume: false, why: 'empty-text' };
        if (input.resumeCount >= input.maxResume) return { resume: false, why: 'max-resume-reached' };
        return { resume: true, why: 'reasoning-only' };
    }
    // v1.0.1 真值表：无 tool call 时，只有「有承诺且无完成宣告」才干预。
    if (!record.hasPromise) return { resume: false, why: 'no-promise' };
    // 否定 / 收尾客套：「我不会再去…」「Let me know if…」不是未兑现的承诺。
    if (record.negated) return { resume: false, why: 'negated-or-courtesy' };
    // 部分完成：「已完成前三个，第 4 个接下来处理」仍要继续干，不能被
    // 完成词一票否决。这条必须排在 done-claimed 之前。
    if (record.hasDoneClaim && record.partial) {
        if (input.resumeCount >= input.maxResume) return { resume: false, why: 'max-resume-reached' };
        return { resume: true, why: 'partial-completion-with-remainder' };
    }
    // 完成词 + 后续动作：完成的是子步骤，末句仍是承诺。
    // 实测样本：`I finished reading config.js. Now I need to update it, so I
    // will do that next.` 旧实现被 `finished` 一票否决而漏判。
    if (record.hasDoneClaim && record.subStep) {
        if (input.resumeCount >= input.maxResume) return { resume: false, why: 'max-resume-reached' };
        return { resume: true, why: 'substep-completion-with-remainder' };
    }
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
