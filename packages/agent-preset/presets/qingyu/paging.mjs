/**
 * paging — keep high-fan-out tool families off a session's surface until it
 * actually needs them.
 *
 * The idea is one line long: a tool whose name matches a configured prefix
 * pattern is PAGED, everything else is RESIDENT. Paged tools are withheld from
 * the agent scope through the tool registry's own restriction, so they vanish
 * from the wire AND from the generated SDK a `run_code` program dispatches
 * against — one restriction pages both presentations, which is why this works
 * under either.
 *
 * WHY THE REGISTRY AND NOT THE WIRE: since 0.2.2 the `system-prompt/assemble`
 * waterfall receives a presentation that carries no tool array; the harness
 * collects tool providers before the waterfall and merges the authoritative
 * list back after it. A listener therefore cannot filter what the request
 * carries. The registry is the surface every tool declaration is projected
 * from, so restricting it is the one place paging is real.
 *
 * WHY THE TIMING IS OUTSIDE THE WATERFALL: `assemble()` renders every section's
 * text BEFORE it runs the waterfall, so a restriction installed inside the
 * waterfall could only take effect one assembly later — a request whose catalog
 * says a namespace is paged while that same request's SDK section still lists
 * it. The sync runs at scope creation and after each tool call instead.
 *
 * STATE LIVES IN THE SESSION LOG, not in process memory: the active set is
 * replayed from the durable event stream on every sync, so a resume, a reload,
 * or a compaction rebuilds exactly the same page with no state to lose. A
 * failed activation (an errored tool result) never takes effect.
 *
 * The shipped pattern is `mcp__*`, so a deployment with no MCP server
 * configured pages nothing at all: this row is inert until the session has such
 * a family to withhold.
 */

/** The activation tool this preset registers. */
export const TOOL_ACTIVATE_NAME = 'tool_activate'

/**
 * The tool registry must exist before this row can register the activation
 * tool or restrict a scope. Declared explicitly: cordis refuses a plugin that
 * reads `ctx.tools` without asking for it.
 */
export const inject = ['tools']

/** Default paging pattern: every MCP-bridged tool (`mcp__<server>__<fn>`). */
export const DEFAULT_PAGED_TOOL_PATTERNS = ['mcp__*']

/** Default LRU cap on simultaneously active paged namespaces. */
export const DEFAULT_MAX_ACTIVE_NAMESPACES = 3

/**
 * Validate the pagedToolPatterns config: an array of prefix globs, each a
 * non-empty literal prefix ending in exactly one trailing `*`.
 */
export function validatePagedToolPatterns(plugin, value, fallback = DEFAULT_PAGED_TOOL_PATTERNS) {
  if (value === undefined) return fallback
  if (!Array.isArray(value)) throw new TypeError(`${plugin}: pagedToolPatterns must be an array of prefix patterns`)
  return value.map(entry => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError(`${plugin}: pagedToolPatterns entries must be non-empty strings`)
    }
    if (!entry.endsWith('*') || entry.slice(0, -1).includes('*')) {
      throw new TypeError(`${plugin}: pagedToolPatterns entries must be prefix patterns ending in one trailing "*"`)
    }
    return entry
  })
}

/** Validate a positive-integer config value, or fall back when absent. */
export function integerAtLeast(plugin, value, field, minimum, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum) {
    throw new TypeError(`${plugin}: ${field} must be an integer >= ${minimum}`)
  }
  return value
}

/**
 * The namespace one tool name belongs to under one pattern, or undefined when
 * the pattern does not match. The prefix strips the pattern's literal head and
 * the namespace is the first `__`-delimited segment of the remainder
 * (`mcp__codegraph__explore` under `mcp__*` is `codegraph`).
 */
export function patternNamespace(toolName, pattern) {
  if (typeof toolName !== 'string' || typeof pattern !== 'string' || !pattern.endsWith('*')) return undefined
  const prefix = pattern.slice(0, -1)
  if (!toolName.startsWith(prefix)) return undefined
  const rest = toolName.slice(prefix.length)
  if (rest === '') return undefined
  return rest.split('__')[0] || undefined
}

