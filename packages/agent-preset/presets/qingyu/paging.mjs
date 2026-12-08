/**
 * paging — keep high-fan-out tool families off a session's surface until it
 * actually needs them.
 *
 * The idea is one line long: a tool whose name matches a configured pattern is
 * PAGED, everything else is RESIDENT. Paged tools are withheld from the agent
 * scope through the tool registry's own restriction, so they vanish from the
 * wire AND from the generated SDK a `run_code` program dispatches against — one
 * restriction pages both presentations, which is why this works under either.
 *
 * WHY THIS IS COST CONTROL, NOT JUST NOISE CONTROL: a tool definition is paid on
 * EVERY request of every session, while the tool itself is called rarely if at
 * all. Measured on this deployment's own session archive, the 18-tool qingyu
 * surface costs 5,487 tokens of definition to serve 1,800-odd calls, and the
 * decomposition is anything but even: `subagent` alone is 701 tokens for zero
 * calls while `read` is 146 tokens for 79. Paging is how that ratio gets acted
 * on — see `presets/qingyu/agent.cordis.yml`'s `paging` row for the shipped
 * roster and `docs/` for the measurement it was derived from.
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

/**
 * Default cost fold: the tool families this PRESET decides to page.
 *
 * RE-MEASURED FOR THE CODING LOOP IN 0.5.0, which dropped the whole `agents`
 * namespace. The membership rule used to be ">= 90 tokens of definition AND
 * fewer than 10% of sessions call it" — a POPULARITY test that cannot tell a
 * rare tool from a tool on the critical path of the tasks this preset is for.
 * Delegation is the second kind: `subagent` is the entry point to a capability
 * the user asked for by name, and `list_agents` / `send_message` / `wait_agent`
 * are the steps of using it. Folding them saved 592 tokens of definition and
 * added an activation to every delegation, on the one path where latency is
 * already the complaint.
 *
 * The rule is now stated as what it actually is: a tool is folded only when its
 * definition is expensive, its usage is rare, AND it is not on the path of an
 * ordinary edit-build-verify loop. The `subagent` / `subagent_fork` hard
 * exemption below stays — it protects the entry points even if a future
 * re-measurement writes them back in.
 *
 * Why a second config key instead of more entries in `pagedToolPatterns`: that
 * key is a DEPLOYMENT setting. A profile is expected to overwrite it with the
 * plugin families its own install fans out on, and the host half honours that
 * by REPLACING the list (`applyPresetOverrides` in lib/index.js). Fold
 * decisions written there would therefore vanish on exactly the deployments
 * that configure paging most carefully — measured: this machine's web profile
 * passes its own seven families, which would have silently un-folded all
 * eleven tools.
 *
 * The effective page is the union of both keys, so neither a deployment's
 * families nor this preset's fold can erase the other. Set
 * `foldedToolPatterns: []` to ship no fold while keeping deployment paging.
 *
 * The membership rule and the measurement behind it are documented on the
 * `paging` row in `agent.cordis.yml`; this constant only has to agree with it.
 */
export const DEFAULT_FOLDED_TOOL_PATTERNS = [
  'a2a@a2a_call',
  'misc@sidebar_open',
  'misc@create_worktree',
  'misc@read_image',
  'misc@working_directory',
]

/**
 * Tools that are NEVER folded, whatever a pattern list says.
 *
 * WHY THIS IS CODE AND NOT A SHORTER CONFIG LIST: fold membership is a
 * MEASUREMENT, and the measurement is re-run whenever the usage archive moves.
 * `subagent` and `subagent_fork` measured 0% for the only reason a tool measures
 * 0% without being useless — they were not INSTALLED for most of the sample
 * (the preset shipped no `delegation` row until 0.4.2), so there was nothing to
 * call. A later re-run over a fresh archive ranks them back at the top of the
 * cost table and folds the main entry point of a feature the user asked for by
 * name. Leaving that to "we did not write it in this time" is one edit away from
 * being undone, so the exemption lives where the partition happens: a pattern
 * that names one of these is IGNORED, not honoured.
 *
 * 0.5.0 also removed the orchestration family from the shipped fold for the
 * same underlying reason, but that decision is not duplicated here: those four
 * tools are merely rare, not structurally special, and a deployment that wants
 * them folded may still say so. Only the ENTRY POINTS are protected in code.
 *
 * A deployment may ADD names through `neverFoldToolPatterns`, never remove these
 * — the union is taken in `apply()`. Exempting by tool NAME rather than by
 * pattern is deliberate: `agents@subagent` and `agents@subagent_*` are different
 * entries, and only one of them would be caught by pattern matching.
 *
 * @see partitionTools — these stay resident however the patterns match
 * @see describeFold — they are left out of the discovery line, which would
 *   otherwise advertise a tool as folded while it sits on the wire
 */
