/**
 * Unit tests for the `agent-instructions` declaration logic.
 *
 * These exist because the double-mount bug this package hit was invisible in
 * every config-layer check: `--dump-config` was clean and the roster was clean,
 * yet one CLI-shaped run delivered the same 7,891-byte instruction baseline
 * twice. The failure lives in a decision made at declaration time, so the
 * decision is what gets pinned down here — no dsh process, no network.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_INSTRUCTION_FILE_CANDIDATES,
  DEFAULT_PRESENTATION,
  DEFAULT_PRESET_INSTRUCTION_FILE,
  DEFAULT_INSTRUCTIONS_MAX_BYTES,
  applyPresetOverrides,
  hostComposesInstructions,
  resolveConfig,
} from '../lib/index.js'

/** A loader-shaped stand-in: the only method the probe uses is `entries()`. */
const loaderOf = entries => ({ entries: () => entries })

const instructionsEntry = (options = {}, extra = {}) => ({
  options: { name: '@deepseek-ai/dsh-agent-instructions', ...options },
  ...extra,
})

/** The rows the bundled composition declares, reduced to the ones under test. */
const rowsWith = extra => [
  { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'x' } },
  { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 }, ...extra },
  { id: 'paging', name: './paging.mjs', config: { pagedToolPatterns: ['mcp__*'] } },
]

/** Convenience: run the overlay with the shipped defaults plus `overrides`. */
const overlay = (options, overrides = {}) =>
  applyPresetOverrides(rowsWith(), resolveConfig(overrides), options)

test('ships config whose defaults are the harness defaults', () => {
  const values = resolveConfig(undefined)
  assert.equal(values.instructions, true)
  assert.equal(values.instructionsMaxBytes, DEFAULT_INSTRUCTIONS_MAX_BYTES)
  assert.deepEqual(values.instructionFileCandidates, DEFAULT_INSTRUCTION_FILE_CANDIDATES)
  // Presentation defaults to `native` (0.5.0, the coding-loop trade); paging and
  // the fold stay unset so the composition keeps its own values rather than
  // being pinned by the package.
  assert.equal(values.presentation, DEFAULT_PRESENTATION)
  assert.equal(values.presentation, 'native')
  assert.equal(values.pagedToolPatterns, undefined)
  assert.equal(values.foldedToolPatterns, undefined)
  assert.equal(values.neverFoldToolPatterns, undefined)
})

test('hostComposesInstructions reads an enabled Host row', () => {
  assert.equal(hostComposesInstructions({ get: () => loaderOf([instructionsEntry()]) }), true)
})

test('hostComposesInstructions ignores a disabled Host row', () => {
  assert.equal(hostComposesInstructions({ get: () => loaderOf([instructionsEntry({}, { disabled: true })]) }), false)
})

test('hostComposesInstructions ignores unrelated rows', () => {
  const entries = [{ options: { name: '@deepseek-ai/dsh-tool-fs' } }, { options: { name: '@deepseek-ai/dsh-web-app' } }]
  assert.equal(hostComposesInstructions({ get: () => loaderOf(entries) }), false)
})

test('hostComposesInstructions matches a subpath or versioned specifier', () => {
  for (const name of ['@deepseek-ai/dsh-agent-instructions/x', '@deepseek-ai/dsh-agent-instructions@0.2.2']) {
    assert.equal(hostComposesInstructions({ get: () => loaderOf([{ options: { name } }]) }), true, name)
  }
})

test('hostComposesInstructions does not match a package that merely shares a prefix', () => {
  const entries = [{ options: { name: '@deepseek-ai/dsh-agent-instructions-extra' } }]
  assert.equal(hostComposesInstructions({ get: () => loaderOf(entries) }), false)
})

test('hostComposesInstructions survives a missing or hostile loader', () => {
  assert.equal(hostComposesInstructions(undefined), false)
  assert.equal(hostComposesInstructions({}), false)
  assert.equal(hostComposesInstructions({ loader: {} }), false)
  const throwing = { get: () => { throw new Error('not ready') } }
  assert.equal(hostComposesInstructions(throwing), false)
  // entries() throwing must not take the preset down; declaring is the safe side.
  assert.equal(hostComposesInstructions({ get: () => ({ entries: () => { throw new Error('boom') } }) }), false)
})

