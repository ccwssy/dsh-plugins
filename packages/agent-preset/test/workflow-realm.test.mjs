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
const collectNames = rows => {
  const names = []
  for (const row of rows ?? []) {
    if (typeof row?.name === 'string') names.push(row.name)
    if (Array.isArray(row?.config)) names.push(...collectNames(row.config))
  }
  return names
}
const collectIds = rows => {
  const ids = []
  for (const row of rows ?? []) {
    if (typeof row?.id === 'string') ids.push(row.id)
    if (Array.isArray(row?.config)) ids.push(...collectIds(row.config))
  }
  return ids
}
const pluginNames = collectNames(composition)
const persona = rowById(composition, 'persona').config.prefix
const readme = readFileSync(join(here, '../README.md'), 'utf8')

test('preset does not name packages that have no 0.4.x release', () => {
  const hits = pluginNames.filter(name => name === '@deepseek-ai/dsh-workflow-ptc' || name === '@deepseek-ai/dsh-tool-workflow')
  assert.deepEqual(hits, [], `preset still declares removed workflow packages: ${JSON.stringify(hits)}`)
})

test('preset declares no Team row: parallel work stays on the resident subagent rows', () => {
  const hits = pluginNames.filter(name => name === '@deepseek-ai/dsh-agent-team' || name === '@deepseek-ai/dsh-tool-agent-team')
  assert.deepEqual(hits, [], `Team rows are not a default mount: ${JSON.stringify(hits)}`)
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

test('goal and delegation rows stay resident', () => {
  const ids = collectIds(composition)
  for (const id of ['command-goal', 'tool-goal', 'tool-subagent', 'tool-subagent-control']) {
    assert.ok(ids.includes(id), `row ${id} must stay mounted`)
  }
})

test('persona tells the model to run independent subtasks in parallel and keeps goals for cross-turn work', () => {
  assert.match(persona, /multiple subagent calls in the same turn/)
  assert.match(persona, /wait_agent/)
  assert.match(persona, /create_goal \/ update_goal/)
  assert.match(persona, /span turns/)
  assert.doesNotMatch(persona, /workflow/i, 'the persona must not claim a workflow tool exists')
  assert.doesNotMatch(persona, /[\u4e00-\u9fff]/, 'the persona stays English')
})

test('persona pins the no-code-sprawl rule and stays English', () => {
  assert.match(persona, /No code sprawl/)
  assert.match(persona, /delete the old one/)
  assert.match(persona, /dead code/)
  assert.match(persona, /name constants/)
  assert.doesNotMatch(persona, /[\u4e00-\u9fff]/, 'the persona stays English')
})

test('README states Team mode is not a default mount', () => {
  assert.match(readme, /`dsh-agent-team` \/ `dsh-tool-agent-team`）不是默认挂载项/)
  assert.match(readme, /可选协作增强/)
})

test('no-code-sprawl version keeps the tool surface and README persona row in sync', () => {
  const teamOrWorkflow = pluginNames.filter(name => /dsh-(agent-team|tool-agent-team|workflow-ptc|tool-workflow)/.test(name))
  assert.deepEqual(teamOrWorkflow, [], `no Team or workflow row may come back: ${JSON.stringify(teamOrWorkflow)}`)
  const ids = collectIds(composition)
  for (const id of ['command-goal', 'tool-goal', 'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork']) {
    assert.ok(ids.includes(id), `row ${id} must stay mounted`)
  }
  assert.match(readme, new RegExp(`${persona.length.toLocaleString('en-US')} 字符`))
  assert.match(readme, /防屎山/)
})
