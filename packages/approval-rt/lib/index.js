/**
 * dsh-approval-rt —— 审批回传（approval round-trip）。
 *
 * 要解决的问题（需求书 §1）：A2A 派工把权限下成 `workspace-write` 后，被派工方
 * 越界写文件会触发沙箱升权，事件流出现 `approval/asked` 然后**永久停住** ——
 * 桌面版的 Web UI 应答者只把请求挂在界面上等人点，无人值守时没人点。
 *
 * 本插件在 `approval/request` 上抢最外层（`prepend`），一边照常把链放下去
 * （人工点击仍是合法路径，R4），一边把请求快照推给主控；主控通过独立 HTTP
 * 监听回填 `allowed-once` / `rejected`。没人回应时按 `timeoutMs` 兜底判拒绝，
 * 保证 turn 一定收尾（R3）。
 *
 * 未配置监听端口 / token 时**完全不接管**，宿主行为与装之前逐字一致（R4）。
 *
 * @author 小鱼2
 */
import { Config, hasTransport, resolveConfig, resolveToken } from './config.js';
import { PendingApprovals } from './pending.js';
import { createNotifier, mountApprovalRelay } from './bridge.js';
import { APPROVALS_PREFIX, startApprovalServer } from './server.js';
import { pluginVersion } from './version.js';

export const name = 'dsh-approval-rt';

/**
 * 不声明任何服务依赖。
 *
 * 只挂一个锅 `approval/request` 监听器 + 一个自带监听端口，不需要
 * `webServer` / `sessions` / `approval` 任何服务 —— 这也让「装了但没配」
 * 的路径完全无副作用（不进入加载序，不影响宿主服务图）。
 */
export const inject = [];

export { Config };

export const DEFAULT_APPROVALS_PREFIX = APPROVALS_PREFIX;

/** 日志前缀：验收与排障依赖这一行格式，不要改。 */
const LOG_PREFIX = 'dsh: approval-rt:';

/**
 * 插件入口。
 *
 * @param ctx - cordis 上下文。
 * @param config - profile patch 的 config，经 `Config` 校验后的值。
 */
export function apply(ctx, config) {
    const options = resolveConfig(config);
    const warn = (message) => process.stderr.write(`${LOG_PREFIX} ${message}\n`);

    if (!options.enabled) {
        warn('disabled (config.enabled = false); host behaviour is untouched');
        return;
    }

    // 「没配监听 = 没有回填通道 = 不接管」。
    // 这一步在挂任何监听器之前判断：否则会把原本「立刻 unavailable」的明确
    // 失败，拖成一次等满超时的假挂起（R4 的原文要求）。
    if (!hasTransport(options)) {
        const reason = options.listenPort <= 0
            ? 'listenPort is 0 (remote approvals disabled)'
            : 'no token configured (set config.token or ' + options.tokenEnv + ')';
        warn(`not mounted: ${reason}; host behaviour is untouched`);
        return;
    }

    const notify = createNotifier({
        url: options.notifyUrl,
        timeoutMs: options.notifyTimeoutMs,
        logger: console,
    });

    const pending = new PendingApprovals({
        timeoutMs: options.timeoutMs,
        retentionMs: options.retentionMs,
        notify,
        logger: console,
    });

    const server = startApprovalServer({
        host: options.listenHost,
        port: options.listenPort,
        // 每次请求现读，token 轮换不需要重挂插件。
        token: () => resolveToken(options),
        pending,
        logger: console,
    });

    const { dispose } = mountApprovalRelay({
        ctx,
        pending,
        logger: console,
    });

    // 卸载顺序：先断监听（不再有新回填进来），再摘监听器，最后收尾剩余待决。
    // 反过来的话，卸载瞬间会有回填打在一个已经没人消费的登记表上。
    ctx.effect(() => () => {
        dispose();
        pending.close();
        void server.close();
    });

    warn(
        'mounted: listen=' + options.listenHost + ':' + server.port +
        ' prefix=' + APPROVALS_PREFIX +
        ' timeoutMs=' + options.timeoutMs +
        ' retentionMs=' + options.retentionMs +
        ' notify=' + (options.notifyUrl === '' ? 'off' : options.notifyUrl) +
        ' version=' + pluginVersion(),
    );

    // 监听器绑定失败（端口被占）不抛：插件其余部分仍然可用，主控能通过
    // health 看到 `error`，比整个插件挂载失败要好。
    if (server.error !== null) {
        warn('listener failed on ' + options.listenHost + ':' + options.listenPort + ': ' + String(server.error?.message ?? server.error));
    }
}
