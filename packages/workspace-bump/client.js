/**
 * dsh-workspace-bump — Client 半（Web）
 *
 * 需求：某个工作区里出现新会话时，把该工作区移到侧边栏工作区列表最顶端，
 * 并打开这个新会话；多个工作区都有新会话时按新会话时间排序，最新在前。
 *
 * 数据来源全部是公开的 Client 服务，不读 DOM、不改宿主源码：
 *   - ctx.sessions.list            SessionListState（ids / byId / phase）
 *   - ctx.workspaces.list          WorkspaceSnapshot（items 顺序即工作区显示顺序）
 *   - ctx.workspaces.insertBefore  移动工作区（Host 持久化顺序）
 *   - ctx.uiWorkspace.openSession  打开会话
 *
 * 判新规则：
 *   - 插件生效后的第一份 ready 快照是基线，基线上的全部会话都算「已见」，
 *     否则页面每次刷新都会把所有工作区重新置顶；
 *   - 之后才出现在列表里的 session id 才算「新会话」；
 *   - subagent / side 会话、已归档会话不参与（侧边栏本来就不把它们当普通行）。
 *
 * 异步顺序：
 *   - 会话先到、工作区归属后到是常态：等归属解析出来再处理；
 *   - 出现过新会话的工作区按「最近一次新会话时间」降序排在工作区列表最前，
 *     其余工作区保持当前相对顺序；同一批里同一工作区只取它最新的新会话时间；
 *   - 移动与打开在同一个串行队列里执行，归属乱序到达也按时间排而不是按到达顺序；
 *   - 自动打开只前进到时间不早于上次的会话，更旧的新会话晚到时不会抢走当前视图。
 *
 * 约束：本文件是宿主直接装载的零构建产物（window.__ModuleLoader__.load），
 * 不 require 任何包；资源只有两个快照订阅，卸载时成对退订。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-bump',
  factory() {
    /** 这些来源的会话不会作为普通行出现在侧边栏，也不该带动工作区置顶。 */
    const SKIP_ORIGINS = new Set(['subagent', 'side'])

    function warn(logger, ...args) {
      if (logger !== null && logger !== undefined && typeof logger.warn === 'function') {
        logger.warn(...args)
      }
    }

    function sessionTime(item) {
      return typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0
    }

    function compareBatchItems(a, b) {
      const dt = sessionTime(a) - sessionTime(b)
      if (dt !== 0) return dt
      return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
    }

    function shouldTrack(summary, archived) {
      if (summary === null || summary === undefined) return false
      if (summary.origin !== undefined && SKIP_ORIGINS.has(summary.origin)) return false
      if (archived.has(summary.sessionId)) return false
      return true
    }

    /**
     * @param {object} env
     * @param {{ list: { getSnapshot(): any, subscribe(fn: () => void): () => void } }} env.sessions
     * @param {{ list: { getSnapshot(): any, subscribe(fn: () => void): () => void }, insertBefore(id: string, before?: string): Promise<void> }} env.workspaces
     * @param {{ openSession(id: string): void }} env.uiWorkspace
     * @param {{ warn(...args: unknown[]): void } | undefined} env.logger
     */
    function createBumper({ sessions, workspaces, uiWorkspace, logger }) {
      /** 第一份 ready 快照是否已经作为基线处理过。 */
      let baseline = false
      let disposed = false
      let running = false
      let dirty = false
      let pump = Promise.resolve()
      /** 已见到的会话 id；与当前会话列表同规模（列表里消失的 id 会被清掉）。 */
      const seen = new Set()
      /** 已判新、但还没解析到所属工作区的会话；同样随列表裁剪。 */
      const pending = new Map()
      /** 出现过新会话的工作区 -> 该工作区最近一次新会话的时间；随工作区列表裁剪。 */
      const freshAt = new Map()
      /** 上一次自动打开的会话时间：更旧的新会话晚到时不再抢走当前视图。 */
      let openedAt = -Infinity

      const currentSessions = () => sessions.list.getSnapshot()
      const currentWorkspaces = () => workspaces.list.getSnapshot()

      function sync() {
        if (disposed) return
        const s = currentSessions()
        const w = currentWorkspaces()
        if (s.phase !== 'ready' || w.phase !== 'ready') return
        if (!baseline) {
          baseline = true
          for (const id of s.ids) seen.add(id)
          return
        }
        const ids = new Set(s.ids)
        for (const id of seen) {
          if (!ids.has(id)) seen.delete(id)
        }
        for (const id of pending.keys()) {
          if (!ids.has(id)) pending.delete(id)
        }
        const archived = new Set(w.archivedSessionIds)
        const workspaceIds = new Set(w.items.map(item => item.workspaceId))
        for (const id of freshAt.keys()) {
          if (!workspaceIds.has(id)) freshAt.delete(id)
        }
        for (const id of s.ids) {
          if (seen.has(id)) continue
          seen.add(id)
          const summary = s.byId[id]
          if (shouldTrack(summary, archived)) pending.set(id, summary)
        }
        schedule()
      }

      function schedule() {
        if (disposed) return
        if (running) {
          dirty = true
          return
        }
        running = true
        dirty = false
        pump = drain()
          .catch((error) => { warn(logger, 'dsh-workspace-bump: 处理新会话失败:', error) })
          .finally(() => {
            running = false
            if (dirty && !disposed) schedule()
          })
      }

      /** 取出本轮能确定工作区归属的新会话，并移出 pending。 */
      function takeResolved() {
        const owner = new Map()
        for (const item of currentWorkspaces().items) {
          for (const id of item.sessionIds) {
            if (pending.has(id) && !owner.has(id)) owner.set(id, item.workspaceId)
          }
        }
        const batch = []
        for (const [sessionId, summary] of pending) {
          const workspaceId = owner.get(sessionId)
          if (workspaceId === undefined) continue
          pending.delete(sessionId)
          batch.push({ sessionId, workspaceId, updatedAt: summary.updatedAt })
        }
        return batch
      }

      /**
       * 目标顺序：出现过新会话的工作区按「最近新会话时间」降序排在前面，
       * 其余工作区保持当前相对顺序；同一时间保持当前相对顺序。
       */
      function desiredOrder(items) {
        const position = new Map(items.map((item, index) => [item.workspaceId, index]))
        const fresh = items
          .filter(item => freshAt.has(item.workspaceId))
          .sort((a, b) => {
            const dt = freshAt.get(b.workspaceId) - freshAt.get(a.workspaceId)
            return dt !== 0 ? dt : position.get(a.workspaceId) - position.get(b.workspaceId)
          })
        return [...fresh, ...items.filter(item => !freshAt.has(item.workspaceId))]
      }

      /** 用 insertBefore 把当前顺序调成目标顺序；一次失败就停，避免无谓重试。 */
      async function applyOrder() {
        for (let index = 0; ; index += 1) {
          if (disposed) return
          const items = currentWorkspaces().items
          if (index >= items.length) return
          const wanted = desiredOrder(items)[index]
          if (wanted === undefined || items[index].workspaceId === wanted.workspaceId) continue
          try {
            await workspaces.insertBefore(wanted.workspaceId, items[index].workspaceId)
          } catch (error) {
            warn(logger, 'dsh-workspace-bump: 工作区置顶失败:', error)
            return
          }
        }
      }

      async function act(batch) {
        const sorted = [...batch].sort(compareBatchItems)
        for (const item of sorted) {
          const time = sessionTime(item)
          const prev = freshAt.get(item.workspaceId)
          if (prev === undefined || time > prev) freshAt.set(item.workspaceId, time)
        }
        await applyOrder()
        if (disposed) return
        const newest = sorted[sorted.length - 1]
        if (newest === undefined) return
        const time = sessionTime(newest)
        if (time < openedAt) return
        try {
          uiWorkspace.openSession(newest.sessionId)
          openedAt = time
        } catch (error) {
          warn(logger, 'dsh-workspace-bump: 打开新会话失败:', error)
        }
      }

      async function drain() {
        while (!disposed) {
          const batch = takeResolved()
          if (batch.length > 0) {
            await act(batch)
            continue
          }
          if (!dirty) return
          dirty = false
        }
      }

      /** 订阅两个快照并做首轮同步；返回卸载函数。 */
      function start() {
        disposed = false
        baseline = false
        openedAt = -Infinity
        seen.clear()
        pending.clear()
        freshAt.clear()
        const offSessions = sessions.list.subscribe(sync)
        const offWorkspaces = workspaces.list.subscribe(sync)
        sync()
        return () => {
          disposed = true
          offSessions()
          offWorkspaces()
        }
      }

      /** 测试用：等当前这一串排队的移动/打开动作跑完。 */
      async function whenIdle() {
        let last
        do {
          last = pump
          await last
        } while (last !== pump || running)
      }

      return { start, whenIdle }
    }

    return {
      inject: ['sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        const sessions = ctx.get('sessions')
        const workspaces = ctx.get('workspaces')
        const uiWorkspace = ctx.get('uiWorkspace')
        const bumper = createBumper({ sessions, workspaces, uiWorkspace, logger: console })
        ctx.effect(() => bumper.start(), 'dsh-workspace-bump: watch new sessions')
      },
      /** 纯逻辑导出面：供单测直接驱动，不依赖浏览器。 */
      _internals: { createBumper, shouldTrack, compareBatchItems },
    }
  },
})
