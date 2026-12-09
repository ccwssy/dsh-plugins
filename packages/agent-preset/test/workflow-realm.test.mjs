/**
 * Regression suite for the `workflowEngine` realm.
 *
 * WHY THIS SUITE EXISTS: the official presets put `workflow-ptc` INSIDE their
 * `delegation` group and isolate the engine with `true` (a LocalRealm). This
 * preset keeps the workflow rows in their own group, so a `true` label in both
 * places would open TWO independent realms — and moving `workflow-ptc` into
 * `delegation` later would leave `ctx.workflowEngine` unresolvable, silently,
 * because a tool that cannot see its service simply never registers. A shared
 * string label is what keeps the split safe: every row carrying the label joins
 * one realm, no matter which group it sits in.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { parseComposition } from '../lib/yaml.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const composition = parseComposition(readFileSync(join(here, '../presets/qingyu/agent.cordis.yml'), 'utf8'))
const rowById = (rows, id) => rows.find(row => row.id === id)

/** The realm label both groups must share. */
const REALM_LABEL = 'workflow-engine'

test('delegation and workflow join the same named realm', () => {
  const delegation = rowById(composition, 'delegation')
  const workflow = rowById(composition, 'workflow')
  assert.ok(delegation && workflow, 'both groups must exist')
  assert.deepEqual(delegation.isolate, { workflowEngine: REALM_LABEL })
  assert.deepEqual(workflow.isolate, { workflowEngine: REALM_LABEL })
})

test('no group isolates the engine with a boolean label', () => {
  // `true` means a fresh LocalRealm per entry. Two of them can never share the
  // provider, which is the defect this suite exists to prevent.
  for (const row of composition) {
    const label = row.isolate?.workflowEngine
    if (label === undefined) continue
    assert.equal(typeof label, 'string', `row ${row.id} isolates workflowEngine with ${JSON.stringify(label)}; it must carry the shared label`)
  }
})

test('the provider and its consumer stay in one group', () => {
  // `tool-workflow` injects `workflowEngine`; `workflow-ptc` provides it. They
  // are only guaranteed to meet because they sit in the same group (and thus
  // the same realm) today.
  const workflow = rowById(composition, 'workflow')
  const ids = workflow.config.map(row => row.id)
  assert.deepEqual(ids, ['workflow-ptc', 'tool-workflow'])
})
