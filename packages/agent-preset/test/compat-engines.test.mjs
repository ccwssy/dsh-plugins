/**
 * 兼容声明不变量：dsh 版本门必须与 preset 实际用的工具行同源。
 *
 * WHY THIS SUITE EXISTS: v1.0.4 把 preset 行从 `tool-executor-*` 切成
 * `tool-registry-*`，而 `dsh.engines.dsh` 仍写着 `>=0.2.2-rc.1`。0.2.2 及更早
 * 没有 `@deepseek-ai/dsh-tool-registry-native`（该包首个发布版本是 `0.2.3-alpha.3`），
 * 于是 0.2.x 上 dsh 不拦、装得上、挂载时才失败 —— 版本门比失败点晚，最难查。
 *
 * 三条不变量：
 *   1. `dsh.engines.dsh` 与 `peerDependencies.@deepseek-ai/dsh` 逐字相等；
 *   2. 下界不低于 0.3.0-rc.1（本包实现所要求的最早运行时）；
 *   3. preset 里 `tool-executor-*` 零命中、`tool-registry-*` 至少一行。
 *
 * Run: node --test test/
 *
 * @author 喵
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const pkg = JSON.parse(read('../package.json'))
const preset = read('../presets/qingyu/agent.cordis.yml')

/** 只处理 `>=x.y.z[-pre]` 下界；判定声明下界落在哪一代运行时。 */
function lowerBound(range) {
  const m = range.trim().match(/^>=\s*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  assert.ok(m, `范围必须以 >= 下界开头，实际: ${range}`)
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || '' }
}

/** 判据：该下界是否 >= 0.3.0-rc.1（正式版 0.3.0 与更高版本均通过）。 */
function atLeast030Rc1({ major, minor, patch, pre }) {
  if (major !== 0) return major > 0
  if (minor !== 3) return minor > 3
  if (patch !== 0) return patch > 0
  if (!pre) return true // 0.3.0 正式版
  const rc = pre.match(/^rc\.(\d+)/)
  return rc ? +rc[1] >= 1 : false // 0.3.0-alpha.* 低于判据
}

test('dsh 读的是顶层 engines.dsh，不得写成 dsh.engines（后者不被识别）', () => {
  assert.ok(pkg.engines && typeof pkg.engines.dsh === 'string', '缺顶层 engines.dsh')
  assert.equal(pkg.dsh?.engines, undefined, 'engines 写在 dsh 对象里不会被 dsh 读取')
})

test('engines.dsh 与 peerDependencies 逐字相等（两处漂移即失真）', () => {
  assert.equal(pkg.engines.dsh, pkg.peerDependencies['@deepseek-ai/dsh'])
})

test('声明下界不低于 0.3.0-rc.1（0.2.x 无 tool-registry 包）', () => {
  const lo = lowerBound(pkg.engines.dsh)
  assert.ok(atLeast030Rc1(lo), `下界过低: ${pkg.engines.dsh}`)
})

test('preset 行 id 与声明范围同源：只用 tool-registry-*', () => {
  assert.equal(preset.match(/tool-executor-/g), null, 'preset 里仍有 tool-executor-* 行')
  assert.ok(preset.match(/tool-registry-/g).length >= 1, 'preset 里缺 tool-registry-* 行')
})
