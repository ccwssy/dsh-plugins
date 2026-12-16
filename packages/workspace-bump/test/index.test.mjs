import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// ── 装载被测的 client.js：用最小的 window.__ModuleLoader__ 桩抓到插件对象 ──
function loadPlugin() {
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let plugin
  const window = {
    __ModuleLoader__: {
      load(entry) {
        assert.equal(entry.id, 'dsh-workspace-bump')
        plugin = entry.factory()
      },
    },
  }
  vm.runInNewContext(code, { window, console })
  assert.ok(plugin, 'client.js 应通过 __ModuleLoader__.load 注册插件')
  return plugin
}

// ── 最小的可订阅快照存储 ──
function store(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next) {
      value = next
      for (const fn of [...listeners]) fn()
    },
    get listenerCount() {
      return listeners.size
    },
  }
}

function summary(id, updatedAt, extra = {}) {
  return {
    sessionId: id,
    updatedAt,
    running: false,
    blank: false,
    agentAvailable: false,
    ...extra,
  }
}

function sessionsSnapshot(list) {
  return {
    ids: list.map(s => s.sessionId),
    byId: Object.fromEntries(list.map(s => [s.sessionId, s])),
    phase: 'ready',
    projectionsBySession: {},
  }
}

function workspaceView(id, sessionIds) {
  return {
    workspaceId: id,
    path: `/tmp/${id}`,
    title: id,
    sessionIds,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

function workspacesSnapshot(items, archived = []) {
  return {
    items,
    archivedSessionIds: archived,
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }
}

/**
 * 搭一套假环境。会话与工作区归属分别用两个快照维护，
 * insertBefore 模拟真实模型的乐观本地移动（会触发工作区订阅）。
 */
function harness({
  items, sessions = [], archived = [], sessionsPhase = 'ready', workspacesPhase = 'ready', failInsert = false,
}) {
  const sessionsStore = store({ ...sessionsSnapshot(sessions), phase: sessionsPhase })
  const workspacesStore = store({ ...workspacesSnapshot(items, archived), phase: workspacesPhase })
  const inserted = []
  const opened = []
  const warnings = []

  const workspacesService = {
    list: workspacesStore,
    async insertBefore(workspaceId, beforeWorkspaceId) {
      inserted.push({ workspaceId, beforeWorkspaceId })
      if (failInsert) throw new Error('insertBefore boom')
      const snap = workspacesStore.getSnapshot()
      const moving = snap.items.find(item => item.workspaceId === workspaceId)
      if (moving === undefined) return
      const rest = snap.items.filter(item => item.workspaceId !== workspaceId)
      const at = rest.findIndex(item => item.workspaceId === beforeWorkspaceId)
      const next = at < 0 ? [...rest, moving] : [...rest.slice(0, at), moving, ...rest.slice(at)]
      workspacesStore.set({ ...snap, items: next })
    },
  }

  const plugin = loadPlugin()
  const bumper = plugin._internals.createBumper({
    sessions: { list: sessionsStore },
    workspaces: workspacesService,
    uiWorkspace: { openSession: id => { opened.push(id) } },
    logger: { warn: (...args) => { warnings.push(args) } },
  })
  const stop = bumper.start()

  const api = {
    sessionsStore,
    workspacesStore,
    inserted,
    opened,
    warnings,
    stop,
    bumper,
    order: () => workspacesStore.getSnapshot().items.map(item => item.workspaceId),
    addSessions(extra) {
      const snap = sessionsStore.getSnapshot()
      const merged = [...extra, ...snap.ids.map(id => snap.byId[id])]
      sessionsStore.set(sessionsSnapshot(merged))
    },
    attach(workspaceId, sessionId) {
      const snap = workspacesStore.getSnapshot()
      const items = snap.items.map(item => item.workspaceId !== workspaceId
        ? item
        : { ...item, sessionIds: [...item.sessionIds, sessionId] })
      workspacesStore.set({ ...snap, items })
    },
  }
  return api
}

test('包清单：版本与 VERSION 同值、导出与 Client 注入声明齐全、locale 有标题描述', () => {
  const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.name, 'dsh-workspace-bump')
  assert.equal(pkg.version, read('../VERSION').trim())
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('locale'))
  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(read(`../locale/${lang}.json`))
    assert.ok(locale.meta.title)
    assert.ok(locale.meta.description)
  }
  const plugin = loadPlugin()
  assert.deepEqual(Array.from(plugin.inject), ['sessions', 'workspaces', 'uiWorkspace'])
})

test('首份 ready 快照是基线：既有会话不会触发置顶或打开', async () => {
  const h = harness({
    items: [workspaceView('w1', ['s-old']), workspaceView('w2', [])],
    sessions: [summary('s-old', 10)],
  })
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
  assert.deepEqual(h.order(), ['w1', 'w2'])
  h.stop()
})

test('出现新会话：所属工作区移到最顶端，并打开该会话', async () => {
  const h = harness({
    items: [workspaceView('w1', ['s-old']), workspaceView('w2', [])],
    sessions: [summary('s-old', 10)],
  })
  h.addSessions([summary('s-new', 100)])
  // 通常先收到 session/added，归属随后才到
  assert.deepEqual(h.inserted, [])
  h.attach('w2', 's-new')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w2', 'w1'])
  assert.deepEqual(h.inserted, [{ workspaceId: 'w2', beforeWorkspaceId: 'w1' }])
  assert.deepEqual(h.opened, ['s-new'])
  assert.deepEqual(h.warnings, [])
  h.stop()
})