export const DEFAULT_NEVER_FOLD_TOOL_PATTERNS = ['subagent', 'subagent_fork']

/** Default LRU cap on simultaneously active paged namespaces. */
export const DEFAULT_MAX_ACTIVE_NAMESPACES = 3

/**
 * Separator between an explicit namespace and the pattern it groups.
 *
 * A pattern that only carries a shared PREFIX can page a family, but the tools
 * worth paging on cost are rarely shaped that way: `subagent` and
 * `list_agents` share no prefix at all, and `create_worktree` has no siblings.
 * Without an explicit grouping key each of those would become its own
 * one-tool namespace, so lifting a working set of four would cost four
 * activations. `'agents@subagent'` lets several unrelated tools share one
 * activation, which is the granularity a caller actually wants.
 *
 * `@` is the separator because a dsh tool name is `snake_case` and therefore
 * never contains one, so an entry is unambiguous.
 */
export const NAMESPACE_SEPARATOR = '@'

/**
 * Split one entry into its optional explicit namespace and its pattern.
 * @param entry - one raw pagedToolPatterns entry.
 * @returns the explicit namespace (undefined when absent) and the pattern body.
 */
export function splitPatternEntry(entry) {
  const trimmed = typeof entry === 'string' ? entry.trim() : ''
  const at = trimmed.indexOf(NAMESPACE_SEPARATOR)
  if (at < 0) return { namespace: undefined, pattern: trimmed }
  return { namespace: trimmed.slice(0, at).trim() || undefined, pattern: trimmed.slice(at + 1).trim() }
}

/**
 * Validate the pagedToolPatterns config. An entry is one of:
 * - `prefix*` — every tool whose name starts with `prefix`;
 * - `name` — exactly one tool, by its full name;
 * - `ns@prefix*` / `ns@name` — either shape, filed under the namespace `ns`.
 *
 * The explicit form is what keeps a paged family from exploding into one
 * namespace per tool. Entries are returned as written; `patternNamespace`
 * re-parses them per tool name, so the raw list stays the durable config value.
 */
