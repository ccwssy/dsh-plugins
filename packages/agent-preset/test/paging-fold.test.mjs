/**
 * Unit tests for the cost fold (`foldedToolPatterns`) and the discovery text it
 * publishes.
 *
 * The bug these exist to prevent is a QUIET one: `pagedToolPatterns` is a
 * deployment setting that a profile replaces wholesale, so a fold written there
 * measures as "configured" while paging nothing. The suite pins the separation,
 * the union, and the discovery line, and never spawns a dsh process.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_FOLDED_TOOL_PATTERNS,
  DEFAULT_NEVER_FOLD_TOOL_PATTERNS,
  DEFAULT_PAGED_TOOL_PATTERNS,
  describeFold,
  isNeverFolded,
  mergePatterns,
  namespaceOf,
  partitionTools,
  withheldToolNames,
} from '../presets/qingyu/paging.mjs'

/** The 27-tool surface this deployment's web profile actually renders. */
const SURFACE = [
  'a2a_call', 'bash', 'create_goal', 'create_worktree', 'edit', 'get_goal', 'glob',
  'grep', 'job_kill', 'job_list', 'job_output', 'list_agents', 'list_subagent_models',
  'read', 'read_image', 'send_message', 'sidebar_open', 'skill', 'subagent',
  'subagent_fork', 'todo_write', 'tool_activate', 'update_goal', 'wait_agent',
  'web_fetch', 'working_directory', 'write',
]

const CORE = ['bash', 'read', 'write', 'edit', 'grep', 'glob']

/** The delegation entry points that must stay resident (0.4.4). */
const NEVER_FOLDED = ['subagent', 'subagent_fork']

/** The tools the shipped fold is expected to withhold (0.5.0: no `agents`). */
const FOLDED = ['a2a_call', 'create_worktree', 'read_image', 'sidebar_open', 'working_directory']

/**
 * The delegation ORCHESTRATION family, resident since 0.5.0.
 *
 * It used to be folded. It is now resident because the old membership rule
 * ("rare across sessions") is not the same question as "irrelevant to the task
 * this preset is for", and these four are how a delegation is actually driven.
 * Pinned explicitly so a future re-measurement cannot quietly fold them back.
 */
const DELEGATION_ORCHESTRATION = ['list_agents', 'list_subagent_models', 'send_message', 'wait_agent']

const toolList = names => names.map(name => ({ name }))

test('the fold survives a deployment profile replacing pagedToolPatterns', () => {
  // The exact shape this machine's web profile passes: its own seven families,
  // no fold. Before the split this replaced the list and the fold vanished.
  const deployment = ['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']
  const merged = mergePatterns(deployment, DEFAULT_FOLDED_TOOL_PATTERNS)
  for (const name of FOLDED) {
    assert.notEqual(namespaceOf(name, merged), undefined, `${name} must stay folded`)
  }
  for (const entry of deployment) assert.ok(merged.includes(entry), `${entry} must survive`)
})

test('an explicit empty deployment list turns paging off, fold included', () => {
  // `pagedToolPatterns: []` is the documented "no paging" switch and the host
  // half disables the row on it. Honouring the fold here would page tools on a
  // deployment that asked for none.
  assert.deepEqual(mergePatterns([], DEFAULT_FOLDED_TOOL_PATTERNS), [])
})

test('the union is deduplicated and deployment entries come first', () => {
  const merged = mergePatterns(['mcp__*', 'ui_*'], ['ui_*', 'misc@read_image'])
  assert.deepEqual(merged, ['mcp__*', 'ui_*', 'misc@read_image'])
})

test('the six core tools are never withheld', () => {
  const withheld = withheldToolNames(toolList(SURFACE), mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS), [])
  for (const name of CORE) assert.ok(!withheld.includes(name), `${name} must stay resident`)
})

test('the activation handle is never withheld', () => {
  // Folding the handle that lifts a page leaves no reachable path back.
  const withheld = withheldToolNames(toolList(SURFACE), mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS), [])
  assert.ok(!withheld.includes('tool_activate'))
})

test('the shipped fold withholds exactly the measured low-frequency tools', () => {
  const applied = withheldToolNames(
    toolList(SURFACE),
    mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS),
    [],
  )
  assert.deepEqual(applied.sort(), [...FOLDED].sort())
})

test('unrelated tools share one namespace rather than one each', () => {
  const merged = mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS)
  const groups = partitionTools(toolList(SURFACE), merged, []).inactive
  // `agents` is gone from the shipped fold as of 0.5.0 — see the constant.
  assert.deepEqual([...groups.keys()].sort(), ['a2a', 'misc'])
  assert.equal(groups.get('misc').length, 4)
})

test('the delegation orchestration family stays resident', () => {
  // The 0.5.0 decision: rare across sessions is not the same as irrelevant to
  // the task, and these four are the steps of driving a delegation.
  const withheld = withheldToolNames(
    toolList(SURFACE),
    mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS),
    [],
  )
  for (const name of DELEGATION_ORCHESTRATION) {
    assert.ok(!withheld.includes(name), `${name} must be resident in a coding preset`)
  }
})

test('activating a namespace returns its tools to the surface', () => {
  const merged = mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS)
  const { resident, inactive } = partitionTools(toolList(SURFACE), merged, ['a2a'])
  assert.equal(inactive.size, 1)
  assert.ok(resident.some(tool => tool.name === 'subagent'))
  assert.ok(resident.some(tool => tool.name === 'list_agents'))
  assert.equal(resident.length + [...inactive.values()].flat().length, SURFACE.length)
})