test('多个工作区同批出现新会话：按时间升序移动，最新在最前，打开最新会话', async () => {
  const h = harness({
    items: [workspaceView('w3', []), workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  // sA 属于 w1（较早），sB 属于 w2（较晚）
  h.addSessions([summary('sA', 200), summary('sB', 300)])
  h.attach('w1', 'sA')
  h.attach('w2', 'sB')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order().slice(0, 2), ['w2', 'w1'])
  assert.deepEqual(h.inserted, [
    { workspaceId: 'w2', beforeWorkspaceId: 'w3' },
    { workspaceId: 'w1', beforeWorkspaceId: 'w3' },
  ])
  assert.deepEqual(h.opened, ['sB'])
  h.stop()
})

test('同一工作区同批出现多个新会话：只移动一次，打开最新的那个', async () => {
  const h = harness({
    items: [workspaceView('w2', []), workspaceView('w1', [])],
    sessions: [],
  })
  h.addSessions([summary('s1', 200), summary('s2', 250)])
  h.attach('w1', 's1')
  h.attach('w1', 's2')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w1', 'w2'])
  assert.equal(h.inserted.length, 1)
  assert.deepEqual(h.opened, ['s2'])
  h.stop()
})

test('工作区归属迟到：先到时不动作，归属到达后再移动并打开', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  h.addSessions([summary('s-late', 500)])
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
  h.attach('w2', 's-late')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w2', 'w1'])
  assert.deepEqual(h.opened, ['s-late'])
  h.stop()
})

test('subagent / side / 已归档会话不触发置顶与打开', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
    archived: ['s-arch'],
  })
  h.addSessions([
    summary('s-sub', 100, { origin: 'subagent' }),
    summary('s-side', 200, { origin: 'side' }),
    summary('s-arch', 300),
  ])
  h.attach('w1', 's-sub')
  h.attach('w1', 's-side')
  h.attach('w1', 's-arch')
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
  assert.deepEqual(h.order(), ['w1', 'w2'])
  h.stop()
})

test('工作区已在顶端：不调用移动，但仍打开新会话', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  h.addSessions([summary('s-top', 400)])
  h.attach('w1', 's-top')
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, ['s-top'])
  assert.deepEqual(h.order(), ['w1', 'w2'])
  h.stop()
})

test('最新的工作区先排过、更晚的再排：后出现的顶掉先出现的', async () => {
  const h = harness({
    items: [workspaceView('w3', []), workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  h.addSessions([summary('s1', 100)])
  h.attach('w1', 's1')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order().slice(0, 2), ['w1', 'w3'])

  h.addSessions([summary('s2', 200)])
  h.attach('w2', 's2')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order().slice(0, 2), ['w2', 'w1'])
  assert.deepEqual(h.opened, ['s1', 's2'])
  h.stop()
})

test('两层快照未 ready 时不建立基线；都 ready 后才开始', async () => {
  const h = harness({
    items: [workspaceView('w1', [])],
    sessions: [],
    workspacesPhase: 'pending',
  })
  h.addSessions([summary('s-new', 100)])
  h.attach('w1', 's-new')
  await h.bumper.whenIdle()
  // pending 期间不处理，等 ready 时这份快照会成为基线（s-new 算已见）
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
  h.workspacesStore.set({ ...h.workspacesStore.getSnapshot(), phase: 'ready' })
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
  // 基线之后的真正新会话仍会处理
  h.addSessions([summary('s-later', 200)])
  h.attach('w1', 's-later')
  await h.bumper.whenIdle()
  assert.deepEqual(h.opened, ['s-later'])
  h.stop()
})

test('卸载：退订两个快照，之后不再响应任何变化', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  h.stop()
  assert.equal(h.sessionsStore.listenerCount, 0)
  assert.equal(h.workspacesStore.listenerCount, 0)
  h.addSessions([summary('s-after', 100)])
  h.attach('w1', 's-after')
  await h.bumper.whenIdle()
  assert.deepEqual(h.inserted, [])
  assert.deepEqual(h.opened, [])
})

test('工作区置顶后，更晚的新会话把该工作区重新排到最前', async () => {
  const h = harness({
    items: [workspaceView('w3', []), workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  h.addSessions([summary('s1', 100)])
  h.attach('w1', 's1')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w1', 'w3', 'w2'])

  h.addSessions([summary('s2', 200)])
  h.attach('w2', 's2')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w2', 'w1', 'w3'])

  h.addSessions([summary('s3', 300)])
  h.attach('w1', 's3')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w1', 'w2', 'w3'])
  assert.deepEqual(h.opened, ['s1', 's2', 's3'])
  h.stop()
})

test('归属解析乱序：较旧的新会话晚到，不把较新的工作区挤下去，也不抢当前视图', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
  })
  // 较新的 sB 先解析出来
  h.addSessions([summary('sA', 100), summary('sB', 200)])
  h.attach('w2', 'sB')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w2', 'w1'])
  assert.deepEqual(h.opened, ['sB'])
  const callsBefore = h.inserted.length

  // 较旧的 sA 后来才把归属同步上来
  h.attach('w1', 'sA')
  await h.bumper.whenIdle()
  assert.deepEqual(h.order(), ['w2', 'w1'])
  assert.equal(h.inserted.length, callsBefore)
  assert.deepEqual(h.opened, ['sB'])
  h.stop()
})

test('insertBefore 失败不阻断打开，也不产生未处理拒绝', async () => {
  const h = harness({
    items: [workspaceView('w1', []), workspaceView('w2', [])],
    sessions: [],
    failInsert: true,
  })
  h.addSessions([summary('s-new', 100)])
  h.attach('w2', 's-new')
  await h.bumper.whenIdle()
  assert.equal(h.inserted.length, 1)
  assert.deepEqual(h.opened, ['s-new'])
  assert.equal(h.warnings.length, 1)
  // 移动失败后顺序保持原样
  assert.deepEqual(h.order(), ['w1', 'w2'])
  h.stop()
})
