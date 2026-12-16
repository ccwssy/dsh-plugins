/**
 * dsh-dispatch-hub —— 审批回传（approval round-trip）的挂载入口。
 *
 * 1.0.0 把原独立包 `dsh-approval-rt`（0.3.4）并入 hub：hub 自己注册
 * `webSubmitApprovals` 服务并挂 `/approvals` 前缀，本文件负责把待决登记表
 * 挂到那个前缀上，并在 `approval/request` 上抢最外层（`prepend`）。
 *
 * 行为与 0.3.4 逐条一致：
 *
 *   - 一边照常把链放下去（人工点击仍是合法路径，R4），一边把请求快照推给主控；
 *   - 主控通过 hub 的独立监听（默认 19912）的 `/approvals` 前缀回填
 *     `allowed-once` / `rejected`；
 *   - 没人回应时按 `timeoutMs` 兜底判拒绝（R3），终态记录保留 `retentionMs`；
 *   - 没有可用的回填监听（独立监听没起来 / 绑定失败）就**不接管**（R4）。
 *
 * @author 小鱼
 */
import { PendingApprovals } from './pending.js';
import { resolveConfig } from './config.js';
import { createApprovalRegistry } from './registry.js';
import { createNotifier, mountApprovalRelay, redactUrl } from './bridge.js';
import { pluginVersion } from '../../a2a.js';

/** 日志前缀：与 1.0.0 合并后的插件名一致。 */
const LOG_PREFIX = 'dsh-dispatch-hub approvals:';

/**
 * 把审批登记表挂到 hub 的 approvals 挂载点上。
 *
 * 调用方（hub 的 `apply()`）必须先完成 `ctx.provide(serviceName, host)` 与
 * 独立监听启动，再把同一个 `host` 传进来：`host.available()` 回答「有没有
 * 一条真能把决定送回去的监听」。
 *
 * @param options.ctx - cordis 上下文（需要 `ctx.on` / `ctx.effect`）。
 * @param options.config - hub config 的 `approval` 段原始值。
 * @param options.host - `createApprovalsHost()` 的返回值。
 * @param options.logger - 告警接收者，默认 console。
 * @returns `{ mounted, reason?, pending?, registry?, relay? }`。
 */
export function mountApprovals(options = {}) {
  const ctx = options.ctx;
  const host = options.host;
  const logger = options.logger ?? console;
  const settings = resolveConfig(options.config);
  const warn = (message) => {
    try {
      const line = `${LOG_PREFIX} ${message}`;
      if (typeof logger?.warn === 'function') logger.warn(line);
      else process.stderr.write(line + '\n');
    } catch {
      // 日志永远不能影响插件挂载
    }
  };

  if (!settings.enabled) {
    warn('disabled (config.approval.enabled = false); host behaviour is untouched');
    return { mounted: false, reason: 'disabled' };
  }

  if (host === null || host === void 0 || typeof host.mount !== 'function') {
    // 服务形状不对：说明版本不配套。不接管，只留痕。
    warn('not mounted: service "' + settings.serviceName + '" has no mount(); host behaviour is untouched');
    return { mounted: false, reason: 'bad-host' };
  }

  // 「没有可用的回填监听 = 不接管」。判断放在挂载之前：否则会把原本
  // 「立刻 unavailable」的明确失败拖成一次等满超时的假挂起（R4 原文要求）。
  if (host.available() !== true) {
    warn('not mounted: the dispatch-hub listener is not running; host behaviour is untouched');
    return { mounted: false, reason: 'unavailable' };
  }

  const notify = createNotifier({
    url: settings.notifyUrl,
    timeoutMs: settings.notifyTimeoutMs,
    token: settings.notifyToken,
    logger: console,
  });

  const pending = new PendingApprovals({
    timeoutMs: settings.timeoutMs,
    retentionMs: settings.retentionMs,
    notify,
    logger: console,
  });

  const registry = createApprovalRegistry({ pending });
  const mounted = host.mount(registry);
  if (mounted.ok !== true) {
    warn('not mounted: ' + String(mounted.reason) + '; host behaviour is untouched');
    pending.close();
    return { mounted: false, reason: mounted.reason };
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
    ' on the dispatch-hub listener' +
    ' timeoutMs=' + settings.timeoutMs +
    ' retentionMs=' + settings.retentionMs +
    // notifyUrl 允许带 userinfo，这一行会进 profile 加载日志：同样脱敏。
    ' notify=' + (settings.notifyUrl === '' ? 'off' : redactUrl(settings.notifyUrl)) +
    ' version=' + pluginVersion(),
  );

  return { mounted: true, pending, registry, prefix: mounted.prefix };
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
