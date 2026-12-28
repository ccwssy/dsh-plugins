/**
 * Regression suite for the interactive terminal tools.
 *
 * WHY THIS SUITE EXISTS: `@deepseek-ai/dsh-tool-terminal` injects `terminals`,
 * a cordis service resolved PER REALM. A top-level row would publish into the
 * root store and the preset registry rejects the whole preset
 * (`Preset services require isolate realms` — the failure the LSP rows hit in
 * 1.0.0), so the row must live inside the `isolate.terminals` group beside its
 * five shell members. Its guidance section is registered as `tool:pty`, and
 * `prompt.mjs` filters by ALLOWLIST — without that name the six tools ship
 * with their usage guidance silently dropped.
 *
 * Run: node --test test/
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { narrowSections } from '../presets/qingyu/prompt.mjs'
import { parseComposition } from '../lib/yaml.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const composition = parseComposition(readFileSync(join(here, '../presets/qingyu/agent.cordis.yml'), 'utf8'))
const rowById = (rows, id) => rows.find(row => row.id === id)
const flatten = rows => rows.flatMap(row => (Array.isArray(row.config) ? [row, ...flatten(row.config)] : [row]))

test('the terminal tool row sits inside the persistent-shell realm', () => {
  const shell = rowById(composition, 'persistent-shell')
  assert.ok(shell, 'the composition must declare the `persistent-shell` group')
  assert.equal(shell.group, true)
  assert.deepEqual(shell.isolate, { terminals: true }, 'the `terminals` service must be isolated to one realm')

  // The regression itself: a top-level row publishes the service into the root
  // store, and the registry then rejects the whole preset.
  assert.deepEqual(
    composition.filter(row => row.name === '@deepseek-ai/dsh-tool-terminal'),
    [],
    'the terminal tool row must not be a top-level row',
  )

  const terminal = shell.config.find(row => row.name === '@deepseek-ai/dsh-tool-terminal')
  assert.ok(terminal, 'the terminal tool row must live inside the persistent-shell group')
  // Upstream defaults (`enableRunInBackground: true`, `maxResultBytes: 262144`)
  // are what this preset wants, so the row carries no config and no `disabled`.
  assert.deepEqual(terminal, { id: terminal.id, name: '@deepseek-ai/dsh-tool-terminal' })

  const ids = shell.config.map(row => row.id)
  assert.equal(ids.length, 6, `expected 6 members in the shell realm, got ${JSON.stringify(ids)}`)
  for (const id of ['pty', 'terminal-bash', 'persistent-bash', 'terminal-pwsh', 'persistent-pwsh']) {
    assert.ok(ids.includes(id), `shell member ${id} must stay in the group`)
  }
  for (const row of shell.config) {
    assert.equal(row.group, undefined, `${row.id} belongs inside the realm, not in front of it`)
  }
})

test('the terminal guidance section survives the prompt filter', () => {
  // `prompt.mjs` filters on an ALLOWLIST: a section the preset does not name is
  // dropped. `tool:pty` is what `@deepseek-ai/dsh-tool-terminal` registers its
  // usage paragraph under (not `tool:terminal`).
  const assembled = {
    sections: [
      { name: 'deployment:persona-prefix', text: 'persona' },
      { name: 'tool:pty', text: 'Use a terminal session only when work needs persistent terminal state' },
      { name: 'tool:unrelated', text: 'drop me' },
    ],
    tools: [],
  }
  const sections = narrowSections(assembled, undefined, { keepPlanPolicy: true, includeWorkspaceLine: false })
  assert.deepEqual(sections.map(section => section.name), ['deployment:persona-prefix', 'tool:pty'])
})

test('the top-level tool-jobs row carries a preset-scoped maxConsecutiveWakes cap', () => {
  // `terminal_send(run_in_background: true)` returns a job id from `ctx.jobs`;
  // this row is what the model reads and stops it with (`job_output` /
  // `job_kill`). The cap lives on THIS row (the preset's own plugin instance),
  // because a host-row cap is dropped by the Web bundle's disabled row; it
  // therefore affects qingyu sessions only.
  const jobs = composition.find(row => row.name === '@deepseek-ai/dsh-tool-jobs')
  assert.ok(jobs, 'the top-level tool-jobs row must stay')
  assert.equal(jobs.id, 'tool-jobs')
  assert.deepEqual(jobs.config, { maxConsecutiveWakes: 1 })
  assert.equal(flatten(composition).filter(row => row.name === '@deepseek-ai/dsh-tool-jobs').length, 1)
})

test('version, changelog and README report 1.1.6 with the wake cap and terminal capability', () => {
  const pkg = JSON.parse(readFileSync(join(here, '../package.json'), 'utf8'))
  const version = readFileSync(join(here, '../VERSION'), 'utf8').trim()
  assert.equal(pkg.version, '1.1.6')
  assert.equal(version, '1.1.6')

  const changelog = readFileSync(join(here, '../CHANGELOG.md'), 'utf8')
  const firstVersion = /^##\s+(v\S+)/m.exec(changelog)
  assert.ok(firstVersion, 'CHANGELOG must carry version sections')
  assert.equal(firstVersion[1], 'v1.1.6')

  const readme = readFileSync(join(here, '../README.md'), 'utf8')
  assert.match(readme, /terminal_open/)
  assert.match(readme, /terminal_send/)
})