test('the discovery line names every folded namespace and its tools', () => {
  // A folded tool the model cannot discover is a removed tool. The activation
  // tool's description is the only place that survives the fold.
  const text = describeFold(mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS))
  for (const namespace of ['a2a', 'misc']) assert.ok(text.includes(`${namespace} (`), namespace)
  for (const name of FOLDED) assert.ok(text.includes(name), `${name} must be discoverable`)
})

test('the discovery line stays short enough to be worth its own cost', () => {
  // The line is paid once per request. Budgeted well under what the fold saves.
  const text = describeFold(mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS))
  assert.ok(text.length < 600, `discovery line is ${text.length} chars`)
})

test('prefix families stay out of the static discovery line', () => {
  // `mcp__*` members live in the session registry, not in config. Enumerating
  // them here would be a lie; the activation error lists the live ones instead.
  const text = describeFold(mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS))
  assert.ok(!text.includes('mcp'))
  for (const family of ['browser_*', 'ui_*', 'ssh_*']) assert.ok(!text.includes(family))
})

test('an empty fold produces no discovery line at all', () => {
  assert.equal(describeFold(mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, [])), '')
})

// ── never-fold hard protection (0.4.4) ──────────────────────────────────────
//
// The bug these exist to prevent is a re-measurement, not a typo: `subagent`
// read as 0% used because the preset shipped no delegation row, so the next
// fold re-run ranks it first again and folds the entry point of a feature the
// user asked for. A config list is one edit away from being undone; these pin
// the code-level exemption that cannot be.

test('the shipped fold does not list the delegation entry points', () => {
  for (const name of NEVER_FOLDED) {
    assert.ok(!DEFAULT_FOLDED_TOOL_PATTERNS.some(entry => entry.endsWith(`@${name}`) || entry === name), `${name} must not be in the shipped fold`)
    assert.ok(DEFAULT_NEVER_FOLD_TOOL_PATTERNS.includes(name), `${name} must be in NEVER_FOLD`)
  }
})

test('writing a never-fold tool back into the fold list does not fold it', () => {
  // M1: the exact regression. `agents@subagent` is added back to the fold and
  // the partition still keeps both entry points resident.
  const regression = [...DEFAULT_FOLDED_TOOL_PATTERNS, 'agents@subagent', 'agents@subagent_fork']
  const merged = mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, regression)
  const withheld = withheldToolNames(toolList(SURFACE), merged, [])
  for (const name of NEVER_FOLDED) assert.ok(!withheld.includes(name), `${name} must stay resident even when folded by config`)
  const { resident } = partitionTools(toolList(SURFACE), merged, [])
  for (const name of NEVER_FOLDED) assert.ok(resident.some(tool => tool.name === name), `${name} must be resident`)
  // ...and the rest of the fold still works, so this is not a blanket no-op.
  assert.ok(withheld.includes('a2a_call') && withheld.includes('sidebar_open'))
})

test('a prefix pattern cannot reach a never-fold tool either', () => {
  // `agents@subagent*` would sweep up both entry points by name pattern alone;
  // the exemption is matched against the TOOL NAME, so it still holds.
  const merged = mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, ['agents@subagent*'])
  assert.deepEqual(withheldToolNames(toolList(SURFACE), merged, []), [])
  assert.equal(withheldToolNames(toolList(['subagent_extra']), merged, []).length, 1)
})

test('the exemption can be widened by config but never narrowed', () => {
  const merged = mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, DEFAULT_FOLDED_TOOL_PATTERNS)
  // Widening: a deployment adds one more name; it stops being withheld.
  const widened = withheldToolNames(toolList(SURFACE), merged, [], ['run_code'], ['sidebar_open'])
  assert.ok(!widened.includes('sidebar_open'))
  assert.ok(widened.includes('create_worktree'))
  // Narrowing: no config value can put a never-fold tool back in the fold.
  assert.ok(!withheldToolNames(toolList(SURFACE), merged, [], ['run_code'], []).includes('subagent'))
  assert.ok(isNeverFolded('subagent'))
  assert.ok(isNeverFolded('subagent_fork'))
  assert.ok(!isNeverFolded('subagent_extra'))
})

test('a never-fold tool is not advertised as folded', () => {
  // Discovery would otherwise name a tool that is sitting on the wire. Compared
  // per tool name, not by substring: `list_subagent_models` contains "subagent".
  // The orchestration family is added to the fold here on purpose: it is
  // resident BY DEFAULT now, so only an explicit entry proves the point.
  const withAgents = [
    ...DEFAULT_FOLDED_TOOL_PATTERNS,
    'agents@subagent', 'agents@list_agents', 'agents@list_subagent_models',
  ]
  const text = describeFold(mergePatterns(DEFAULT_PAGED_TOOL_PATTERNS, withAgents))
  const advertised = [...text.matchAll(/\(([^)]*)\)/g)].flatMap(match => match[1].split(',').map(name => name.trim()))
  for (const name of NEVER_FOLDED) assert.ok(!advertised.includes(name), `${name} must not appear in the fold line`)
  // Once explicitly folded, the orchestration tools are advertised normally.
  assert.ok(advertised.includes('list_agents'))
  assert.ok(advertised.includes('list_subagent_models'))
})