/** The namespace one tool name belongs to under any pattern, or undefined. */
export function namespaceOf(toolName, patterns) {
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    const namespace = patternNamespace(toolName, pattern)
    if (namespace !== undefined) return namespace
  }
  return undefined
}

/**
 * Partition a tool list into resident entries and paged-but-inactive
 * namespaces. A paged tool whose namespace is active stays resident. The
 * inactive map is keyed in sorted order so one surface renders byte-identical
 * text across assemblies.
 */
export function partitionTools(tools, patterns, activeNamespaces) {
  const resident = []
  const inactive = new Map()
  const active = activeNamespaces instanceof Set ? activeNamespaces : new Set(activeNamespaces ?? [])
  for (const tool of Array.isArray(tools) ? tools : []) {
    const namespace = namespaceOf(tool?.name, patterns)
    if (namespace === undefined || active.has(namespace)) {
      resident.push(tool)
      continue
    }
    let group = inactive.get(namespace)
    if (group === undefined) {
      group = []
      inactive.set(namespace, group)
    }
    group.push(tool)
  }
  return { resident, inactive: new Map([...inactive.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) }
}

/** Whether one tool/result event reports a failure. */
export function resultIsError(data) {
  if (data?.error !== undefined && data?.error !== null) return true
  if (data?.message?.isError === true) return true
  const blocks = Array.isArray(data?.message?.content) ? data.message.content : []
  return blocks.some(block => block?.isError === true)
}

/** Parse one event's arguments, tolerating the JSON-string form. */
function callArguments(data) {
  let args = data?.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return undefined
    }
  }
  return args !== null && typeof args === 'object' ? args : undefined
}

/**
 * Replay the durable session event stream into the active namespace set.
 *
 * A `tool_activate` call whose result did not error activates its namespace (or
 * refreshes its recency), and any later successful call into a paged tool
 * refreshes the namespace it belongs to. Activating past the capacity evicts
 * the least recently used namespace.
 *
 * Both event shapes feed the same recency list: under `ptc` the model reaches
 * `tool_activate` from inside a program, which the harness records as a
 * `tool/ptc-dispatch` rather than a top-level `tool/call`. Reading only
 * `tool/call` would find no activation at all, and the page would never lift.
 *
 * @returns the active namespaces, oldest first.
 */
export function replayActivations(events, capacity = DEFAULT_MAX_ACTIVE_NAMESPACES, patterns = DEFAULT_PAGED_TOOL_PATTERNS) {
  const list = Array.isArray(events) ? events : []
  const errored = new Set()
  for (const event of list) {
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.source?.callId ?? event.data?.callId
    if (callId !== undefined && resultIsError(event.data)) errored.add(String(callId))
  }

  const active = []
  const touch = namespace => {
    const index = active.indexOf(namespace)
    if (index >= 0) active.splice(index, 1)
    active.push(namespace)
    while (active.length > capacity) active.shift()
  }
  for (const event of list) {
    if (event?.type === 'tool/ptc-dispatch') {
      const dispatch = event.data
      if (dispatch?.name !== TOOL_ACTIVATE_NAME || dispatch?.isError === true) continue
      const namespace = callArguments(dispatch)?.namespace
      if (typeof namespace === 'string' && namespace !== '') touch(namespace)
      continue
    }
    if (event?.type !== 'tool/call') continue
    const data = event.data
    if (data?.callId !== undefined && errored.has(String(data.callId))) continue
    if (data?.name === TOOL_ACTIVATE_NAME) {
      const namespace = callArguments(data)?.namespace
      if (typeof namespace === 'string' && namespace !== '') touch(namespace)
      continue
    }
    const namespace = namespaceOf(data?.name, patterns)
    if (namespace !== undefined && active.includes(namespace)) touch(namespace)
  }
  return { active }
}

