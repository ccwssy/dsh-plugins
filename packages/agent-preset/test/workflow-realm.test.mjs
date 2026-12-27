/**
 * dsh 0.4.0 removed the workflow engine (`@deepseek-ai/dsh-workflow-ptc` and
 * `@deepseek-ai/dsh-tool-workflow` have no 0.4.x npm release). This preset
 * must not keep naming those removed packages or isolate a `workflowEngine`
 * service that no provider offers any more.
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
const source = readFileSync(join(here, '../presets/qingyu/agent.cordis.yml'), 'utf8')
const composition = parseComposition(source)
const rowById = (rows, id) => rows.find(row => row.id === id)

test('preset does not name packages that have no 0.4.x release', () => {
  const names = []
  const collect = rows => {
    for (const row of rows ?? []) {
      if (typeof row?.name === 'string') names.push(row.name)
      if (Array.isArray(row?.config)) collect(row.config)
    }
  }
  collect(composition)
  const hits = names.filter(name => name === '@deepseek-ai/dsh-workflow-ptc' || name === '@deepseek-ai/dsh-tool-workflow')
  assert.deepEqual(hits, [], `preset still declares removed workflow packages: ${JSON.stringify(hits)}`)
})

test('preset has no workflow group and no workflowEngine isolation', () => {
  assert.equal(rowById(composition, 'workflow'), undefined, 'the workflow group must be removed on 0.4.x')
  for (const row of composition) {
    assert.equal(row.isolate?.workflowEngine, undefined,
      `row ${row.id} still isolates workflowEngine, but 0.4.0 has no workflowEngine provider`)
  }
})

test('delegation remains the single-layer delegation entry point', () => {
  const delegation = rowById(composition, 'delegation')
  assert.ok(delegation, 'delegation group must still exist')
  const ids = delegation.config.map(row => row.id)
  assert.deepEqual(ids, ['tool-subagent-control', 'tool-subagent', 'tool-subagent-fork'])
})
