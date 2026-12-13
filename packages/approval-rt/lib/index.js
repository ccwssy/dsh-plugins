/**
 * dsh-approval-rt —— 审批回传（approval round-trip）。
 *
 * 要解决的问题（需求书 §1）：A2A 派工把权限下成 `workspace-write` 后，被派工方
 * 越界写文件会触发沙箱升权，事件流出现 `approval/asked` 然后**永久停住** ——
 * 桌面版的 Web UI 应答者只把请求挂在界面上等人点，无人值守时没人点。
 *
 * 本插件在 `approval/request` 上抢最外层（`prepend`），一边照常把链放下去
 * （人工点击仍是合法路径，R4），一边把请求快照推给主控；主控通过
 * **`dsh-web-submit` 的独立监听**（默认 19912）回填 `allowed-once` /
 * `rejected`。没人回应时按 `timeoutMs` 兜底判拒绝，保证 turn 一定收尾（R3）。
 *
 * **0.2.0 起不再自开任何监听**（R1/R2）。审批面挂到 web-submit 已经开着的
 * 那个监听上，作为它的 `/approvals` 前缀：
 *
 *   - 端口：没有新增，用的就是 19912；
 *   - 鉴权：没有新增，用的就是那台监听的 Bearer token；
 *   - 伪造闸：没有新增，用的就是那台监听的 `rejectForgedRequest`。
 *
 * 取挂载点靠 cordis 服务 `webSubmitApprovals`（由 web-submit `ctx.provide`）。
 * **拿不到它就不接管审批** —— 没有回填通道却接管，会把宿主原本「立即
 * unavailable」的明确失败拖成一次等满超时的假挂起（R4）。
 *
 * @author 小鱼2
 */
import { Config, resolveConfig } from './config.js';
import { PendingApprovals } from './pending.js';
import { createNotifier, mountApprovalRelay, redactUrl } from './bridge.js';
import { createApprovalRegistry } from './registry.js';
import { pluginVersion } from './version.js';

export const name = 'dsh-approval-rt';

/**
 * 需要宿主提供一个「审批面挂载点」。
 *
 * `webSubmitApprovals` 是 web-submit 暴露的 cordis 服务（见那边的
 * `approvals-host.js`）。声明成**必需**依赖是刻意的：服务不在时本插件
 * 整个不激活，`approval/request` 上一个监听器都不会挂 —— 这正是 R4 要的
 * 「装而未启用时不得改变任何行为」，比在 apply() 里判空更硬。
 */
export const inject = ['webSubmitApprovals'];

export { Config };

/**
 * 审批面在宿主监听上的路径前缀 —— **只作为常量导出，路由归宿主**。
 *
 * 真实前缀由宿主挂载时回传（`mounted.prefix`）；这里这份是给外部脚本
 * 与文档用的参考值，本插件不拿它做任何路由判断。
 */
export const DEFAULT_APPROVALS_PREFIX = '/approvals';

/** 日志前缀：验收与排障依赖这一行格式，不要改。 */
const LOG_PREFIX = 'dsh: approval-rt:';

/**
 * 插件入口。
 *
 * @param ctx - cordis 上下文（已注入 `webSubmitApprovals`）。
 * @param config - profile patch 的 config，经 `Config` 校验后的值。
 */
export function apply(ctx, config) {
    const options = resolveConfig(config);
    const warn = (message) => {
        try {
            process.stderr.write(`${LOG_PREFIX} ${message}\n`);
        } catch {
            // 日志永远不能影响插件挂载
        }
    };

    if (!options.enabled) {
        warn('disabled (config.enabled = false); host behaviour is untouched');
        return;
    }

    const host = ctx[options.serviceName];
    if (host === null || host === void 0 || typeof host.mount !== 'function') {
        // 注入成功但服务形状不对：说明版本不配套。不接管，只留痕。
        warn('not mounted: service "' + options.serviceName + '" has no mount(); host behaviour is untouched');
        return;
    }

    // 「没有可用的回填监听 = 不接管」。判断放在挂载之前：否则会把原本
    // 「立刻 unavailable」的明确失败拖成一次等满超时的假挂起（R4 原文要求）。
    if (host.available() !== true) {
        warn('not mounted: the web-submit listener is not running; host behaviour is untouched');
        return;
    }

    const notify = createNotifier({
        url: options.notifyUrl,
        timeoutMs: options.notifyTimeoutMs,
        token: options.notifyToken,
        logger: console,
    });

    const pending = new PendingApprovals({
        timeoutMs: options.timeoutMs,
        retentionMs: options.retentionMs,
        notify,
        logger: console,
    });

    const registry = createApprovalRegistry({ pending });
    const mounted = host.mount(registry);
    if (mounted.ok !== true) {
        warn('not mounted: ' + String(mounted.reason) + '; host behaviour is untouched');
        pending.close();
        return;
    }

    const { dispose } = mountApprovalRelay({
        ctx,
        pending,
        logger: console,
    });

    // 卸载顺序：先摘监听器（不再有新请求进来），再摘登记表（主控立刻看不到
    // 这个面的入口），最后收尾剩余待决。反过来会在卸载瞬间让回填打在
    // 一张已经没人消费的登记表上。
    ctx.effect(() => () => {
        dispose();
        mounted.dispose();
        pending.close();
    });

    warn(
        'mounted: prefix=' + String(mounted.prefix) +
        ' on the web-submit listener' +
        ' timeoutMs=' + options.timeoutMs +
        ' retentionMs=' + options.retentionMs +
        // notifyUrl 允许带 userinfo，这一行会进 profile 加载日志：同样脱敏。
        ' notify=' + (options.notifyUrl === '' ? 'off' : redactUrl(options.notifyUrl)) +
        ' version=' + pluginVersion(),
    );
}

/**
 * 给宿主与服务之外的地方用的挂载入口（主要给测试与诊断脚本）。
 *
 * @param host - 宿主挂载点（形状同 `createApprovalsHost()` 的返回值）。
 * @param options - `{ timeoutMs, retentionMs, notify, logger }`。
 * @returns `{ pending, registry, mounted }`；挂载失败时 `mounted.ok === false`。
 */
export function mountOn(host, options = {}) {
    const pending = new PendingApprovals({
        timeoutMs: options.timeoutMs ?? 120000,
        retentionMs: options.retentionMs ?? 600000,
        notify: options.notify ?? null,
        logger: options.logger ?? console,
    });
    const registry = createApprovalRegistry({ pending });
    const mounted = host.mount(registry);
    return { pending, registry, mounted };
}