test('the row stays enabled when the deployment does not compose it', () => {
  const [row] = overlay({ hostComposesInstructions: false }).filter(r => r.id === 'agent-instructions')
  assert.notEqual(row.disabled, true)
  assert.equal(row.config.maxBytes, DEFAULT_INSTRUCTIONS_MAX_BYTES)
  assert.deepEqual(row.config.instructionFileCandidates, DEFAULT_INSTRUCTION_FILE_CANDIDATES)
  // The single candidate list carries the .local.md overlays; the loader's own
  // overlay list is emptied so the same file is not probed twice.
  assert.deepEqual(row.config.localInstructionFileCandidates, [])
})

test('the row is disabled when the Host already delivers the same chain', () => {
  const [row] = overlay({ hostComposesInstructions: true }).filter(r => r.id === 'agent-instructions')
  assert.equal(row.disabled, true)
})

test('instructions:false undeclares the row, not merely a zero budget', () => {
  const [row] = applyPresetOverrides(rowsWith(), resolveConfig({ instructions: false })).filter(r => r.id === 'agent-instructions')
  assert.equal(row.disabled, true)
})

test('a configured budget and candidate list reach the row', () => {
  const values = resolveConfig({ instructionsMaxBytes: 1024, instructionFileCandidates: ['AGENTS.md'] })
  const [row] = applyPresetOverrides(rowsWith(), values).filter(r => r.id === 'agent-instructions')
  assert.equal(row.config.maxBytes, 1024)
  assert.deepEqual(row.config.instructionFileCandidates, ['AGENTS.md'])
  // Copied, not aliased: mutating the caller's array must not reach the row.
  values.instructionFileCandidates.push('CLAUDE.md')
  assert.deepEqual(row.config.instructionFileCandidates, ['AGENTS.md'])
})

test('the overlay never invents a row the composition lacks', () => {
  const rows = [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: {} }]
  const out = applyPresetOverrides(rows, resolveConfig({ instructions: true }))
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'persona')
})

test('row level settings still apply alongside instructions', () => {
  const out = applyPresetOverrides(rowsWith(), resolveConfig({ presentation: 'native', pagedToolPatterns: [] }), {})
  assert.equal(out.find(r => r.id === 'agent-instructions').disabled, undefined)
  const paging = out.find(r => r.id === 'paging')
  assert.deepEqual(paging.config.pagedToolPatterns, [])
})

// ── the preset-owned instruction row ────────────────────────────────────────

/** Rows including the preset-owned instructions row, by its real id. */
const rowsWithPresetInstructions = extra => [
  ...rowsWith(),
  {
    id: 'preset-instructions',
    name: './instructions.mjs',
    config: { file: 'qingyu/AGENTS.md', maxBytes: 65536 },
    ...extra,
  },
]

test('the preset instruction row ships enabled with the documented defaults', () => {
  const values = resolveConfig(undefined)
  assert.equal(values.presetInstructions, true)
  assert.equal(values.presetInstructionFile, DEFAULT_PRESET_INSTRUCTION_FILE)
  assert.equal(values.presetInstructionsMaxBytes, DEFAULT_INSTRUCTIONS_MAX_BYTES)

  const [row] = applyPresetOverrides(rowsWithPresetInstructions(), values)
    .filter(r => r.id === 'preset-instructions')
  assert.notEqual(row.disabled, true)
  assert.equal(row.config.file, 'qingyu/AGENTS.md')
  assert.equal(row.config.maxBytes, DEFAULT_INSTRUCTIONS_MAX_BYTES)
})

test('presetInstructions:false undeclares the row', () => {
  const [row] = applyPresetOverrides(rowsWithPresetInstructions(), resolveConfig({ presetInstructions: false }))
    .filter(r => r.id === 'preset-instructions')
  assert.equal(row.disabled, true)
})

test('a configured file and budget reach the preset instruction row', () => {
  const values = resolveConfig({ presetInstructionFile: '/abs/own.md', presetInstructionsMaxBytes: 4096 })
  const [row] = applyPresetOverrides(rowsWithPresetInstructions(), values)
    .filter(r => r.id === 'preset-instructions')
  assert.equal(row.config.file, '/abs/own.md')
  assert.equal(row.config.maxBytes, 4096)
})

test('preset instructions and the loader row are configured independently', () => {
  // Turning the deployment-wide loader off must NOT take the preset file with it.
  const out = applyPresetOverrides(rowsWithPresetInstructions(), resolveConfig({ instructions: false }))
  assert.equal(out.find(r => r.id === 'agent-instructions').disabled, true)
  assert.notEqual(out.find(r => r.id === 'preset-instructions').disabled, true)

  // And the reverse.
  const reverse = applyPresetOverrides(rowsWithPresetInstructions(), resolveConfig({ presetInstructions: false }))
  assert.equal(reverse.find(r => r.id === 'agent-instructions').disabled, undefined)
  assert.equal(reverse.find(r => r.id === 'preset-instructions').disabled, true)
})

