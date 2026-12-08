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
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
  // The default header matches the loader's own English framing; every
  // model-facing string in this preset is English (see prompt.mjs).
  assert.equal(settings.header, 'Instructions from')
})

test('an absolute file path is used as given, a relative one hangs off DSH_HOME', () => {
  // PATHS ARE BUILT, NOT SPELLED. Every case below used a POSIX-shaped literal
  // ('/srv/own.md', '/srv/harness'), which is absolute to `path.posix` but NOT
  // to `path.win32` — and `path.isAbsolute('/srv/own.md')` is true on both while
  // `path.resolve('/srv/harness')` on win32 yields `<cwd>\srv\harness`. That
  // mismatch, not a defect in `instructionPath`, is what the three Windows
  // failures were. Building the expectation with the same `path` functions the
  // implementation uses keeps the contract under test and removes the platform
  // dependency.
  const absoluteFile = resolve(tmpdir(), 'own.md')
  const absolute = resolveConfig({ file: absoluteFile })
  assert.equal(instructionPath(absolute), absoluteFile)

  const previous = process.env.DSH_HOME
  try {
    const root = resolve(tmpdir(), 'harness-root')
    process.env.DSH_HOME = root
    // Resolved per read, so a changed environment immediately moves the root.
    // `join` matches what `instructionPath` itself uses, separator included.
    assert.equal(instructionPath(resolveConfig({ file: 'qingyu/AGENTS.md' })), join(root, 'qingyu', 'AGENTS.md'))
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
  // Outside the home directory, so the label stays the literal path and this
  // test is about FRAMING rather than about `displayPath`'s shortening rules
  // (those have their own tests).
  const ownFile = resolve(homedir(), '..', 'block-fixture', 'own.md')
  const settings = resolveConfig({ file: ownFile })
  const block = renderBlock(settings, 'body\n')
  assert.ok(block.startsWith('<system-reminder>\n'))
  assert.ok(block.endsWith('\n</system-reminder>'))
  assert.ok(block.includes(`Instructions from: ${ownFile}`), block)
  assert.ok(block.includes('body'))
  // Trailing whitespace of the source is not carried into the block.
  assert.ok(!block.includes('body\n\n</system-reminder>'))
})

test('display path prefers ~/ over an absolute home path', () => {
  // A path genuinely OUTSIDE the home directory: kept absolute, as built.
  // `tmpdir()` is NOT usable here — on Windows it lives under %USERPROFILE%, so
  // it would legitimately collapse to `~/...` and the assertion would be testing
  // the wrong branch.
  const outside = resolve(homedir(), '..', 'outside-home', 'own.md')
  assert.equal(displayPath(resolveConfig({ file: outside })), outside)

  // Inside it: collapsed to `~/.dsh/...`, the form the loader itself prints.
  // The TAIL is normalized to `/` because this string is a model-facing label,
  // not a filesystem path — see `posixTail` in instructions.mjs.
  const inside = join(homedir(), '.dsh', 'qingyu', 'AGENTS.md')
  assert.equal(displayPath(resolveConfig({ file: inside })), '~/.dsh/qingyu/AGENTS.md')
})

test('display path renders an explicit DSH_HOME as $DSH_HOME', () => {
  // The loader labels a non-default root by the variable, not by `~`; matching
  // it keeps the block readable on deployments whose home is not under the OS home.
  const previous = process.env.DSH_HOME
  try {
    // Outside the home directory, so the `$DSH_HOME` branch is what answers
    // rather than the `~` branch that would shadow it.
    const root = resolve(homedir(), '..', 'harness-root')
    process.env.DSH_HOME = root
    // Built with `join`, so the expectation carries whatever separator this
    // platform uses on the way IN and the normalized one on the way OUT.
    const file = join(root, 'qingyu', 'AGENTS.md')
    assert.equal(displayPath(resolveConfig({ file })), '$DSH_HOME/qingyu/AGENTS.md')

    const other = resolve(homedir(), '..', 'elsewhere', 'own.md')
    assert.equal(displayPath(resolveConfig({ file: other })), other)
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