/** The tool names a full surface must withhold for a given active set. */
export function withheldToolNames(tools, patterns, activeNamespaces, reserved = ['run_code']) {
  const blocked = new Set(reserved)
  const names = []
  for (const group of partitionTools(tools, patterns, activeNamespaces).inactive.values()) {
    for (const tool of group) {
      if (typeof tool?.name !== 'string' || tool.name === '') continue
      if (blocked.has(tool.name)) continue
      names.push(tool.name)
    }
  }
  return names.sort()
}

/**
 * Session events, tolerating both accessor shapes a Session may expose.
 */
function sessionEvents(session) {
  if (Array.isArray(session?.events)) return session.events
  if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  return []
}

/**
 * Publish the paged namespaces of each agent scope, so the activation tool can
 * offer what the live restriction has already hidden. Keyed weakly by agent and
 * by session, so a departed scope leaves nothing behind.
 */
const surfaceByAgent = new WeakMap()
const surfaceBySession = new WeakMap()

function publishSurface(agent, surface) {
  if (agent === undefined || agent === null) return
  const session = agent.session
  if (surface === undefined) {
    surfaceByAgent.delete(agent)
    if (session !== undefined && session !== null) surfaceBySession.delete(session)
    return
  }
  surfaceByAgent.set(agent, surface)
  if (session !== undefined && session !== null) surfaceBySession.set(session, surface)
}

/** The paged namespaces one agent scope carries, or undefined. */
export function pagedNamespacesFor(agent) {
  if (agent === undefined || agent === null) return undefined
  const byAgent = surfaceByAgent.get(agent)
  if (byAgent !== undefined) return byAgent
  const session = agent?.session
  if (session === undefined || session === null) return undefined
  return surfaceBySession.get(session)
}

/** Diagnostics tag for messages raised at runtime. */
const PLUGIN = 'qingyu-paging'