export function validatePagedToolPatterns(plugin, value, fallback = DEFAULT_PAGED_TOOL_PATTERNS) {
  if (value === undefined) return fallback
  if (!Array.isArray(value)) throw new TypeError(`${plugin}: pagedToolPatterns must be an array of patterns`)
  return value.map(entry => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError(`${plugin}: pagedToolPatterns entries must be non-empty strings`)
    }
    const { namespace, pattern } = splitPatternEntry(entry)
    if (namespace !== undefined && namespace.includes('*')) {
      throw new TypeError(`${plugin}: pagedToolPatterns entry "${entry}" has a wildcard in its namespace`)
    }
    if (pattern === '') {
      throw new TypeError(`${plugin}: pagedToolPatterns entry "${entry}" has no pattern after "${NAMESPACE_SEPARATOR}"`)
    }
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1)
      if (prefix === '') {
        throw new TypeError(`${plugin}: pagedToolPatterns entry "${entry}" has an empty prefix; name a tool or a prefix before "*"`)
      }
      if (prefix.includes('*')) {
        throw new TypeError(`${plugin}: pagedToolPatterns entry "${entry}" must end in exactly one trailing "*"`)
      }
      return entry
    }
    if (pattern.includes('*')) {
      throw new TypeError(`${plugin}: pagedToolPatterns entry "${entry}" must be a prefix pattern ending in "*" or one exact tool name`)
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
 * the pattern does not match.
 *
 * Two pattern shapes, one namespace rule:
 * - `prefix*` matches a name starting with `prefix`; the namespace is the first
 *   `__`-delimited segment of the remainder (`mcp__codegraph__explore` under
 *   `mcp__*` is `codegraph`, `subagent_*` under `subagent_*` is `*`-stripped →
 *   `child`). A name equal to the prefix alone does NOT match: a trailing `*`
 *   means "starts with", and the tool named exactly `subagent` is a different
 *   tool from its `subagent_x` siblings.
 * - `name` (no trailing `*`) matches that one tool exactly.
 *
 * An explicit `ns@...` entry overrides the derived namespace with `ns`, which is
 * the only way unrelated tools can share one activation.
 */
export function patternNamespace(toolName, pattern) {
  if (typeof toolName !== 'string' || typeof pattern !== 'string') return undefined
  const { namespace: explicit, pattern: body } = splitPatternEntry(pattern)
  if (body === '') return undefined
  if (body.endsWith('*')) {
    const prefix = body.slice(0, -1)
    if (!toolName.startsWith(prefix)) return undefined
    const rest = toolName.slice(prefix.length)
    if (rest === '') return undefined
    return explicit ?? (rest.split('__')[0] || undefined)
  }
  if (toolName !== body) return undefined
  return explicit ?? body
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
 * Whether one tool name is exempt from folding under an exemption list.
 *
 * Entries follow the same shapes as a fold entry minus the namespace — an exact
 * tool name, or `prefix*` — and are compared against the TOOL NAME, so
 * `agents@subagent` in a fold list still matches an exemption of `subagent`.
 * The exemption list is the union of this module's constant and whatever the
 * deployment appended, so a profile can widen the protection but never narrow
 * it.
 * @param toolName - the tool name to test.
 * @param neverFold - additional exact names / `prefix*` patterns.
 */
export function isNeverFolded(toolName, neverFold = []) {
  if (typeof toolName !== 'string' || toolName === '') return false
  for (const entry of [...DEFAULT_NEVER_FOLD_TOOL_PATTERNS, ...(Array.isArray(neverFold) ? neverFold : [])]) {
    if (typeof entry !== 'string') continue
    const { pattern } = splitPatternEntry(entry)
    if (pattern === '') continue
    if (pattern.endsWith('*')) {
      if (toolName.startsWith(pattern.slice(0, -1))) return true
      continue
    }
    if (toolName === pattern) return true
  }
  return false
}

/**
 * Partition a tool list into resident entries and paged-but-inactive
 * namespaces. A paged tool whose namespace is active stays resident. The
 * inactive map is keyed in sorted order so one surface renders byte-identical
 * text across assemblies.
 *
 * A NEVER_FOLD tool is resident even when a pattern matches it: the exemption is
 * applied BEFORE the pattern is consulted, so no config value can fold one away.
 */
export function partitionTools(tools, patterns, activeNamespaces, neverFold = []) {
  const resident = []
  const inactive = new Map()
  const active = activeNamespaces instanceof Set ? activeNamespaces : new Set(activeNamespaces ?? [])
  for (const tool of Array.isArray(tools) ? tools : []) {
    const namespace = isNeverFolded(tool?.name, neverFold) ? undefined : namespaceOf(tool?.name, patterns)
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
export function withheldToolNames(tools, patterns, activeNamespaces, reserved = ['run_code'], neverFold = []) {
  const blocked = new Set(reserved)
  const names = []
  for (const group of partitionTools(tools, patterns, activeNamespaces, neverFold).inactive.values()) {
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

/**
 * Combine the deployment's families and this preset's fold into one pattern
 * list.
 *
 * Order matters only for diagnostics — a later entry wins when two patterns
 * claim one tool, and the fold is written after the families so an explicit
 * `agents@...` grouping survives a broad family prefix. Duplicates are dropped
 * so the pattern list stays the durable, comparable config value a profile
 * reads back.
 * @param deployment - the `pagedToolPatterns` value.
 * @param folded - the `foldedToolPatterns` value.
 * @returns the deduplicated union, deployment entries first.
 */
export function mergePatterns(deployment, folded) {
  // An EXPLICIT empty deployment list means "turn paging off entirely" — the
  // documented meaning of `pagedToolPatterns: []`, and the one the host half
  // acts on by disabling this row. Honouring the fold here instead would make
  // the row page tools on a deployment that asked for no paging at all.
  if (Array.isArray(deployment) && deployment.length === 0) return []
  const out = []
  const seen = new Set()
  for (const entry of [...(Array.isArray(deployment) ? deployment : []), ...(Array.isArray(folded) ? folded : [])]) {
    if (typeof entry !== 'string' || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
  }
  return out
}

/**
 * Summarize the fold for the activation tool's own description.
 *
 * WHY THE DESCRIPTION HAS TO CARRY THIS: folding removes a tool from the wire
 * and from the generated SDK, so a model that never learns the namespace exists
 * cannot ask for it — the capability is present but undiscoverable, which is
 * indistinguishable from removed. Naming the namespaces here is the cheap half
 * of that trade: a few dozen tokens, paid once, against the few thousand the
 * fold saves.
 *
 * Only EXACT tool names are enumerated, because only they are knowable from
 * config. A deployment's prefix patterns (`mcp__*`) name families whose members
 * live in the session's registry, not in this list, so they stay out of the
 * summary — the activation tool still reports them when the caller guesses a
 * name, and an unknown-namespace error lists whatever the live partition holds.
 * @param patterns - the effective pattern list.
 * @param neverFold - additional never-fold names, so an exempt tool is not
 *   advertised as folded while it sits on the wire.
 * @returns one `ns (a, b, c)` summary per namespace, sorted, or '' when no
 *   entry names an exact tool.
 */
export function describeFold(patterns, neverFold = []) {
  const groups = new Map()
  for (const entry of Array.isArray(patterns) ? patterns : []) {
    const { namespace: explicit, pattern } = splitPatternEntry(entry)
    // A trailing '*' means a family whose members are discovered at runtime.
    if (pattern === '' || pattern.endsWith('*') || pattern.includes('*')) continue
    if (isNeverFolded(pattern, neverFold)) continue
    const namespace = explicit ?? pattern
    const group = groups.get(namespace)
    if (group === undefined) groups.set(namespace, [pattern])
    else group.push(pattern)
  }
  return [...groups.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([namespace, tools]) => `${namespace} (${tools.sort().join(', ')})`)
    .join('; ')
}

/** Register the per-session paging restriction and the `tool_activate` tool. */
export function apply(ctx, config) {
  // Two keys, one page. `pagedToolPatterns` belongs to the deployment and is
  // routinely replaced by a profile; `foldedToolPatterns` belongs to this
  // preset and no profile key writes it. Keeping them separate is what stops a
  // deployment's own paging config from erasing the fold — see the module
  // docblock and the `paging` row in `agent.cordis.yml`.
  const pagedToolPatterns = validatePagedToolPatterns(
    PLUGIN,
    mergePatterns(
      config?.pagedToolPatterns === undefined ? DEFAULT_PAGED_TOOL_PATTERNS : config.pagedToolPatterns,
      config?.foldedToolPatterns === undefined ? DEFAULT_FOLDED_TOOL_PATTERNS : config.foldedToolPatterns,
    ),
    DEFAULT_PAGED_TOOL_PATTERNS,
  )
  const maxActiveNamespaces = integerAtLeast(PLUGIN, config?.maxActiveNamespaces, 'maxActiveNamespaces', 1, DEFAULT_MAX_ACTIVE_NAMESPACES)

  // The hard exemption: a deployment may WIDEN it through config, and nothing
  // can narrow it. A fold entry naming one of these tools is inert — see
  // DEFAULT_NEVER_FOLD_TOOL_PATTERNS for why the exemption is code, not a
  // carefully kept config list.
  const neverFold = Array.isArray(config?.neverFoldToolPatterns) ? config.neverFoldToolPatterns : []

  // Named in the activation tool's own description so a folded tool stays
  // DISCOVERABLE: withholding a tool without saying where it went would make
  // the fold indistinguishable from deletion.
  const foldDescription = describeFold(pagedToolPatterns, neverFold)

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
    publishSurface(agent, partitionTools(surface, pagedToolPatterns, [], neverFold).inactive)
    const active = replayActivations(sessionEvents(agent?.session), maxActiveNamespaces, pagedToolPatterns).active
    const withheld = withheldToolNames(surface, pagedToolPatterns, active, ['run_code'], neverFold)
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
    // Every string below reaches the model, so it follows the preset's language.
    description: [
      'Load one paged tool namespace back into this session\'s reach — onto the wire, and the generated SDK along with it.',
      `At most ${String(maxActiveNamespaces)} namespaces stay active at once: activating past the cap evicts the least recently used one.`,
      'The target must be a paged, currently inactive namespace exactly as the session catalog names it.',
      ...(foldDescription === ''
        ? []
        : [`Folded namespaces in this session, with the tools each one holds: ${foldDescription}.`]),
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