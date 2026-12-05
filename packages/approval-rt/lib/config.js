/**
 * dsh-approval-rt 配置：默认值、归一化、以及给 Loader 用的 Standard Schema。
 *
 * 无运行时依赖：cordis 只要求 `Config` 具备 `~standard` 的同步 `validate`
 * （`@deepseek-ai/cordis/lib/index.js:244-250`），手写一个就够，不必引 schemastery。
 *
 * **0.2.0 起没有监听相关字段了。** 0.1.0 的 `listenHost` / `listenPort` /
 * `token` / `tokenEnv` 全部删除：审批面不再自开端口，改挂到 `dsh-web-submit`
 * 的独立监听上，鉴权用的是那台监听本来就有的 Bearer token（需求书 R1/R2）。
 * 留一个没人读的 `listenPort` 只会让部署者以为写它能生效。
 *
 * @author 小鱼2
 */

/**
 * 默认配置。
 *
 * `enabled` 默认 true，但「启用」不等于「接管」：真正的判据是宿主有没有
 * 可挂载的监听（见 `lib/index.js` 的 `mountOn`）。没有监听就完全不接管
 * `approval/request`，宿主行为与装之前逐字一致（R4）。
 */
export const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    serviceName: 'webSubmitApprovals',
    timeoutMs: 120000,
    retentionMs: 600000,
    notifyUrl: '',
    notifyTimeoutMs: 5000,
    publicUrl: '',
});

/** 超时下界：太短的窗口主控来不及决策，等于直接拒绝。 */
export const MIN_TIMEOUT_MS = 1000;
/** 超时上界：再长就回到「无限期挂着」的老问题。 */
export const MAX_TIMEOUT_MS = 3600000;
/** 终态保留下界：太短会让「过期回填」变成「未知请求」，A5 判据就失去区分力。 */
export const MIN_RETENTION_MS = 1000;
/** 终态保留上界：记录只增不减会吃内存。 */
export const MAX_RETENTION_MS = 86400000;

/**
 * 归一化一个配置值。
 * @param value - 原始配置（YAML 里的 config 块，可能缺字段或类型不对）。
 * @returns 完整且合法的配置；非法值回退默认值。
 */
export function resolveConfig(value) {
    const raw = value !== null && typeof value === 'object' ? value : {};
    return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_CONFIG.enabled,
        serviceName: normalizeName(raw.serviceName, DEFAULT_CONFIG.serviceName),
        timeoutMs: normalizeRange(raw.timeoutMs, DEFAULT_CONFIG.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
        retentionMs: normalizeRange(raw.retentionMs, DEFAULT_CONFIG.retentionMs, MIN_RETENTION_MS, MAX_RETENTION_MS),
        notifyUrl: normalizeUrl(raw.notifyUrl),
        notifyTimeoutMs: normalizeRange(raw.notifyTimeoutMs, DEFAULT_CONFIG.notifyTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
        publicUrl: typeof raw.publicUrl === 'string' ? raw.publicUrl.trim().replace(/\/+$/, '') : DEFAULT_CONFIG.publicUrl,
    };
}

/**
 * 服务名：必须是 cordis 认得的标识符形状，否则回退默认。
 *
 * 名字写错等于「挂到一个不存在的服务上」，插件会静默不工作 —— 所以在
 * schema 校验期就挡下来，而不是等到运行时发现 404。
 *
 * @param value - 原始值。
 * @param fallback - 回退值。
 * @returns 合法的服务名。
 */
export function normalizeName(value, fallback) {
    if (typeof value !== 'string') return fallback;
    const trimmed = value.trim();
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed) ? trimmed : fallback;
}

/** 数值区间：非数字、非有限、越界一律回退默认值。 */
export function normalizeRange(value, fallback, low, high) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    if (value < low || value > high) return fallback;
    return Math.trunc(value);
}

/** 回调地址：空串表示不推送；写了但不是合法 URL 直接抛错（静默忽略等于没配）。 */
export function normalizeUrl(value) {
    if (value === undefined || value === null) return DEFAULT_CONFIG.notifyUrl;
    if (typeof value !== 'string') throw new Error('notifyUrl 必须是字符串');
    const trimmed = value.trim();
    if (trimmed === '') return '';
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`notifyUrl 不是合法 URL：${trimmed}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`notifyUrl 必须是 http/https：${trimmed}`);
    }
    return trimmed;
}

/** Standard Schema（v1）契约，供 cordis 的 resolveConfig 同步校验。 */
export const Config = {
    '~standard': {
        version: 1,
        vendor: 'dsh-approval-rt',
        validate(value) {
            const raw = value !== null && typeof value === 'object' ? value : {};
            const issues = [];
            if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
                issues.push({ message: 'enabled 必须是布尔值' });
            }
            if (raw.serviceName !== undefined
                && (typeof raw.serviceName !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.serviceName.trim()))) {
                issues.push({ message: 'serviceName 必须是合法标识符（默认 webSubmitApprovals）' });
            }
            for (const [field, low, high] of [
                ['timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS],
                ['retentionMs', MIN_RETENTION_MS, MAX_RETENTION_MS],
                ['notifyTimeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS],
            ]) {
                const v = raw[field];
                if (v === undefined) continue;
                if (typeof v !== 'number' || !Number.isFinite(v) || v < low || v > high) {
                    issues.push({ message: `${field} 必须是 ${low} 到 ${high} 之间的数字` });
                }
            }
            if (raw.notifyUrl !== undefined) {
                try {
                    normalizeUrl(raw.notifyUrl);
                } catch (error) {
                    issues.push({ message: String(error.message ?? error) });
                }
            }
            if (issues.length > 0) return { issues };
            return { value: resolveConfig(raw) };
        },
    },
};
