/**
 * dsh-guard-turn-complete 配置：默认值、归一化、以及给 Loader 用的 Standard Schema。
 *
 * 无运行时依赖：cordis 只要求 `Config` 具备 `~standard` 的同步 `validate`
 * （`cordis/lib/index.js:244-250`），手写一个就够了，不必引 schemastery。
 */

/**
 * 默认配置：续跑上限 1，与 dsh 的 maxConsecutiveWakes 同类护栏。
 *
 * `dryRun` 默认 true：只打 `[dry-run]` 日志不注入，供维护者拿真实任务样本
 * 核命中率后再切真注入（施工惯例：观测先于执行）。
 */
export const DEFAULT_CONFIG = Object.freeze({ enabled: true, maxResume: 1, dryRun: true });

/** 续跑上限的硬上界：再高也只是把「说而不做」放大成死循环。 */
export const MAX_RESUME_CEILING = 10;

/**
 * 归一化一个配置值。
 * @param value - 原始配置（YAML 里的 config 块，可能缺字段或类型不对）。
 * @returns 完整且合法的配置；非法值回退默认值。
 */
export function resolveConfig(value) {
    const raw = value !== null && typeof value === 'object' ? value : {};
    const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_CONFIG.enabled;
    const dryRun = typeof raw.dryRun === 'boolean' ? raw.dryRun : DEFAULT_CONFIG.dryRun;
    return {
        enabled,
        maxResume: normalizeMaxResume(raw.maxResume),
        dryRun,
    };
}

/**
 * 校验续跑上限：非整数、负数、超上界一律回退默认值。
 * @param value - 原始值。
 * @returns 合法的续跑上限。
 */
export function normalizeMaxResume(value) {
    if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_CONFIG.maxResume;
    if (value < 0 || value > MAX_RESUME_CEILING) return DEFAULT_CONFIG.maxResume;
    return value;
}

/** Standard Schema（v1）契约，供 cordis 的 resolveConfig 同步校验。 */
export const Config = {
    '~standard': {
        version: 1,
        vendor: 'dsh-guard-turn-complete',
        validate(value) {
            const raw = value !== null && typeof value === 'object' ? value : {};
            const issues = [];
            if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
                issues.push({ message: 'enabled 必须是布尔值' });
            }
            if (raw.dryRun !== undefined && typeof raw.dryRun !== 'boolean') {
                issues.push({ message: 'dryRun 必须是布尔值' });
            }
            if (raw.maxResume !== undefined
                && (typeof raw.maxResume !== 'number' || !Number.isInteger(raw.maxResume) || raw.maxResume < 0 || raw.maxResume > MAX_RESUME_CEILING)) {
                issues.push({ message: `maxResume 必须是 0 到 ${MAX_RESUME_CEILING} 之间的整数` });
            }
            if (issues.length > 0) return { issues };
            return { value: resolveConfig(raw) };
        },
    },
};
