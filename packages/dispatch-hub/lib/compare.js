/**
 * dsh-dispatch-hub — 版本字符串解析与比较（自 semver 的一个子集）。
 *
 * 0.9.3 从 index.js 原样搬出：纯函数、无闭包依赖，最难出错的一块先搬，
 * 用来验证「拆分不改行为」这条主线。index.js 仍然 re-export 这三个名字，
 * 外部导入路径（含单测）不变。
 *
 * @author 小鱼2
 */

/** Parse `1.2.3` / `v1.2.3-rc.4`; undefined when the text is not a version. */
export function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(text ?? "").trim());
  if (match === null) return void 0;
  return {
    nums: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] === void 0 ? [] : match[4].split("."),
  };
}

/** Semver ordering (numeric parts, then prerelease; a release outranks its prereleases). */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (left === void 0 || right === void 0) return void 0;
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] < right.nums[i] ? -1 : 1;
  }
  return comparePrerelease(left.pre, right.pre);
}

/** One prerelease identifier against another: numeric parts beat alphanumerics. */
function compareIdentifier(p, q) {
  const pNumeric = /^\d+$/.test(p);
  const qNumeric = /^\d+$/.test(q);
  if (pNumeric && qNumeric) {
    const delta = Number(p) - Number(q);
    if (delta !== 0) return delta < 0 ? -1 : 1;
    return 0;
  }
  if (pNumeric) return -1;
  if (qNumeric) return 1;
  if (p !== q) return p < q ? -1 : 1;
  return 0;
}

/** Prerelease ordering: numeric identifiers compare numerically, others as strings. */
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const p = left[i];
    const q = right[i];
    if (p === void 0) return -1;
    if (q === void 0) return 1;
    const verdict = compareIdentifier(p, q);
    if (verdict !== 0) return verdict;
  }
  return 0;
}

/** Whether a dsh version falls inside SUPPORTED_DSH_RANGE. */
export function satisfiesDsh(version) {
  const verdict = satisfiesRange(version, SUPPORTED_DSH_RANGE);
  return verdict === undefined ? false : verdict;
}

/**
 * dsh-dispatch-hub 1.1.1 起面向 dsh 0.4.x：下界 0.4.0-rc.1（带 prerelease，
 * 这样 `0.4.0-rc.1` 才能满足 SemVer 的 prerelease 规则），上界 `<0.5.0`。
 *
 * 这里是范围的**唯一来源**：package.json 顶层 `engines.dsh` 与 peerDependencies
 * 抄同一串，index.js re-export 给 health/report 用（写在 dsh.engines 里不会被读取）。
 */
export const SUPPORTED_DSH_RANGE = ">=0.4.0-rc.1 <0.5.0";

/**
 * 判定 `>=a <b` 形式的区间（低含、高不含）。
 *
 * 只认这一种形态：插件只支持自己写的范围，解析不了就返回 undefined
 * （调用方按「未知」处理，不误判成不兼容）。
 *
 * @param version - 被测版本。
 * @param range - `>=a <b`、`>=a` 或 `<b`。
 * @returns 是否满足；range/version 无法解析时 undefined。
 */
export function satisfiesRange(version, range) {
  const parts = String(range ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return void 0;
  let low;
  let high;
  for (const part of parts) {
    if (part.startsWith(">=")) low = part.slice(2);
    else if (part.startsWith("<")) high = part.slice(1);
    else return void 0;
  }
  if (parseVersion(version) === void 0) return void 0;
  if (low !== void 0 && parseVersion(low) === void 0) return void 0;
  if (high !== void 0 && parseVersion(high) === void 0) return void 0;
  const above = low === void 0 ? true : compareVersions(version, low) >= 0;
  const below = high === void 0 ? true : compareVersions(version, high) < 0;
  return above && below;
}
