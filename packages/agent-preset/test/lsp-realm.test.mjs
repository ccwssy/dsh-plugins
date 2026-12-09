/**
 * Regression suite for the LSP realm.
 *
 * WHY THIS SUITE EXISTS: 1.0.0 shipped the LSP triple as three TOP-LEVEL rows.
 * `dsh-lsp` provides the `lsp` service, so those rows published into the root
 * store and `@deepseek-ai/dsh-agent-preset-registry` refused the entire mount:
 *
 *     Preset services require isolate realms: lsp
 *
 * Nothing in the package failed; the session simply could not start, and the
 * failure only surfaced when a client tried to create one. The composition is
 * therefore pinned structurally here — the three rows must live inside one
 * `isolate.lsp` group — and the deployment channel that replaces the server
 * list (`lspServers`) is pinned behaviourally.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { applyPresetOverrides, resolveConfig } from '../lib/index.js'
import { parseComposition } from '../lib/yaml.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const composition = parseComposition(readFileSync(join(here, '../presets/qingyu/agent.cordis.yml'), 'utf8'))

const topLevel = composition
const rowById = (rows, id) => rows.find(row => row.id === id)

/** Every row of a parsed tree, flattened — the leak check cannot miss a nested one. */
const flatten = rows => rows.flatMap(row => (Array.isArray(row.config) ? [row, ...flatten(row.config)] : [row]))

test('every LSP row sits inside one isolate.lsp group', () => {
  const stack = rowById(topLevel, 'lsp-stack')
  assert.ok(stack, 'the composition must declare an `lsp-stack` group')
  assert.equal(stack.group, true)
  assert.equal(stack.name, 'cordis:group')
  assert.deepEqual(stack.isolate, { lsp: true }, 'the `lsp` service must be isolated to its own realm')

  const ids = stack.config.map(row => row.id)
  assert.deepEqual(ids, ['lsp', 'lsp-stdio', 'tool-lsp'])

  for (const row of stack.config) {
    assert.equal(row.group, undefined, `${row.id} belongs inside the realm, not in front of it`)
  }
})

test('no LSP row is left at the top level', () => {
  // The regression itself: a top-level `lsp` row publishes the service into the
  // root store, and the registry then rejects the whole preset.
  for (const id of ['lsp', 'lsp-stdio', 'tool-lsp']) {
    assert.equal(
      topLevel.some(row => row.id === id),
      false,
      `${id} must not be a top-level row — it belongs to the lsp-stack realm`,
    )
  }
})

test('the service-providing row is the only one that provides a service', () => {
  // `dsh-lsp` is the `lsp` service; the provider and the tool consume it. If a
  // future edit moved the service row out of the realm, the vault above already
  // catches it — this asserts the reasoning, not just the shape.
  const stack = rowById(topLevel, 'lsp-stack')
  assert.deepEqual(
    stack.config.filter(row => row.name === '@deepseek-ai/dsh-lsp').map(row => row.id),
    ['lsp'],
  )
})

test('lspServers replaces the packaged server map on the provider row', () => {
  const values = resolveConfig({
    lspServers: {
      python: { command: 'pyright-langserver', args: ['--stdio'], extensionToLanguage: { '.py': 'python' } },
    },
  })
  const rows = applyPresetOverrides(composition, values)
  const stack = rowById(rows, 'lsp-stack')
  const provider = rowById(stack.config, 'lsp-stdio')

  assert.deepEqual(Object.keys(provider.config.servers), ['python'])
  assert.deepEqual(provider.config.servers.python.extensionToLanguage, { '.py': 'python' })
  // Replaced, not merged: the packaged `go` floor must not survive a deployment
  // list, or "which servers does this machine actually run" becomes unreadable.
  assert.equal(provider.config.servers.go, undefined)
})

test('lspServers leaves the other rows untouched', () => {
  const rows = applyPresetOverrides(composition, resolveConfig({ lspServers: { go: { command: 'gopls', extensionToLanguage: { '.go': 'go' } } } }))
  const stack = rowById(rows, 'lsp-stack')
  assert.deepEqual(rowById(stack.config, 'lsp'), { id: 'lsp', name: '@deepseek-ai/dsh-lsp' })
  assert.equal(rowById(stack.config, 'tool-lsp').config, undefined)
})

test('a deployment list does not alias the caller object', () => {
  const servers = { go: { command: 'gopls', extensionToLanguage: { '.go': 'go' } } }
  const values = resolveConfig({ lspServers: servers })
  servers.go.extensionToLanguage['.ts'] = 'typescript'
  const provider = rowById(rowById(applyPresetOverrides(composition, values), 'lsp-stack').config, 'lsp-stdio')
  assert.deepEqual(provider.config.servers.go.extensionToLanguage, { '.go': 'go' })
})

test('lsp: false disables the whole realm', () => {
  const rows = applyPresetOverrides(composition, resolveConfig({ lsp: false }))
  assert.equal(rowById(rows, 'lsp-stack').disabled, true)
})

test('the realm is enabled by default', () => {
  const rows = applyPresetOverrides(composition, resolveConfig({}))
  assert.equal(rowById(rows, 'lsp-stack').disabled, undefined)
  assert.deepEqual(
    rowById(rowById(rows, 'lsp-stack').config, 'lsp-stdio').config.servers,
    { go: { command: 'gopls', extensionToLanguage: { '.go': 'go' } } },
  )
})

test('a malformed lspServers value is rejected instead of mounting a dead provider', () => {
  // One bad entry makes the provider register NO server at all, so the config is
  // validated where the settings surface can report it.
  const invalid = [
    [],
    {},
    { go: null },
    { go: { extensionToLanguage: { '.go': 'go' } } },
    { go: { command: '', extensionToLanguage: { '.go': 'go' } } },
    { go: { command: 'gopls' } },
    { go: { command: 'gopls', extensionToLanguage: {} } },
    { go: { command: 'gopls', extensionToLanguage: { go: 'go' } } },
    { go: { command: 'gopls', extensionToLanguage: { '.go': '' } } },
    { go: { command: 'gopls', args: '--stdio', extensionToLanguage: { '.go': 'go' } } },
  ]
  for (const lspServers of invalid) {
    assert.throws(() => resolveConfig({ lspServers }), TypeError, `expected a throw for ${JSON.stringify(lspServers)}`)
  }
})

test('every packaged row id stays unique within its own tree', () => {
  // The override path addresses rows by id, so a duplicate makes the wrong row
  // the target of a settings write.
  const ids = flatten(composition).map(row => row.id).filter(id => id !== undefined)
  assert.deepEqual(ids, [...new Set(ids)])
})
