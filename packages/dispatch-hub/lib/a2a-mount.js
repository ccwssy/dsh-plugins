/**
 * dsh-dispatch-hub — A2A 三个面的装配（宿主路由、独立监听、a2a_call 工具）。
 *
 * 0.9.3 从 index.js 的 apply() 里搬出。行为零变化，顺序也不能变：
 *
 *   ① 宿主前缀路由（loopback）→ ② approvals 服务名 + 独立监听（跨机）
 *   → ③ a2a_call 工具注册
 *
 * 三者都「失败只告警」：/x 与宿主 Web UI 必须照常服务，这与原来逐段 try/catch
 * 的策略一致。approvals 挂载点必须先建、后 expose、最后才交给监听 —— 别的插件
 * 要 inject 到它，而它必须先知道监听有没有真起来。
 *
 * @author 小鱼2
 */
import { mountA2A } from "../a2a.js";
import { startA2AServer } from "../a2a-server.js";
import { registerA2ATool } from "../a2a-tool.js";
import { APPROVALS_SERVICE_NAME, createApprovalsHost } from "../approvals-host.js";
import { hostGateFromContext } from "../security-gates.js";

/**
 * One dependency set for every A2A surface.
 *
 * The host mount and the standalone listener MUST share this object: the protocol
 * logic exists only in a2a.js, so two different dep sets would let liveness,
 * history paging or permission handling drift between the loopback surface and
 * the LAN one.
 *
 * @param options.config - plugin config.
 * @param options.ctx - cordis context (webServer for port/protocol).
 * @param options.rpc - the /api RPC closure from apply().
 * @param options.sessionOps - createSessionOps() result.
 * @param options.io - { readBody, sendJson } from index.js.
 */
export function createA2ADeps(options) {
  const config = options.config;
  const ctx = options.ctx;
  const sessionOps = options.sessionOps;
  return {
    rpc: options.rpc,
    readHistory: sessionOps.readHistory,
    liveSession: sessionOps.liveSession,
    ensureWorkspace: sessionOps.ensureWorkspace,
    attachSession: sessionOps.attachSession,
    setSessionPermission: sessionOps.setSessionPermission,
    isTrustedHost: (host) => hostGateFromContext(ctx)(host),
    readBody: options.io.readBody,
    sendJson: options.io.sendJson,
    pollIntervalMs: config.pollIntervalMs,
    maxBodyBytes: config.maxBodyBytes,
    maxWaitMs: config.a2aMaxWaitMs,
    defaultPermission: config.a2aDefaultPermission || config.defaultPermission,
    // Deployment-wide agent preset for A2A sessions. Empty leaves
    // session.create without the field, which is how the harness applies its
    // own registry default.
    agentPreset: config.a2aAgentPreset,
    cwd: () => process.cwd(),
    port: () => ctx.webServer.port,
    protocol: ctx.webServer.protocol ?? "http:",
  };
}

/**
 * Mount all three A2A surfaces. Every failure downgrades to a warning.
 *
 * Order matters: host route → approvals service + standalone listener →
 * a2a_call tool. The approvals service is exposed before the listener starts
 * because other plugins inject it and it must already know whether the listener
 * really came up (its available() decides whether they take approvals over).
 *
 * @returns {{approvals: object}} the approvals host exposed under APPROVALS_SERVICE_NAME.
 */
export function mountA2ASurfaces(options) {
  const ctx = options.ctx;
  const config = options.config;
  const logger = options.logger ?? console;
  if (config.a2aEnabled === true) mountHostRoute(ctx, config, options.deps, logger);
  const listener = { handle: null };
  const serviceName = options.approvalServiceName ?? APPROVALS_SERVICE_NAME;
  const approvalsHost = provideApprovals(ctx, logger, listener, serviceName);
  if (config.a2aListenPort !== 0) {
    startStandaloneListener(ctx, config, options.deps, approvalsHost, listener, logger);
  }
  registerTool(ctx, config, logger);
  return { approvals: approvalsHost };
}

/** ① 宿主前缀路由（loopback）。挂不上只告警：/x 必须继续服务。 */
function mountHostRoute(ctx, config, deps, logger) {
  const a2aPrefix = config.a2aPrefix.replace(/\/+$/, "");
  // ctx.effect() takes an *effect function* that returns a disposer; the host
  // route table is entered from inside it. Passing a route object straight to
  // ctx.effect made the runner call .execute on it, which is not a function
  // ("runner.execute.call is not a function") — the whole A2A surface then
  // failed to mount while /x kept serving, so the failure was easy to miss.
  const a2aRegister = (route) =>
    ctx.effect(() => ctx.webServer.register(route), "dsh-dispatch-hub a2a routes");
  try {
    mountA2A({
      prefix: a2aPrefix,
      register: a2aRegister,
      deps,
    });
  } catch (error) {
    // A broken A2A mount must not take the /x surface down with it.
    logger.warn(
      "dsh-dispatch-hub: cannot mount the A2A surface at " + a2aPrefix + ": " +
        String((error && error.message) || error),
    );
  }
}

/** ②a approvals 挂载点：先建、后 expose，最后才交给监听（不是新开端口）。 */
function provideApprovals(ctx, logger, listener, serviceName) {
  const approvalsHost = createApprovalsHost({
    logger,
    getTransport: () => listener.handle,
  });
  try {
    ctx.provide(serviceName, approvalsHost);
  } catch (error) {
    // 已经有人占了这个服务名（重复安装）。审批面因此不可用，但 A2A 与 /x
    // 必须照常服务，所以只告警。
    logger.warn(
      "dsh-dispatch-hub: could not provide " + serviceName + ": " +
        String((error && error.message) || error),
    );
  }
  return approvalsHost;
}

/**
 * ②b 独立 A2A 监听（跨机可达）。
 *
 * 宿主的 ctx.webServer 只绑 loopback，dsh web --host 又只收单个具体地址，所以
 * 跨机 A2A 只能由插件自己开一个「只跑 A2A」的监听。失败只告警，/x 与宿主 Web
 * UI 必须照常服务（与 mountHostRoute 的失败策略一致）。
 */
function startStandaloneListener(ctx, config, deps, approvals, listener, logger) {
  try {
    listener.handle = startA2AServer({
      config,
      deps,
      approvals,
      logger,
    });
    ctx.effect(() => () => listener.handle.close(), "dsh-dispatch-hub standalone a2a listener");
  } catch (error) {
    logger.warn(
      "dsh-dispatch-hub: standalone A2A listener failed: " + String((error && error.message) || error),
    );
  }
}

/** ③ a2a_call 工具（替代 ask-peer.py / ask-peer.sh 等外壳脚本）。 */
function registerTool(ctx, config, logger) {
  // 在 agent 侧注册；宿主没有工具注册表时只告警，不影响 /x。
  try {
    const dispose = registerA2ATool({ ctx, config, logger });
    ctx.effect(() => dispose, "dsh-dispatch-hub a2a_call tool");
  } catch (error) {
    logger.warn(
      "dsh-dispatch-hub: a2a_call tool registration failed: " + String((error && error.message) || error),
    );
  }
}
