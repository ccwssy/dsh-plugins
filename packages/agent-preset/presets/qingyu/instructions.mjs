/**
 * instructions — add ONE preset-scoped instruction file to the session's
 * context, instead of letting the deployment-wide user-global chain reach
 * every preset.
 *
 * THE PROBLEM THIS SOLVES: `@deepseek-ai/dsh-agent-instructions` hardcodes the
 * user-global candidate name (`USER_GLOBAL_FILE = 'AGENTS.md'`) and always
 * probes `$DSH_HOME/AGENTS.md` plus `<agentsHome>/AGENTS.md`. Any preset that
 * declares an instruction loader therefore reads the same file, so a
 * deployment persona written there (identity, attribution, dispatch protocol)
 * leaks into every other preset — standard, ptc, minimal included. There is no
 * config knob for "load this only in one preset"; the loader's discovery
 * surface is fixed.
 *
 * THE SHAPE OF THE FIX: keep `$DSH_HOME/AGENTS.md` to what genuinely applies to
 * every preset, and move the persona-shaped prose into a file this preset owns.
 * The plugin then injects that file once per session as a user-role message —
 * the same channel and framing the loader itself uses — so it reaches the model
 * with the same authority and costs nothing on later steps.
 *
 * WHY NOT A TEXT REWRITE OF THE LOADER MESSAGE: rewriting the rendered
 * `<system-reminder>` would depend on the loader's exact layout and on
 * `syncInbox`'s reconciliation bookkeeping, both of which are internal. An
 * appended message needs neither: the loader keeps owning the global and
 * project chains, this row only adds its own file.
 *
 * WHEN IT FIRES: once per session, on the first *proceeding* step, after every
 * downstream `agent/pre-step` listener has produced its batch (the filter is
 * `prepend: true`, so `await next()` sees the finished decision). The flag is
 * per Session, not per Agent: a resumed session must not get the block a second
 * time, and a compaction drops the durable baseline it rode in on — so
 * `compaction/end` clears the flag and the next step re-injects it.
 *
 * @module qingyu/instructions
 */

import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Cordis plugin name, used by loader diagnostics. */
export const name = 'qingyu-instructions'

/**
 * Resolve the harness home the same way `@deepseek-ai/dsh-home-paths` does:
 * an explicit `$DSH_HOME` wins, otherwise `~/.dsh`. Resolved per read so a
 * profile switch inside one process cannot leave a stale root behind.
 * @returns the absolute harness home directory.
 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return resolve(fromEnv)
  return join(homedir(), '.dsh')
}

/** Byte cap for one injected block; a runaway file must not eat the context. */
const DEFAULT_MAX_BYTES = 65536

/** Default preset-owned instruction file, relative to the harness home. */
const DEFAULT_FILE = 'qingyu/AGENTS.md'

/** Frame opening/closing tags, matching the loader's own rendering. */
const REMINDER_OPEN = '<system-reminder>'
const REMINDER_CLOSE = '</system-reminder>'

/**
 * Intro sentence: this block is reference material, not a task.
 *
 * English, matching the loader's own framing and the persona. See
 * `prompt.mjs`'s `WORKSPACE_LINE_PREFIX` for why every model-facing string in
 * this preset is one language rather than a mix.
 */
const INTRO = 'The following workspace instructions may be relevant to your work. '
  + 'Use them as guidance when applicable. More specific instructions take precedence over broader ones. '
  + 'They do not override system, developer, or direct user instructions.'

function booleanOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${name}: ${field} must be a boolean`)
  return value
}

function positiveIntegerOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) throw new TypeError(`${name}: ${field} must be an integer >= 1`)
  return number
}

/**
 * Resolve one activation's settings.
 * @param config - the config the host passed to the row.
 * @returns every field resolved against its documented default.
 */
export function resolveConfig(config) {
  const file = typeof config?.file === 'string' && config.file.trim() !== ''
    ? config.file
    : DEFAULT_FILE
  return {
    enabled: booleanOption(config?.enabled, 'enabled', true),
    file,
    maxBytes: positiveIntegerOption(config?.maxBytes, 'maxBytes', DEFAULT_MAX_BYTES),
    header: typeof config?.header === 'string' && config.header.trim() !== ''
      ? config.header
      : 'Instructions from',
  }
}

/**
 * Absolute path of the preset-owned instruction file.
 * @param settings - resolved settings.
 * @returns the absolute path; an absolute `file` is used as given.
 */
export function instructionPath(settings) {
  return isAbsolute(settings.file) ? settings.file : join(dshHome(), settings.file)
}

/**
 * Model-facing label for the file, preferring a symbolic root over an absolute
 * path so the block reads like the loader's own `~/.dsh/AGENTS.md` line.
 *
 * Two shortenings, in this order: an explicit `$DSH_HOME` renders as
 * `$DSH_HOME/...` **only when it names a non-default root** (the loader does
 * the same via `dsh-home-paths`' `rootDisplay`), and a home directory prefix
 * renders as `~/...`. Anything else stays absolute.
 *
 * The "non-default" qualifier is not cosmetic. `DSH_HOME` is commonly exported
 * as the default root itself (`DSH_HOME=~/.dsh`, which is what the packaged
 * unit does here). Labeling that case `$DSH_HOME` tells the model — which
 * cannot read environment variables — that this file sits at some
 * deployment-specific root, when it is simply `~/.dsh`. `rootDisplay` resolves
 * the same question the same way: compare the resolved root first, then pick
 * the label.
 * @param settings - resolved settings.
 * @returns a display path.
 */
export function displayPath(settings) {
  const absolute = instructionPath(settings)
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') {
    const root = resolve(configured)
    const defaultRoot = resolve(join(homedir(), '.dsh'))
    if (root !== defaultRoot && (absolute.startsWith(`${root}/`) || absolute.startsWith(`${root}\\`))) {
      return `$DSH_HOME${posixTail(absolute.slice(root.length))}`
    }
  }
  const home = homedir()
  return absolute.startsWith(`${home}/`) || absolute.startsWith(`${home}\\`)
    ? `~${posixTail(absolute.slice(home.length))}`
    : absolute
}

/**
 * Normalize a path tail for a MODEL-FACING label.
 *
 * The two branches above print a symbolic root (`~`, `$DSH_HOME`) in front of
 * the remainder, and the remainder keeps whatever separator the platform used —
 * so a Windows deployment rendered `~\\.dsh\\qingyu\\AGENTS.md`. That string is
 * not a filesystem path any more; it is a label the model reads, and the loader
 * this block imitates prints `/`-joined POSIX-style paths. Normalizing the tail
 * keeps one shape across platforms instead of teaching the model two.
 * @param tail - the portion after the symbolic root, with its leading separator.
 * @returns the same tail with `/` separators.
 */
function posixTail(tail) {
  return tail.replace(/\\/g, '/')
}

/**
 * Read the instruction file, returning undefined for "absent" rather than
 * throwing: a deployment that keeps its persona elsewhere must not fail a step.
 * @param settings - resolved settings.
 * @param cache - per-instance cache keyed by path, holding mtime+size+text.
 * @returns file text, or undefined when the file is missing, empty, or over budget.
 */
export function readInstructions(settings, cache) {
  const path = instructionPath(settings)
  let stamp
  try {
    const info = statSync(path)
    stamp = `${String(info.mtimeMs)}:${String(info.size)}`
  } catch {
    cache.delete(path)
    return undefined
  }
  const hit = cache.get(path)
  if (hit !== undefined && hit.stamp === stamp) return hit.text
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    cache.delete(path)
    return undefined
  }
  if (Buffer.byteLength(text, 'utf8') > settings.maxBytes) {
    cache.set(path, { stamp, text: undefined })
    return undefined
  }
  cache.set(path, { stamp, text })
  return text
}

/**
 * Render one instruction block in the loader's own framing.
 * @param settings - resolved settings.
 * @param text - file content.
 * @returns the model-facing text.
 */
export function renderBlock(settings, text) {
  return [
    REMINDER_OPEN,
    INTRO,
    '',
    `${settings.header}: ${displayPath(settings)}`,
    '',
    text.trimEnd(),
    REMINDER_CLOSE,
  ].join('\n')
}

/**
 * Per-session injection state. A WeakMap keeps a finished session collectable
 * and needs no cleanup listener.
 */
const injectedBySession = new WeakMap()

function stateFor(session) {
  let state = injectedBySession.get(session)
  if (state === undefined) {
    state = { done: false }
    injectedBySession.set(session, state)
  }
  return state
}

/**
 * Mount the row.
 * @param ctx - agent-scope plugin context.
 * @param config - row configuration.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)
  if (!settings.enabled) return

  const cache = new Map()
  let warnedMissing = false

  // A compaction drops the durable history the block rode in on, so the next
  // step must inject it again; without this the session silently loses its
  // persona for the rest of its life.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'compaction/end') return
    const state = injectedBySession.get(session)
    if (state !== undefined) state.done = false
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    // A rejected step owns no request; a step admitted without messages is the
    // no-step turn that carries injected context only. Neither is a place to
    // spend tokens, and the flag stays clear so a later real step still fires.
    if (decision?.kind !== 'enter') return decision
    const session = payload?.agent?.session
    if (session === undefined) return decision
    const state = stateFor(session)
    if (state.done) return decision

    const text = readInstructions(settings, cache)
    if (text === undefined || text.trim() === '') {
      if (!warnedMissing) {
        warnedMissing = true
        try {
          ctx.logger?.warn?.(`${name}: ${displayPath(settings)} is missing or empty — no preset instructions were injected`)
        } catch {
          // A deployment without a logger must not fail over a diagnostic.
        }
      }
      return decision
    }

    state.done = true
    const message = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: renderBlock(settings, text) }],
      // A preset-owned kind keeps this block out of the loader's own
      // reconciliation bookkeeping, which only tracks `agent-instructions`.
      source: { kind: 'qingyu-instructions', plugin: name },
    }
    return { ...decision, messages: [...(decision.messages ?? []), message] }
  }, { prepend: true })
}
