/**
 * dsh-dispatch-hub — apply() 里的配置归一。
 *
 * 0.9.3 从 index.js 搬出：路由表与「运维逃生开关」是配置的纯函数，与闭包无关。
 * 搬出来是为了让 apply() 只剩装配顺序，改一条路由不必先读一百行 handler。
 *
 * @author 小鱼2
 */

/**
 * Every /x route this plugin serves, all derived from `config.routePrefix`.
 *
 * @param config - the plugin config (routePrefix already validated by Config).
 * @returns {prefix, headless, status, events, health, active, instances, history, adopt, restart, cancel}
 */
export function resolveRoutes(config) {
  const prefix = config.routePrefix.replace(/\/+$/, "");
  return {
    prefix,
    headless: prefix + "/headless",
    status: prefix + "/headless/status",
    events: prefix + "/headless/events",
    health: prefix + "/headless/health",
    active: prefix + "/headless/active",
    instances: prefix + "/headless/instances",
    history: prefix + "/headless/history",
    adopt: prefix + "/headless/adopt",
    restart: prefix + "/headless/restart",
    cancel: prefix + "/headless/cancel",
  };
}

/** Ops escape hatch: accept an out-of-range host without editing the profile. */
export function resolveAllowUnsupported(config, env = process.env) {
  return (
    config.allowUnsupportedDsh === true ||
    ["1", "true", "yes", "on"].includes(
      String(env.DSH_WEB_SUBMIT_ALLOW_UNSUPPORTED || "").trim().toLowerCase(),
    )
  );
}
