/**
 * Regression suite for the PACKAGED server list path.
 *
 * WHY THIS SUITE EXISTS: `lsp-servers.test.mjs` pins `resolveLspServers` given a
 * map, and `lsp-realm.test.mjs` pins that an `lspServers` override replaces the
 * packaged list. Neither covers the branch almost every deployment takes: NO
 * override at all. 1.0.3 shipped `${npmRoot}` placeholders inside the packaged
 * `agent.cordis.yml` while `applyPresetOverrides` returned that row untouched
 * when `lspServers` was undefined, so the filter never ran and the provider
 * received the literal string:
 *
 *     args[0] === "${npmRoot}/pyright/langserver.index.js"
 *
 * Nothing failed at load — `command: node` resolves fine and the provider never
 * inspects `args[0]` — so the only symptom was a `Cannot find module` on the
 * first `.py` query. A silently dead language is exactly what the filter exists
 * to prevent, so this suite asserts the packaged list goes through it too.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { applyPresetOverrides, bundledPresetDir, readPresetDefinition, resolveConfig } from '../lib/index.js'

/** The packaged composition, parsed from the file this package ships. */
const composition = readPresetDefinition('qingyu', bundledPresetDir()).plugins

/** The single child row that carries `servers`. */
function stdioRow(rows) {
  const stack = rows.find(row => row.id === 'lsp-stack')
  assert.ok(stack !== undefined, 'the lsp-stack group must be present')
  const stdio = stack.config.find(child => child.id === 'lsp-stdio')
  assert.ok(stdio !== undefined, 'the lsp-stdio provider row must be present')
  return stdio
}

/** A deployment with every server installed, pinned to a known npm root. */
const installed = {
  npmRoot: '/npm/root',
  canExecute: () => true,
  fileExists: () => true,
  warn: () => {},
}

test('without an override the packaged placeholders are still resolved', () => {
  // This is the assertion that would have caught 1.0.3: `resolveConfig({})` has
  // no `lspServers`, so the packaged row is the one that ships.
  const values = resolveConfig({})
  assert.equal(values.lspServers, undefined)

  const stdio = stdioRow(applyPresetOverrides(composition, values, installed))
  const serialized = JSON.stringify(stdio.config.servers)
  assert.equal(serialized.includes('${npmRoot}'), false, 'a literal placeholder must never reach the provider')

  // Every server that declares an entry module must have it substituted.
  for (const [id, definition] of Object.entries(stdio.config.servers)) {
    if (definition.args === undefined) continue
    assert.equal(
      definition.args[0].startsWith('/npm/root/'),
      true,
      `lsp server "${id}" kept an unresolved entry module: ${definition.args[0]}`,
    )
  }
})

test('without an override a missing entry module is still dropped', () => {
  // The filter is the reason a machine without pyright loses a language instead
  // of the whole session: `dsh-lsp-stdio` resolves every command at load and
  // publishes NOTHING on the first failure. Resolving the packaged list must
  // keep that drop, not just the substitution.
  const warned = []
  const values = resolveConfig({})
  const stdio = stdioRow(
    applyPresetOverrides(composition, values, {
      ...installed,
      fileExists: candidate => !candidate.includes('/pyright/'),
      warn: message => warned.push(message),
    }),
  )

  assert.equal('python' in stdio.config.servers, false)
  assert.equal('go' in stdio.config.servers, true)
  assert.equal(
    warned.some(message => message.includes('python') && message.includes('entry module')),
    true,
    'dropping a packaged server must be warned about, not silent',
  )
})

test('an override still replaces the packaged list rather than merging', () => {
  const values = resolveConfig({ lspServers: { go: { command: 'gopls', extensionToLanguage: { '.go': 'go' } } } })
  const stdio = stdioRow(applyPresetOverrides(composition, values, installed))
  assert.deepEqual(Object.keys(stdio.config.servers), ['go'])
})

test('lsp: false removes the realm even when the packaged list is intact', () => {
  const rows = applyPresetOverrides(composition, resolveConfig({ lsp: false }), installed)
  assert.equal(rows.some(row => row.id === 'lsp-stack'), false)
})
