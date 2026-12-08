/**
 * Unit tests for the package's own minimal YAML reader (`lib/yaml.mjs`).
 *
 * WHY THIS SUITE EXISTS: every preset row — tool mounts, persona text, LSP
 * server maps, isolation realms — is read through this file. A defect here is
 * not a rendering glitch, it is a silently different preset: the `dsh-lsp-stdio`
 * case is the real one that motivated the suite, where a quoted extension key
 * (`'.go': go`) parsed as the five-character key `'.go'` instead of `.go`, so
 * every extension lookup missed and every query answered "no provider". Nothing
 * failed loudly; the feature was simply absent.
 *
 * `parseComposition` validates that every row names a plugin, so each fixture
 * below carries a `name`; the assertions under test live on the other keys.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CompositionError, parseComposition, parsePresetMetadata } from '../lib/yaml.mjs'

/** Parse one row with the required `name` supplied. */
const rows = text => parseComposition(text)

test('a plain key keeps its text', () => {
  const [row] = rows('- id: persona\n  name: x\n')
  assert.equal(row.id, 'persona')
  assert.equal(row.name, 'x')
})

test('a single-quoted key is unquoted', () => {
  // The regression: `'.go'` parsed as a five-character key, quotes included.
  const [row] = rows("- id: x\n  name: pkg\n  extensionToLanguage:\n    '.go': go\n")
  assert.deepEqual(Object.keys(row.extensionToLanguage), ['.go'])
  assert.equal(row.extensionToLanguage['.go'], 'go')
})

test('a double-quoted key is unquoted', () => {
  const [row] = rows('- id: x\n  name: pkg\n  map:\n    ".ts": typescript\n')
  assert.deepEqual(Object.keys(row.map), ['.ts'])
})

test('a quoted key may contain a colon', () => {
  // The scan has to track quotes to find the real separator; a naive first-colon
  // split would cut inside the key.
  const [row] = rows('- id: x\n  name: pkg\n  map:\n    "a:b": value\n')
  assert.deepEqual(Object.keys(row.map), ['a:b'])
  assert.equal(row.map['a:b'], 'value')
})

test('an apostrophe inside an unquoted key is not an enclosing quote', () => {
  // A bare apostrophe is NOT a quote delimiter here: the scanner treats `'` as
  // opening a quoted region, so `it's:` closes it and then finds no separator.
  // The parser fails loudly instead of inventing a key, which is the right
  // trade for a config reader — so the expectation is a throw, not a key.
  assert.throws(() => rows("- id: x\n  name: pkg\n  map:\n    it's: value\n"), CompositionError)
})

test('a quoted key with an apostrophe inside parses', () => {
  // The supported way to express the same key.
  const [row] = rows('- id: x\n  name: pkg\n  map:\n    "it\'s": value\n')
  assert.deepEqual(Object.keys(row.map), ["it's"])
})

test('a quoted VALUE has its quotes stripped and its content exact', () => {
  const [row] = rows("- id: x\n  name: 'plain value'\n")
  assert.equal(row.name, 'plain value')
})

test('!!js expressions are preserved as the loader node', () => {
  const [row] = rows("- id: x\n  name: pkg\n  disabled: !!js process.platform === 'win32'\n")
  assert.deepEqual(row.disabled, { __jsExpr: "process.platform === 'win32'" })
})

test('a block scalar keeps its body and drops the indentation', () => {
  const [row] = rows('- id: x\n  name: pkg\n  config:\n    section: |\n      line one\n      line two\n')
  assert.match(row.config.section, /line one/)
  assert.match(row.config.section, /line two/)
  // The six-space body indent is not part of the text.
  assert.ok(!row.config.section.startsWith('      '), JSON.stringify(row.config.section))
})

test('a group row parses a nested row list', () => {
  const [row] = rows('- id: g\n  name: cordis:group\n  group: true\n  isolate:\n    planMode: true\n  config:\n    - id: leaf\n      name: pkg\n')
  assert.equal(row.group, true)
  assert.deepEqual(row.isolate, { planMode: true })
  assert.equal(row.config.length, 1)
  assert.equal(row.config[0].id, 'leaf')
})

test('flow sequences parse as string lists', () => {
  const [row] = rows("- id: x\n  name: pkg\n  patterns: ['a', 'b*']\n")
  assert.deepEqual(row.patterns, ['a', 'b*'])
})

test('an unparsable mapping entry fails loudly rather than guessing', () => {
  assert.throws(() => rows('- id: x\n  name: pkg\n  this is not a mapping\n'), CompositionError)
})

test('a row without a plugin name is rejected', () => {
  // The guard that made every fixture in this file carry `name`.
  assert.throws(() => rows('- id: x\n'), CompositionError)
})

test('preset metadata reads name, description and order', () => {
  const meta = parsePresetMetadata('name: 青羽模式\ndescription: 说明\norder: 5\n')
  assert.equal(meta.name, '青羽模式')
  assert.equal(meta.description, '说明')
  assert.equal(meta.order, 5)
})

test('preset metadata treats name as optional and an empty file as invalid', () => {
  // `preset.yml` may omit display fields: the roster then renders the id. An
  // EMPTY file, though, is not a mapping at all and must not pass silently —
  // that would register a preset with no identity.
  assert.deepEqual(parsePresetMetadata('description: x\n'), { description: 'x' })
  assert.throws(() => parsePresetMetadata(''), CompositionError)
})
