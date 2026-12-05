/**
 * dsh-approval-rt 配置：默认值、归一化、以及给 Loader 用的 Standard Schema。
 *
 * 无运行时依赖：cordis 只要求 `Config` 具备 `~standard` 的同步 `validate`
 * （`@deepseek-ai/cordis/lib/index.js:244-250`），手写一个就够，不必引 schemastery。
 *
 * @author 小鱼2
 */

/**
 * 默认配置。
 *
 * `listenPort` 默认 0 = 不启动监听。这是刻意的：**没有回填通道就不接管审批**，
 * 插件加载后对现有行为零影响（需求书 R4）。要用就显式配端口 + token。
 */
export const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    listenHost: '0.0.0.0',
    listenPort: 0,
    token: '',
    tokenEnv: 'DSH_APPROVAL_RT_TOKEN',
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
/** 终态保留下界：太短会让「过期回填」变成「未知请求」，判据 A5 失去区分力。 */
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
        listenHost: normalizeHost(raw.listenHost),
        listenPort: normalizePort(raw.listenPort),
        token: typeof raw.token === 'string' ? raw.token.trim() : DEFAULT_CONFIG.token,
        tokenEnv: normalizeName(raw.tokenEnv, DEFAULT_CONFIG.tokenEnv),
        timeoutMs: normalizeRange(raw.timeoutMs, DEFAULT_CONFIG.timeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
        retentionMs: normalizeRange(raw.retentionMs, DEFAULT_CONFIG.retentionMs, MIN_RETENTION_MS, MAX_RETENTION_MS),
        notifyUrl: normalizeUrl(raw.notifyUrl),
        notifyTimeoutMs: normalizeRange(raw.notifyTimeoutMs, DEFAULT_CONFIG.notifyTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
        publicUrl: typeof raw.publicUrl === 'string' ? raw.publicUrl.trim().replace(/\/+$/, '') : DEFAULT_CONFIG.publicUrl,
    };
}

/**
 * 监听地址：空串和非字符串一律回退默认值。
 * 不用 `localhost` 之类别名 —— 绑定字面量，避免解析歧义。
 */
export function normalizeHost(value) {
    if (typeof value !== 'string') return DEFAULT_CONFIG.listenHost;
    const trimmed = value.trim();
    return trimmed === '' ? DEFAULT_CONFIG.listenHost : trimmed;
}

/** 端口：0 = 关闭监听；非整数或越界回退默认值（0）。 */
export function normalizePort(value) {
    if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_CONFIG.listenPort;
    if (value < 0 || value > 65535) return DEFAULT_CONFIG.listenPort;
    return value;
}

/** 环境变量名：必须是合法的 shell 标识符形状，否则回退默认。 */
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

/**
 * 实际生效的 token：配置值优先，其次读环境变量。
 *
 * 环境变量在**每次调用时**读取，这样轮换 token 不需要重挂插件
 * （与 dsh-web-submit 的 `a2aPeers[].tokenFile` 一致的做法）。
 *
 * @param config - `resolveConfig` 的输出。
 * @param env - 环境变量表，默认 `process.env`。
 * @returns token 原文，未配置时是空串。
 */
export function resolveToken(config, env = process.env) {
    if (typeof config.token === 'string' && config.token !== '') return config.token;
    const fromEnv = env?.[config.tokenEnv];
    return typeof fromEnv === 'string' ? fromEnv.trim() : '';
}

/**
 * 是否具备真实的远程回填通道。
 *
 * 只有「监听器起来了」才算 —— 推送地址（`notifyUrl`）只负责告知主控，
 * 主控收到之后仍要靠监听器回填。没有监听器就没有回填，插件此时必须
 * **完全不接管** `approval/request`，否则会把原本「立即 unavailable」的
 * 明确失败拖成一次超时（需求书 R4：不装/未配置时行为与改动前一致）。
 *
 * @returns true 表示可以接管审批。
 */
export function hasTransport(config, env = process.env) {
    if (config.enabled !== true) return false;
    if (config.listenPort <= 0) return false;
    return resolveToken(config, env) !== '';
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
            if (raw.listenPort !== undefined
                && (typeof raw.listenPort !== 'number' || !Number.isInteger(raw.listenPort)
                    || raw.listenPort < 0 || raw.listenPort > 65535)) {
                issues.push({ message: 'listenPort 必须是 0 到 65535 之间的整数（0 = 关闭监听）' });
            }
            if (raw.listenHost !== undefined && typeof raw.listenHost !== 'string') {
                issues.push({ message: 'listenHost 必须是字符串' });
            }
            if (raw.token !== undefined && typeof raw.token !== 'string') {
                issues.push({ message: 'token 必须是字符串' });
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
