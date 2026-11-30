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
export const DEFAULT_CONFIG = Object.freeze({
    enabled: true,
    maxResume: 1,
    dryRun: true,
    // 判定特征词留空 = 用 guard.js 里覆盖中英文的默认正则。
    // 想换语言/措辞就传正则源码字符串，例：'let me|i will|下一步'
    promisePattern: undefined,
    donePattern: undefined,
});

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
        promisePattern: normalizePatternField(raw.promisePattern, 'promisePattern'),
        donePattern: normalizePatternField(raw.donePattern, 'donePattern'),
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

/**
 * 把配置里的正则源码解析成 RegExp；缺省或非法一律返回 undefined（走内置默认）。
 * @param value - 正则源码字符串（也接受已有的 RegExp）。
 * @param field - 字段名，用于报错文案。
 * @returns RegExp 或 undefined。
 */
export function normalizePatternField(value, field) {
    if (value === undefined) return undefined;
    if (value instanceof RegExp) return value;
    if (typeof value !== 'string' || value.trim() === '') return undefined;
    try {
        return new RegExp(value, 'i');
    } catch (error) {
        throw new Error(`${field} 不是合法的正则：${String(error)}`);
    }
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
            for (const field of ['promisePattern', 'donePattern']) {
                const v = raw[field];
                if (v === undefined) continue;
                if (v instanceof RegExp) continue;
                if (typeof v !== 'string') {
                    issues.push({ message: `${field} 必须是正则源码字符串` });
                    continue;
                }
                try {
                    new RegExp(v, 'i');
                } catch {
                    issues.push({ message: `${field} 不是合法的正则：${v}` });
                }
            }
            if (issues.length > 0) return { issues };
            return { value: resolveConfig(raw) };
        },
    },
};
