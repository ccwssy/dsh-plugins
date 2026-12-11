/**
 * dsh-web-submit — 版本字符串解析与比较（自 semver 的一个子集）。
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
  const low = compareVersions(version, "0.2.1-alpha.4");
  const high = compareVersions(version, "0.3.0");
  return low !== void 0 && high !== void 0 && low >= 0 && high < 0;
}
