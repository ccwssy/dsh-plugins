/**
 * dsh-guard-turn-complete —— 在 turn 即将被判为 `completed` 时，
 * 如果最后一步只说了计划却没有任何 tool call，就往 `inbox.next-step`
 * 注入一条续跑消息，阻止「只输出文字计划就收工」的假完成。
 *
 * 机制（已核对 0.2.2-rc.5 源码）：
 *   agent-loop 的退出判据是 `turnEnds && inbox.nextStep.length === 0`，
 *   且在两次判断之间会 `await dispatch.serial('agent/turn-stopping', …)`
 *   （`dsh-agent-loop/lib/index.js:802-810`）。钩子里注入后第二次判断
 *   不成立，while(true) 继续跑下一步 —— 不改 dsh 源码即可堵住缺口。
 *
 * 依赖注入的 `agent` 由 dispatch 层补齐：`agentEvents()` 的 `fused`
 * 会把 agent 合进 payload（`dsh-agent/lib/index.js:359-362`），
 * 所以钩子签名可以直接解构出 `agent`。
 */
import { Config } from './config.js';
import { resolveConfig } from './config.js';
import { buildResumeText, createResumeMessage, decideResume, readAssistantRecord } from './guard.js';

export const name = 'dsh-guard-turn-complete';

/** 本插件不依赖任何服务：只挂一个 agent 事件钩子。 */
export const inject = [];

export { Config };

/** 日志前缀 —— 自动化验收依赖这一行，格式固定不要改。 */
const LOG_PREFIX = 'dsh: turn-guard:';

/**
 * 插件入口。
 * @param ctx - cordis 上下文。
 * @param config - profile patch 里的 config，经 `Config` 校验后的值。
 */
export function apply(ctx, config) {
    const options = resolveConfig(config);

    // 每个 live 状态用一份独立计数；session 结束即释放，避免跨会话串味。
    /** @type {WeakMap<object, {count: number, dry: number, last?: ReturnType<typeof readAssistantRecord>, seq: number}>} */
    const states = new WeakMap();
    /** 单调递增的消息 id 序号，只为本进程内的 pending 去重服务。 */
    let messageIdCounter = 0;

    const stateOf = (session) => {
        let state = states.get(session);
        if (state === undefined) {
            state = { count: 0, dry: 0, last: undefined, seq: 0 };
            states.set(session, state);
        }
        return state;
    };

    // 用 session/event 记录本 turn 的最后一条 assistant/message：钩子触发时
    // 该事件已经 append 完毕，是最省事也最准确的事实来源。
    ctx.on('session/event', (session, event) => {
        if (event?.type === 'assistant/message') {
            stateOf(session).last = readAssistantRecord(event, {
                promisePattern: options.promisePattern,
                donePattern: options.donePattern,
                extraPromisePattern: options.extraPromisePattern,
                extraDonePattern: options.extraDonePattern,
            });
        } else if (event?.type === 'turn/start') {
            const state = stateOf(session);
            // 新一轮开始：续跑计数归零，上一轮的判定事实作废。
            state.count = 0;
            state.dry = 0;
            state.last = undefined;
            state.seq = event.data?.turn ?? 0;
        }
    });

    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
        const state = stateOf(agent.session);
        // 快速定位用的现场事实；两条既有日志里的 where 另有固定格式，不共用。
        const at = `turn=${turn}, step=${state.last?.step}`;
        const decision = decideResume({
            enabled: options.enabled,
            aborted: signal?.aborted === true,
            turn,
            record: state.last,
            resumeCount: state.count,
            maxResume: options.maxResume,
        });
        if (!decision.resume) {
            // v0.3.0：历史上这四种原因（禁用 / 被 abort / 没命中特征词 / 续跑到上限）
            // 共用一条静默 return，运维只能看到「turn 结束、活没干」，无法区分
            // 「护栏本不该拦」和「模型确实在空转」。只给这四种开口：其余原因
            // （has-tool-call / done-claimed …）是多数 turn 的正常结局，逐条打日志
            // 只会把真正的信号淹没。
            if (decision.why === 'max-resume-reached') {
                process.stderr.write(`${LOG_PREFIX} 续跑额度已耗尽（why=max-resume-reached, maxResume=${options.maxResume}, resumeCount=${state.count}, ${at}）\n`);
            } else if (decision.why === 'disabled' || decision.why === 'aborted' || decision.why === 'no-promise') {
                process.stderr.write(`${LOG_PREFIX} 未续跑（why=${decision.why}, ${at}）\n`);
            }
            return;
        }

        const attempt = state.count + 1;
        // 日志文案格式固定，外部验收脚本依赖这一行，不要改。
        const where = `turn=${turn}, step=${state.last?.step}, reason=最后一步无 tool call`;

        // dryRun：只留痕不注入，供统计命中率（观测先于执行）。
        // dry-run 不消耗真实额度，所以用独立的 dry 计数回答「真实运行到第几次
        // 会被耗尽拦下」—— 否则 dryRun 下永远打「本应第 1 次」，耗尽永不现形。
        if (options.dryRun) {
            state.dry += 1;
            if (state.dry > options.maxResume) {
                // dry-run 不消耗额度，真实运行会续跑到上限才耗尽，故已续跑次数 = 上限。
                process.stderr.write(`${LOG_PREFIX} [dry-run] 本应已耗尽续跑额度（why=max-resume-reached, maxResume=${options.maxResume}, resumeCount=${options.maxResume}, ${at}）\n`);
                return;
            }
            process.stderr.write(`${LOG_PREFIX} [dry-run] 本应第 ${state.dry} 次续跑（${where}）\n`);
            return;
        }

        state.count = attempt;
        messageIdCounter += 1;
        const message = createResumeMessage(
            buildResumeText(attempt, options.maxResume),
            `dsh-turn-guard-${agent.session.id}-${turn}-${attempt}-${messageIdCounter}`,
        );

        // inject = send(input, 'next-step', false)：写 next-step 但不唤醒驱动。
        // turn 本来就在跑、马上要再查一次 nextStep.length，不需要 wake。
        agent.inject(message);
        process.stderr.write(`${LOG_PREFIX} 第 ${attempt} 次续跑（${where}）\n`);
    });
}
