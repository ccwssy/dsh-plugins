/**
 * Unit tests for the preset-owned instruction row (`presets/qingyu/instructions.mjs`).
 *
 * The behaviour under test is deliberately narrow: resolve a file path, read it
 * with a freshness cache, render it in the loader's own framing, and inject it
 * exactly once per session. No dsh process, no network — the file system is
 * exercised through a temporary directory so the tests do not depend on any
 * deployment's real harness home.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  displayPath,
  instructionPath,
  readInstructions,
  renderBlock,
  resolveConfig,
} from '../presets/qingyu/instructions.mjs'

/** A fresh directory per test, removed afterwards. */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'qingyu-instructions-'))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('defaults: enabled, preset-owned path under the harness home, harness budget', () => {
  const settings = resolveConfig(undefined)
  assert.equal(settings.enabled, true)
  assert.equal(settings.file, 'qingyu/AGENTS.md')
  assert.equal(settings.maxBytes, 65536)
  assert.equal(settings.header, 'Instructions from')
})

test('an absolute file path is used as given, a relative one hangs off DSH_HOME', () => {
  const absolute = resolveConfig({ file: '/srv/own.md' })
  assert.equal(instructionPath(absolute), '/srv/own.md')

  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/srv/harness'
    // Resolved per read, so a changed environment immediately moves the root.
    assert.equal(instructionPath(resolveConfig({ file: 'qingyu/AGENTS.md' })), '/srv/harness/qingyu/AGENTS.md')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('a missing file reads as undefined rather than throwing', () => {
  withTempDir(dir => {
    const settings = resolveConfig({ file: join(dir, 'absent.md') })
    assert.equal(readInstructions(settings, new Map()), undefined)
  })
})

test('a present file reads its text and is cached until mtime+size moves', () => {
  withTempDir(dir => {
    const path = join(dir, 'AGENTS.md')
    writeFileSync(path, 'first version\n')
    const settings = resolveConfig({ file: path })
    const cache = new Map()

    assert.equal(readInstructions(settings, cache), 'first version\n')
    assert.equal(cache.size, 1)

    // Same bytes, same stamp: the cache answers without a second read.
    writeFileSync(path, 'second version, longer\n')
    assert.equal(readInstructions(settings, cache), 'second version, longer\n')

    // A deletion drops the cache entry instead of serving stale prose.
    unlinkSync(path)
    assert.equal(readInstructions(settings, cache), undefined)
    assert.equal(cache.size, 0)
  })
})

test('a file over the byte budget is treated as absent', () => {
  withTempDir(dir => {
    const path = join(dir, 'AGENTS.md')
    writeFileSync(path, 'x'.repeat(200))
    const settings = resolveConfig({ file: path, maxBytes: 100 })
    assert.equal(readInstructions(settings, new Map()), undefined)
  })
})

test('the rendered block uses the loader framing and names the file', () => {
  const settings = resolveConfig({ file: '/srv/own.md' })
  const block = renderBlock(settings, 'body\n')
  assert.ok(block.startsWith('<system-reminder>\n'))
  assert.ok(block.endsWith('\n</system-reminder>'))
  assert.ok(block.includes('Instructions from: /srv/own.md'))
  assert.ok(block.includes('body'))
  // Trailing whitespace of the source is not carried into the block.
  assert.ok(!block.includes('body\n\n</system-reminder>'))
})

test('display path prefers ~/ over an absolute home path', () => {
  // Outside the home directory: kept absolute.
  assert.equal(displayPath(resolveConfig({ file: '/srv/own.md' })), '/srv/own.md')

  // Inside it: collapsed to `~/…`, the form the loader itself prints.
  const { homedir } = process.getBuiltinModule('node:os')
  const inside = join(homedir(), '.dsh', 'qingyu', 'AGENTS.md')
  assert.equal(displayPath(resolveConfig({ file: inside })), '~/.dsh/qingyu/AGENTS.md')
})

test('display path renders an explicit DSH_HOME as $DSH_HOME', () => {
  // The loader labels a non-default root by the variable, not by `~`; matching
  // it keeps the block readable on deployments whose home is not under the OS home.
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = '/srv/harness'
    assert.equal(displayPath(resolveConfig({ file: '/srv/harness/qingyu/AGENTS.md' })), '$DSH_HOME/qingyu/AGENTS.md')
    assert.equal(displayPath(resolveConfig({ file: '/other/own.md' })), '/other/own.md')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('non-boolean and non-positive options are rejected', () => {
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /must be a boolean/)
  assert.throws(() => resolveConfig({ maxBytes: 0 }), /must be an integer >= 1/)
  assert.throws(() => resolveConfig({ maxBytes: 1.5 }), /must be an integer >= 1/)
})