/** Register the per-session paging restriction and the `tool_activate` tool. */
export function apply(ctx, config) {
  const pagedToolPatterns = validatePagedToolPatterns(PLUGIN, config?.pagedToolPatterns)
  const maxActiveNamespaces = integerAtLeast(PLUGIN, config?.maxActiveNamespaces, 'maxActiveNamespaces', 1, DEFAULT_MAX_ACTIVE_NAMESPACES)

  /** One entry per agent scope: the live restriction and what it withholds. */
  const agentPaging = new WeakMap()

  let warned = false
  const warnOnce = message => {
    if (warned) return
    warned = true
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // Unavailable logger.
    }
  }

  /** Read a scope's visible tool names with no restriction of ours installed. */
  const readableNames = agent => {
    const tools = agent?.ctx?.tools
    if (tools === undefined || typeof tools.schemas !== 'function') return undefined
    try {
      const schemas = tools.schemas(agent)
      if (!Array.isArray(schemas)) return undefined
      return schemas.filter(schema => typeof schema?.name === 'string').map(schema => ({ name: schema.name }))
    } catch {
      return undefined
    }
  }

  /** Lift one agent scope's live restriction, if it has one. */
  const clearScope = agent => {
    const state = agentPaging.get(agent)
    if (state === undefined) return
    agentPaging.delete(agent)
    try {
      state.dispose()
    } catch (error) {
      warnOnce(`${PLUGIN}: lifting an earlier tool restriction failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Recompute one scope's page from the durable log and make the registry match
   * it. Returns nothing: the published surface is the only state, and the
   * restriction is the only enforcement.
   */
  const syncScope = agent => {
    clearScope(agent)
    publishSurface(agent, undefined)

    const tools = agent?.ctx?.tools
    if (tools === undefined || typeof tools.restrict !== 'function') {
      warnOnce(`${PLUGIN}: this agent scope has no restricting tool registry — paged namespaces stay reachable`)
      return
    }
    const surface = readableNames(agent)
    if (surface === undefined || surface.length === 0) return

    // Publish before deciding: with every namespace already active nothing is
    // withheld, and the activation tool must still know the namespace exists so
    // it can answer "already active" rather than "unknown".
    publishSurface(agent, partitionTools(surface, pagedToolPatterns, []).inactive)
    const active = replayActivations(sessionEvents(agent?.session), maxActiveNamespaces, pagedToolPatterns).active
    const withheld = withheldToolNames(surface, pagedToolPatterns, active)
    if (withheld.length === 0) return

    try {
      const dispose = tools.restrict({ deny: withheld })
      if (typeof dispose !== 'function') {
        warnOnce(`${PLUGIN}: the tool registry did not confirm the paging restriction — paged namespaces stay reachable`)
        return
      }
      agentPaging.set(agent, { dispose })
    } catch (error) {
      // A refused filter must not cost the session its tools.
      warnOnce(`${PLUGIN}: paging could not restrict this scope: ${error instanceof Error ? error.message : String(error)} — paged namespaces stay reachable`)
    }
  }

  // Sync at scope creation and after every call that can move the active set.
  // Deliberately outside the assembly waterfall: see the module docblock.
  ctx.on('agent/created', ({ agent }) => {
    if (agent !== undefined) syncScope(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    clearScope(agent)
    publishSurface(agent, undefined)
  })
  ctx.on('tools/result', (exec, result) => {
    if (result?.isError === true) return
    const agent = exec?.agent
    if (agent !== undefined) syncScope(agent)
  })

  // ── the activation tool ───────────────────────────────────────────────────

  ctx.tools.register({
    name: TOOL_ACTIVATE_NAME,
    description: [
      "Load one paged tool namespace back into this session's reach — onto the wire, and the generated SDK along with it.",
      `At most ${maxActiveNamespaces} namespaces stay active at once: activating past the cap evicts the least recently used one.`,
      'The target must be a paged, currently inactive namespace exactly as the session catalog names it.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        namespace: {
          type: 'string',
          description: 'The paged namespace to activate, exactly as the catalog names it (for example "codegraph" for mcp__codegraph__* tools).',
        },
      },
      required: ['namespace'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    // The handler only reads the session's event stream and returns a report.
    // The activation itself is the durable event the runtime appends for this
    // call, so overlapping activations cannot corrupt shared state.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const namespace = args.namespace
      const agent = exec?.agent
      const paged = pagedNamespacesFor(agent)
      if (paged === undefined || !paged.has(namespace)) {
        const available = paged === undefined ? [] : [...paged.keys()].sort()
        throw new Error(`unknown paged namespace "${namespace}" — paged namespaces in this session: ${available.map(entry => `"${entry}"`).join(', ') || '(none)'}`)
      }
      // Replay EXCLUDING this very call: the harness appends the tool/call event
      // before executing, so counting it would report the target as active.
      const selfCallId = exec?.callId
      const events = sessionEvents(agent?.session).filter(event => !(
        event?.type === 'tool/call'
        && selfCallId !== undefined
        && event.data?.name === TOOL_ACTIVATE_NAME
        && String(event.data?.callId) === String(selfCallId)
      ))
      const active = replayActivations(events, maxActiveNamespaces, pagedToolPatterns).active
      if (active.includes(namespace)) {
        throw new Error(`namespace "${namespace}" is already active; its tools are on the wire`)
      }
      const tools = paged.get(namespace).map(tool => tool?.name).filter(entry => typeof entry === 'string').sort()
      const next = [...active, namespace]
      const evicted = next.length > maxActiveNamespaces ? next.shift() : undefined
      const lines = [
        `Activated namespace "${namespace}" (${String(tools.length)} tool${tools.length === 1 ? '' : 's'}): ${tools.join(', ')}.`,
        'Its tools are on the wire from the next request; call them by name.',
      ]
      if (evicted !== undefined) {
        lines.push(`Least recently used namespace "${evicted}" was paged out (capacity ${String(maxActiveNamespaces)}); tool_activate can reload it.`)
      }
      return { text: lines.join(' ') }
    },
  })
}