test('pagedToolPatterns reach the row as a copy, not an alias', () => {
  // Same invariant the candidate list above pins. Before this assertion the
  // paging branch assigned the caller's array by reference, so a later push on
  // the caller's config silently rewrote rows already handed to the registry.
  const values = resolveConfig({ pagedToolPatterns: ['mcp__*'] })
  const [row] = applyPresetOverrides(rowsWith(), values).filter(r => r.id === 'paging')
  assert.deepEqual(row.config.pagedToolPatterns, ['mcp__*'])
  values.pagedToolPatterns.push('browser_*')
  assert.deepEqual(row.config.pagedToolPatterns, ['mcp__*'])
})

// ── the executor pair (0.5.0) ───────────────────────────────────────────────
//
// The bug these exist to prevent: the composition named ONLY the PTC executor,
// so `presentation: native` disabled the transport and mounted nothing. On a
// profile whose host layer carries no executor — the Web bundle's does not — the
// session would have come up with no wire at all. A presentation owns a PAIR.

/** Rows carrying both executors, as the composition declares them. */
const rowsWithExecutors = () => [
  { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'x' } },
  { id: 'tool-executor-native', name: '@deepseek-ai/dsh-tool-executor-native' },
  { id: 'tool-executor-ptc', name: '@deepseek-ai/dsh-tool-executor-ptc', disabled: true },
]

const executorsOf = overrides =>
  applyPresetOverrides(rowsWithExecutors(), resolveConfig(overrides))
    .filter(r => r.id === 'tool-executor-native' || r.id === 'tool-executor-ptc')

test('exactly one executor is live, and it is the selected one', () => {
  for (const [presentation, liveId] of [['native', 'tool-executor-native'], ['ptc', 'tool-executor-ptc']]) {
    const rows = executorsOf({ presentation })
    const live = rows.filter(r => r.disabled !== true)
    assert.equal(live.length, 1, `${presentation} must leave exactly one executor live`)
    assert.equal(live[0].id, liveId)
  }
})

test('the default presentation is native', () => {
  const live = executorsOf(undefined).filter(r => r.disabled !== true)
  assert.deepEqual(live.map(r => r.id), ['tool-executor-native'])
})

test('switching presentation back to ptc is a config change, not an edit', () => {
  // A deployment with an MCP fan-out flips one key; nothing in the composition
  // or the prompt filter has to move.
  const live = executorsOf({ presentation: 'ptc' }).filter(r => r.disabled !== true)
  assert.deepEqual(live.map(r => r.id), ['tool-executor-ptc'])
})

// ── fold keys reach the paging row (0.5.0) ──────────────────────────────────
//
// README documented `foldedToolPatterns` and `neverFoldToolPatterns` from 0.4.3
// while `resolveConfig` parsed neither and `applyPresetOverrides` wrote neither:
// a deployment that set them measured as configured and changed nothing. These
// pin the plumbing, so the documented contract and the code agree.

test('foldedToolPatterns reaches the paging row as a copy', () => {
  const values = resolveConfig({ foldedToolPatterns: ['misc@read_image'] })
  const [row] = applyPresetOverrides(rowsWith(), values).filter(r => r.id === 'paging')
  assert.deepEqual(row.config.foldedToolPatterns, ['misc@read_image'])
  values.foldedToolPatterns.push('a2a@a2a_call')
  assert.deepEqual(row.config.foldedToolPatterns, ['misc@read_image'])
})

test('neverFoldToolPatterns reaches the paging row as a copy', () => {
  const values = resolveConfig({ neverFoldToolPatterns: ['read_image'] })
  const [row] = applyPresetOverrides(rowsWith(), values).filter(r => r.id === 'paging')
  assert.deepEqual(row.config.neverFoldToolPatterns, ['read_image'])
  values.neverFoldToolPatterns.push('sidebar_open')
  assert.deepEqual(row.config.neverFoldToolPatterns, ['read_image'])
})

test('an empty fold is honoured as "ship no fold", not as "keep the default"', () => {
  const [row] = applyPresetOverrides(rowsWith(), resolveConfig({ foldedToolPatterns: [] })).filter(r => r.id === 'paging')
  assert.deepEqual(row.config.foldedToolPatterns, [])
  // Paging itself stays on: the two keys are separate by design.
  assert.notEqual(row.disabled, true)
})
