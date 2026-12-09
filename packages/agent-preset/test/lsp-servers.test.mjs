/**
 * Regression suite for the deployment-time server filter.
 *
 * WHY THIS SUITE EXISTS: the packaged server list stopped being one entry when
 * py / ts joined it. `dsh-lsp-stdio` resolves EVERY command at load and
 * publishes NO server when one fails, and the throw lands on the preset mount —
 * so a machine without pyright would not lose one language, it would lose the
 * session. `resolveLspServers` is the edge that turns "not installed" into
 * "not offered", and the four ways it can go wrong (placeholder unresolved,
 * command missing, entry module missing, nothing left) are each pinned below.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveLspServers } from '../lib/index.js'

/** A server definition that survives every filter. */
const go = { command: 'gopls', extensionToLanguage: { '.go': 'go' } }

/** py, in the shape the composition ships it. */
const python = {
  command: 'node',
  args: ['${npmRoot}/pyright/langserver.index.js', '--stdio'],
  extensionToLanguage: { '.py': 'python' },
}

/** Every command resolves and every file exists — the happy deployment. */
const permissive = {
  npmRoot: '/npm/root',
  canExecute: () => true,
  fileExists: () => true,
}

test('an unresolved placeholder drops only the server that needs it', () => {
  const warned = []
  const kept = resolveLspServers({ go, python }, {
    ...permissive,
    npmRoot: null,
    warn: message => warned.push(message),
  })
  assert.deepEqual(kept, { go })
  assert.equal(warned.length, 1)
  assert.match(warned[0], /python/)
})

test('a resolved placeholder is substituted in the command and every argument', () => {
  const kept = resolveLspServers(
    {
      python: {
        command: '${npmRoot}/bin/node',
        args: ['${npmRoot}/pyright/langserver.index.js', '--stdio', 'literal'],
        extensionToLanguage: { '.py': 'python' },
      },
    },
    permissive,
  )
  assert.deepEqual(kept.python.args, ['/npm/root/pyright/langserver.index.js', '--stdio', 'literal'])
  assert.equal(kept.python.command, '/npm/root/bin/node')
})

test('a server whose command does not resolve is dropped, not mounted', () => {
  const kept = resolveLspServers({ go, python }, { ...permissive, canExecute: () => false })
  assert.deepEqual(kept, {})
})

test('a server whose entry module is missing is dropped', () => {
  const warned = []
  const kept = resolveLspServers({ go, python }, {
    ...permissive,
    fileExists: () => false,
    warn: message => warned.push(message),
  })
  assert.deepEqual(kept, { go })
  assert.match(warned[0], /entry module/)
})

test('a relative first argument is not treated as an entry module', () => {
  // Only an absolute argument can be checked without guessing a base directory;
  // a bare flag list must survive untouched.
  const kept = resolveLspServers({ go }, { ...permissive, fileExists: () => false })
  assert.deepEqual(kept, { go })
})

test('the surviving map never aliases the caller\'s argument array', () => {
  const source = { command: 'node', args: ['/x/index.js'], extensionToLanguage: { '.py': 'python' } }
  const kept = resolveLspServers({ python: source }, permissive)
  assert.notEqual(kept.python.args, source.args)
  assert.deepEqual(kept.python.args, source.args)
})
