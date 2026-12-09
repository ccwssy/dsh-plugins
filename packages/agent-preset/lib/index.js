/**
 * dsh-agent-preset-qingyu — the preset's host half.
 *
 * At activation this row DECLARES the bundled `qingyu` agent preset to the
 * harness agent-preset registry (`ctx.agentPresets.register`), reading the
 * composition from this package's own `presets/qingyu/` directory and resolving
 * the preset-local module rows to absolute file URLs. Declare = enabled: the
 * registry mounts the preset's rows eagerly and hands back a disposer this
 * plugin owns, so disabling the row (or unloading the fiber) unmounts them.
 * NOTHING is written into the harness home, and no profile patch has to carry
 * the composition by hand.
 *
 * This is the "self-registering" shape a preset package needs. The alternative
 * — a profile patch listing the composition inline — forces every installer to
 * copy rows they do not own into a file that also holds their model routes and
 * their other plugins, and it cannot be upgraded.
 *
 * FAILURE POLICY: the agent-preset registry is deliberately NOT a hard
 * `inject`. A deployment may compose no preset registry at all, and waiting on
 * it would then pend this row forever — which, under the host's boot gate,
 * fails the whole boot rather than one plugin. The row starts, declares when
 * the registry is there, and recovers through `ctx.inject(['agentPresets'])`
 * when it arrives later.
 *
 * NOTHING ABOUT THIS PACKAGE IS DEPLOYMENT-SPECIFIC: no home directory, no user
 * name, no absolute path, no model route, no port. The preset directory is
 * located relative to this module, and the session workspace comes from the
 * session at assembly time.
 */

import { execSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CompositionError, parseComposition, parsePresetMetadata } from './yaml.mjs'

export { CompositionError }

/** Stable cordis plugin name, used by loader diagnostics. */
export const name = 'qingyu'

/** The preset id this package declares. Also the directory name. */
export const PRESET_ID = 'qingyu'

/** The wire presentations this package can ship. */
export const PRESENTATION_OPTIONS = ['ptc', 'native']

/**
 * Default wire presentation.
 *
 * `native` since 0.5.0, and the choice is a measurement, not a taste: on this
 * deployment's own web profile the two presentations measured 16,890 (`ptc`)
 * against 17,302 (`native`) static characters for the same task — a 2.3%
 * difference once PTC's generated SDK text is counted. PTC's premise (one
 * schema instead of dozens) stops paying for itself at this roster size; what
 * remains is a real cost — every tool call needs a `run_code` program around it,
 * which is an extra model round-trip and extra output tokens on the hot path.
 *
 * `ptc` still wins when the roster fans out (MCP servers: dozens of definitions
 * the platform would otherwise put on the wire), so it stays selectable.
 */
export const DEFAULT_PRESENTATION = 'native'

/**
 * Rows the `presentation` setting controls, by their preset row id.
 *
 * BOTH executors are named, and exactly one is live at a time. The composition
 * declares `native` and disables `ptc`; this table flips them for `ptc`. Naming
 * only one row was the earlier shape and it had a hole: disabling the PTC row
 * did NOT mount the native one, so `presentation: native` on a deployment whose
 * host layer carries no executor would have shipped a session with no transport
 * at all. A presentation therefore owns a pair, not a row.
 */
const PRESENTATION_ROWS = { native: 'tool-executor-native', ptc: 'tool-executor-ptc' }

/** Rows the `pagedToolPatterns` / `maxActiveNamespaces` settings control. */
const PAGING_ROW_ID = 'paging'

/**
 * Group row that owns the LSP triple (`dsh-lsp` + `dsh-lsp-stdio` +
 * `dsh-tool-lsp`) inside one `isolate.lsp` realm.
 *
 * The realm is not decoration: `dsh-lsp` provides the `lsp` service, and a
 * service row left at the top level of a preset publishes into the ROOT store,
 * which makes the registry reject the whole mount with
 * `Preset services require isolate realms: lsp`. The session then fails to
 * start — not "LSP is unavailable". Rows are addressed by id, and the group is
 * addressed here so `lsp` / `lspServers` can disable or reconfigure the realm
 * without the composition having to be edited.
 */
const LSP_ROW_ID = 'lsp-stack'

/** Child row inside {@link LSP_ROW_ID} that carries the `servers` map. */
const LSP_PROVIDER_ROW_ID = 'lsp-stdio'

/**
 * Largest timer delay Node schedules as configured; `dsh-lsp-stdio` rejects a
 * larger value at apply time, which would fail the preset mount.
 */
const MAX_TIMER_DELAY_MS = 2147483647

/** Server fields the provider validates with `assertTimer`. */
const LSP_TIMER_FIELDS = ['shutdownTimeoutMs', 'killGraceMs']

/** Server fields the provider validates with `assertPositiveInteger`. */
const LSP_SIZE_FIELDS = ['maxMessageBytes', 'maxStderrBytes', 'maxDocumentBytes']

/**
 * Row that injects this preset's OWN instruction file (the `qingyu/AGENTS.md`
 * split described in that row's comments). Distinct from `agent-instructions`,
 * which owns the deployment-wide chains the loader reads for every preset.
 */
const PRESET_INSTRUCTIONS_ROW_ID = 'preset-instructions'

/**
 * Row that loads the workspace instruction chain (AGENTS.md and friends).
 * Declared by the preset because the Web bundle disables the host row: a
 * session's instruction loading follows the preset it selects.
 */
const INSTRUCTIONS_ROW_ID = 'agent-instructions'

/** Package the instruction row mounts; also how the Host's own row is recognized. */
const INSTRUCTIONS_PLUGIN = '@deepseek-ai/dsh-agent-instructions'

/**
 * Whether one loader entry name mounts the instruction loader.
 *
 * Compares against the package specifier, tolerating a subpath export and a
 * trailing version or query, so `@deepseek-ai/dsh-agent-instructions` and
 * `@deepseek-ai/dsh-agent-instructions/x` match while a different package that
 * merely starts with the same characters does not.
 * @param name - the entry's plugin specifier.
 * @returns true when the entry mounts this package.
 */
function isInstructionsPlugin(name) {
  if (typeof name !== 'string' || name === INSTRUCTIONS_PLUGIN) return name === INSTRUCTIONS_PLUGIN
  return name.startsWith(`${INSTRUCTIONS_PLUGIN}/`) || name.startsWith(`${INSTRUCTIONS_PLUGIN}@`)
}

/** Default byte budget for each instruction chain; matches the harness default. */
export const DEFAULT_INSTRUCTIONS_MAX_BYTES = 65536

/**
 * Default instruction file candidates, broad to specific within one directory.
 * The `.local.md` overlays are part of this list rather than the loader's
 * separate local-overlay list, so one config key governs the whole order.
 */
export const DEFAULT_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']

/**
 * Default path of THIS preset's own instruction file, relative to the harness
 * home (`$DSH_HOME` or `~/.dsh`).
 *
 * Why a second file at all: the loader's user-global chain is a fixed path, so
 * anything written there reaches every preset — a deployment persona parked in
 * `$DSH_HOME/AGENTS.md` therefore contaminates standard / ptc / minimal too.
 * The split this default encodes: `$DSH_HOME/AGENTS.md` carries only rules that
 * hold for every preset, and `$DSH_HOME/qingyu/AGENTS.md` carries this mode's
 * persona, attribution, and dispatch protocol.
 */
export const DEFAULT_PRESET_INSTRUCTION_FILE = 'qingyu/AGENTS.md'

/**
 * Absolute path of the bundled preset directory: the composition, the display
 * map, and the preset-local `.mjs` rows this package declares.
 * @returns the preset directory as a filesystem path.
 */
export function bundledPresetDir() {
  return fileURLToPath(new URL('../presets/qingyu/', import.meta.url))
}

/**
 * Rewrite the relative module names of one row list, recursively through the
 * nested entry lists of group rows, into absolute file URLs.
 *
 * A preset directory is read from a package that may be installed anywhere, so
 * `./prompt.mjs` has to become an absolute URL before the registry mounts it —
 * the loader resolves a bare relative name against the profile, not against the
 * preset directory it came from.
 * @param rows - parsed rows.
 * @param baseDir - directory a relative row name resolves against.
 * @returns the rows with relative names absolutized.
 * @throws {CompositionError} on a group row that does not hold a row list.
 */
export function absolutizeRows(rows, baseDir) {
  return rows.map((row, index) => {
    const label = `row ${String(index + 1)}`
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new CompositionError(`${label} is not a plugin row`)
    }
    const out = { ...row }
    const rowName = typeof row.name === 'string' ? row.name : ''
    if (rowName.startsWith('./') || rowName.startsWith('../')) {
      out.name = pathToFileURL(join(baseDir, rowName)).href
    }
    if (row.group === true) {
      if (!Array.isArray(row.config)) {
        throw new CompositionError(`group ${label} must hold a list of plugin rows`)
      }
      out.config = absolutizeRows(row.config, baseDir)
    }
    return out
  })
}

/**
 * Build the registry declaration of one preset directory.
 * @param id - preset identity the roster keys the declaration by.
 * @param dir - absolute preset directory holding `agent.cordis.yml` and `preset.yml`.
 * @returns the definition to submit to `ctx.agentPresets.register`.
 * @throws {CompositionError} when either file is missing, unreadable, or unparsable.
 */
export function readPresetDefinition(id, dir) {
  const read = fileName => {
    try {
      return readFileSync(join(dir, fileName), 'utf8')
    } catch (error) {
      throw new CompositionError(`${fileName} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    id,
    ...parsePresetMetadata(read('preset.yml')),
    plugins: absolutizeRows(parseComposition(read('agent.cordis.yml')), dir),
  }
}

function booleanOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${name}: ${field} must be a boolean`)
  return value
}

function stringOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${name}: ${field} must be a non-empty string`)
  return value
}

function stringListOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || entry.trim() === '')) {
    throw new TypeError(`${name}: ${field} must be an array of non-empty strings`)
  }
  return value
}

function positiveIntegerOption(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name}: ${field} must be an integer >= 1`)
  return value
}

/**
 * Validate a deployment-supplied `servers` map for `dsh-lsp-stdio`.
 *
 * The shape is the provider's own, and every field is checked here rather than
 * left to the provider: `command` and `extensionToLanguage` are resolved at LOAD
 * time, and one bad entry makes the provider register NO server at all. The
 * provider also rejects its timer and byte-budget fields at apply time
 * (`assertTimer` / `assertPositiveInteger` in dsh-lsp-stdio), and a throw there
 * fails the preset MOUNT — a session that cannot start, not a feature that is
 * merely absent. Both classes are therefore rejected here, where the settings
 * surface can report them.
 *
 * A deep copy is returned because the value is written into preset rows that
 * outlive this call; aliasing let a caller mutate live rows afterwards.
 * @param value - the raw `lspServers` config value.
 * @returns the normalized map, or undefined when unset.
 */
function lspServersOption(value, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name}: ${field} must be a map of server definitions keyed by server id`)
  }
  const entries = Object.entries(value)
  if (entries.length === 0) throw new TypeError(`${name}: ${field} must declare at least one server`)
  const copy = {}
  for (const [serverId, definition] of entries) {
    const at = `${field}.${serverId}`
    if (typeof definition !== 'object' || definition === null || Array.isArray(definition)) {
      throw new TypeError(`${name}: ${at} must be a server definition object`)
    }
    if (typeof definition.command !== 'string' || definition.command.trim() === '') {
      throw new TypeError(`${name}: ${at}.command must be a non-empty string`)
    }
    if (definition.args !== undefined) {
      if (!Array.isArray(definition.args) || definition.args.some(argument => typeof argument !== 'string')) {
        throw new TypeError(`${name}: ${at}.args must be an array of strings`)
      }
    }
    const map = definition.extensionToLanguage
    if (typeof map !== 'object' || map === null || Array.isArray(map) || Object.keys(map).length === 0) {
      throw new TypeError(`${name}: ${at}.extensionToLanguage must be a non-empty map of dotted extension to language id`)
    }
    for (const [extension, language] of Object.entries(map)) {
      if (typeof extension !== 'string' || !extension.startsWith('.')) {
        throw new TypeError(`${name}: ${at}.extensionToLanguage keys must start with a dot, got ${JSON.stringify(extension)}`)
      }
      if (typeof language !== 'string' || language.trim() === '') {
        throw new TypeError(`${name}: ${at}.extensionToLanguage.${extension} must be a non-empty language id`)
      }
    }
    for (const timerField of LSP_TIMER_FIELDS) {
      const timer = definition[timerField]
      if (timer === undefined) continue
      if (!Number.isInteger(timer) || timer < 1 || timer > MAX_TIMER_DELAY_MS) {
        throw new TypeError(`${name}: ${at}.${timerField} must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
      }
    }
    for (const sizeField of LSP_SIZE_FIELDS) {
      const size = definition[sizeField]
      if (size === undefined) continue
      if (!Number.isInteger(size) || size < 1) {
        throw new TypeError(`${name}: ${at}.${sizeField} must be a positive integer`)
      }
    }
    if (definition.env !== undefined) {
      const env = definition.env
      if (typeof env !== 'object' || env === null || Array.isArray(env)) {
        throw new TypeError(`${name}: ${at}.env must be a map of variable name to string`)
      }
      for (const [key, entry] of Object.entries(env)) {
        if (typeof entry !== 'string') {
          throw new TypeError(`${name}: ${at}.env.${key} must be a string`)
        }
      }
    }
    copy[serverId] = {
      ...definition,
      ...(definition.args === undefined ? {} : { args: [...definition.args] }),
      ...(definition.env === undefined ? {} : { env: { ...definition.env } }),
      extensionToLanguage: { ...map },
    }
  }
  return copy
}

/** Placeholder a packaged server definition uses for the machine's npm global root. */
const NPM_ROOT_PLACEHOLDER = '${npmRoot}'

/** Budget for the one `npm root -g` call this process ever makes. */
const NPM_ROOT_TIMEOUT_MS = 20_000

/** Cached npm global root: the string, or `null` once an answer failed. */
let npmRootMemo

/**
 * Resolve the npm global root at most once per process.
 *
 * The packaged server list has to spawn on every deployment, so it cannot carry
 * an absolute path — yet `node` needs one to find a globally installed server's
 * entry module. Asking npm at run time keeps the package deployment-free, the
 * same way `scripts/lsp-probe.mjs` resolves tsserver.
 * @returns the absolute global root, or undefined when npm cannot answer.
 */
function npmGlobalRoot() {
  if (npmRootMemo !== undefined) return npmRootMemo === null ? undefined : npmRootMemo
  let answer = null
  try {
    // Shell-quoted on purpose: win32 resolves `npm` to an npm.cmd shim, which
    // `spawn` refuses with EINVAL, and the command is a constant — no caller
    // input reaches it.
    const output = execSync('npm root -g', {
      encoding: 'utf8',
      timeout: NPM_ROOT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (output !== '') answer = output
  } catch {
    // npm absent or timed out: callers drop the servers that need the root
    // rather than failing the whole declaration.
  }
  npmRootMemo = answer
  return answer === null ? undefined : answer
}

/** Whether a path is a file this process may execute. */
function isExecutable(candidate) {
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a command the way `subprocess-local` does: an absolute path as-is,
 * otherwise PATH × PATHEXT on win32.
 * @param command - the configured command.
 * @returns the resolved absolute path, or undefined when nothing matches.
 */
function resolveOnPath(command) {
  if (isAbsolute(command)) return isExecutable(command) ? command : undefined
  const path = process.env.PATH ?? ''
  const extensions =
    process.platform === 'win32' && extname(command) === ''
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')
      : ['']
  for (const directory of path.split(delimiter)) {
    if (directory === '') continue
    for (const extension of extensions) {
      const candidate = join(directory, command + extension)
      if (isExecutable(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Turn the configured server table into the one this deployment can actually
 * run, dropping entries whose command or entry module is missing.
 *
 * WHY DROP INSTEAD OF THROW: `dsh-lsp-stdio` resolves every command at load and
 * publishes NO server when one fails, and the throw lands on the preset mount.
 * A language nobody installed is a missing feature, not a broken deployment —
 * the same reasoning that keeps this row out of a hard `inject`.
 * @param servers - the validated `lspServers` map.
 * @param options - injection seam for the one npm lookup and for tests.
 * @returns the surviving server map, with placeholders substituted.
 */
export function resolveLspServers(servers, options = {}) {
  const canExecute = options.canExecute ?? (command => resolveOnPath(command) !== undefined)
  const fileExists = options.fileExists ?? (candidate => existsSync(candidate))
  const warn = options.warn ?? (() => {})
  let npmRoot = options.npmRoot
  let npmRootRead = options.npmRoot !== undefined

  const substitute = text => {
    if (typeof text !== 'string' || !text.includes(NPM_ROOT_PLACEHOLDER)) return text
    if (!npmRootRead) {
      npmRoot = npmGlobalRoot()
      npmRootRead = true
    }
    if (npmRoot === undefined || npmRoot === null) return undefined
    return text.split(NPM_ROOT_PLACEHOLDER).join(npmRoot)
  }

  const kept = {}
  for (const [id, definition] of Object.entries(servers)) {
    const command = substitute(definition.command)
    if (command === undefined) {
      warn(`lsp server "${id}" needs ${NPM_ROOT_PLACEHOLDER} and \`npm root -g\` did not answer; dropped`)
      continue
    }
    const args = definition.args === undefined ? undefined : definition.args.map(substitute)
    if (args !== undefined && args.some(argument => argument === undefined)) {
      warn(`lsp server "${id}" has an argument that needs ${NPM_ROOT_PLACEHOLDER} and \`npm root -g\` did not answer; dropped`)
      continue
    }
    if (!canExecute(command)) {
      warn(`lsp server "${id}" is not runnable on this deployment (${JSON.stringify(command)}); dropped`)
      continue
    }
    const entry = args?.[0]
    if (entry !== undefined && isAbsolute(entry) && !fileExists(entry)) {
      warn(`lsp server "${id}" entry module is missing (${JSON.stringify(entry)}); dropped`)
      continue
    }
    kept[id] = args === undefined ? { ...definition, command } : { ...definition, command, args }
  }
  return kept
}

/**
 * Read one activation field. The Host validates a profile config and hands
 * volatile fields over as references, so a read goes through `get()`.
 */
function readField(field, fallback) {
  if (field === undefined || field === null) return fallback
  const value = typeof field.get === 'function' ? field.get() : field
  return value === undefined ? fallback : value
}

/**
 * Resolve the effective settings of one activation.
 * @param config - the config the Host passed to the activation.
 * @returns every field resolved against the documented defaults.
 */
export function resolveConfig(config) {
  const presentation = readField(config?.presentation, DEFAULT_PRESENTATION)
  if (!PRESENTATION_OPTIONS.includes(presentation)) {
    throw new TypeError(`${name}: presentation must be one of ${JSON.stringify(PRESENTATION_OPTIONS)}`)
  }
  return {
    enabled: booleanOption(readField(config?.enabled, undefined), 'enabled', true),
    presentation,
    personaPrefix: stringOption(readField(config?.personaPrefix, undefined), 'personaPrefix', undefined),
    pagedToolPatterns: stringListOption(readField(config?.pagedToolPatterns, undefined), 'pagedToolPatterns', undefined),
    foldedToolPatterns: stringListOption(readField(config?.foldedToolPatterns, undefined), 'foldedToolPatterns', undefined),
    neverFoldToolPatterns: stringListOption(readField(config?.neverFoldToolPatterns, undefined), 'neverFoldToolPatterns', undefined),
    maxActiveNamespaces: positiveIntegerOption(readField(config?.maxActiveNamespaces, undefined), 'maxActiveNamespaces', undefined),
    instructions: booleanOption(readField(config?.instructions, undefined), 'instructions', true),
    instructionsMaxBytes: positiveIntegerOption(readField(config?.instructionsMaxBytes, undefined), 'instructionsMaxBytes', DEFAULT_INSTRUCTIONS_MAX_BYTES),
    instructionFileCandidates: stringListOption(readField(config?.instructionFileCandidates, undefined), 'instructionFileCandidates', DEFAULT_INSTRUCTION_FILE_CANDIDATES),
    presetInstructions: booleanOption(readField(config?.presetInstructions, undefined), 'presetInstructions', true),
    presetInstructionFile: stringOption(readField(config?.presetInstructionFile, undefined), 'presetInstructionFile', DEFAULT_PRESET_INSTRUCTION_FILE),
    presetInstructionsMaxBytes: positiveIntegerOption(readField(config?.presetInstructionsMaxBytes, undefined), 'presetInstructionsMaxBytes', DEFAULT_INSTRUCTIONS_MAX_BYTES),
    lsp: booleanOption(readField(config?.lsp, undefined), 'lsp', true),
    lspServers: lspServersOption(readField(config?.lspServers, undefined), 'lspServers'),
  }
}

/**
 * Whether the Host composition ALREADY mounts the instruction loader and would
 * therefore deliver the same instruction chain to the same session.
 *
 * The two profiles this package ships on differ exactly here: the Web bundle
 * disables the Host row so each session's preset selects its own instruction
 * loading, while a one-shot CLI profile leaves it enabled. Declaring the row
 * unconditionally is correct on the first and delivers every instruction file
 * twice on the second (measured: two identical 7,891-byte baselines in one
 * request), so the decision is made from the live tree instead of guessed.
 *
 * The whole entry list is present as soon as the loader has parsed the profile —
 * `disabled` reads the entry's options, not its running fiber — so this
 * inspection is safe inside a row's own activation, where awaiting the loader
 * would deadlock on the row being activated.
 * @param ctx - host plugin context.
 * @returns true only when an enabled Host row mounts the same plugin.
 */
export function hostComposesInstructions(ctx) {
  let loader
  try {
    loader = typeof ctx?.get === 'function' ? ctx.get('loader') : ctx?.loader
  } catch {
    return false
  }
  if (loader === undefined || typeof loader.entries !== 'function') return false
  try {
    for (const entry of loader.entries()) {
      if (!isInstructionsPlugin(entry?.options?.name)) continue
      if (!entry.disabled) return true
    }
  } catch {
    // An unreadable tree means the deployment cannot be inspected; declaring the
    // row is the safe side, since a missing loader delivers nothing at all.
    return false
  }
  return false
}

/**
 * Apply the packaged config to the parsed rows.
 *
 * Rows are addressed by their `id`, and only a row the composition actually
 * carries is touched: the overlay narrows what the composition declared, it
 * never invents a mount the preset did not have. An unset option writes no key
 * at all, so the row keeps the value the composition declares.
 *
 * One option REMOVES a row instead of rewriting it: `lsp: false` drops the
 * `lsp-stack` group, because a group's `disabled` flag is ignored by the loader.
 * @param rows - the parsed composition rows.
 * @param values - this activation's effective settings.
 * @param options - facts about the deployment this declaration lands in.
 * @param options.hostComposesInstructions - true when the Host row also loads instructions.
 * @returns a new row list with the overlay applied.
 */
export function applyPresetOverrides(rows, values, options = {}) {
  // Turning the LSP realm off REMOVES its row: the loader's `disabled` getter
  // answers `false` for every group row (`if (this.options.group) return false`),
  // so flagging a group is a silent no-op — the rows mount and language servers
  // spawn anyway. `group: false` is not the alternative: the children stay in the
  // tree with no fiber, the mount audit reports them as never started, and the
  // whole preset fails. Filtering is the only shape that leaves neither the
  // realm nor a `lsp` tool that can never answer.
  const visibleRows = values.lsp === false ? rows.filter(row => row.id !== LSP_ROW_ID) : rows
  return visibleRows.map(row => {
    // Exactly one executor is live. The composition declares the pair with
    // `native` enabled; this turns the other one on for a `ptc` deployment.
    // Written as "disable every executor that is not the selection" rather than
    // "disable the PTC row for native", because the earlier one-sided form left
    // `native` unmounted and a session with no transport.
    if (row.id === PRESENTATION_ROWS.native || row.id === PRESENTATION_ROWS.ptc) {
      return row.id === PRESENTATION_ROWS[values.presentation] ? { ...row, disabled: false } : { ...row, disabled: true }
    }
    if (row.id === 'persona' && values.personaPrefix !== undefined) {
      return { ...row, config: { ...row.config, prefix: values.personaPrefix } }
    }
    if (row.id === INSTRUCTIONS_ROW_ID) {
      if (!values.instructions) {
        // Undeclared is the only honest way to turn loading off: the row's own
        // schema requires a budget, and a zero budget would still mount a
        // loader that watches for files it will never render.
        return { ...row, disabled: true }
      }
      if (options.hostComposesInstructions === true) {
        // The Host row already delivers this chain to the session. Two instances
        // compose byte-identical baselines, and the payload identity check that
        // would collapse them lives inside one instance, not across two.
        return { ...row, disabled: true }
      }
      return {
        ...row,
        config: {
          ...row.config,
          maxBytes: values.instructionsMaxBytes,
          instructionFileCandidates: [...values.instructionFileCandidates],
          // The one candidate list carries the `.local.md` overlays, so the
          // loader's separate overlay list stays empty rather than probing the
          // same files twice and deduplicating them on content.
          localInstructionFileCandidates: [],
        },
      }
    }
    if (row.id === PAGING_ROW_ID) {
      const config = { ...row.config }
      // Copied, not aliased — same rule the instructions row below follows and
      // that `test/instructions.test.mjs` pins for `instructionFileCandidates`.
      // Aliasing let a caller push onto its own config array after this call and
      // silently change the rows already registered with the preset registry.
      if (values.pagedToolPatterns !== undefined) config.pagedToolPatterns = [...values.pagedToolPatterns]
      if (values.maxActiveNamespaces !== undefined) config.maxActiveNamespaces = values.maxActiveNamespaces
      // The two fold keys were documented in the README from 0.4.3 and never
      // read here, so a deployment that set them measured as configured while
      // the composition's own values stayed in force — the exact class of
      // silent no-op this package's tests exist to catch.
      if (values.foldedToolPatterns !== undefined) config.foldedToolPatterns = [...values.foldedToolPatterns]
      // The never-fold list can only WIDEN: `paging.mjs` unions it with
      // DEFAULT_NEVER_FOLD_TOOL_PATTERNS, so an empty array disables nothing.
      if (values.neverFoldToolPatterns !== undefined) config.neverFoldToolPatterns = [...values.neverFoldToolPatterns]
      if (values.pagedToolPatterns !== undefined && values.pagedToolPatterns.length === 0) {
        // An empty pattern list means paging is off: mounting the row would
        // register an activation tool for a page nothing withholds.
        return { ...row, disabled: true, config }
      }
      return { ...row, config }
    }
    if (row.id === PRESET_INSTRUCTIONS_ROW_ID) {
      if (!values.presetInstructions) {
        // Same reasoning as the loader row: an undeclared row is the honest
        // "off". A zero budget would still mount a reader.
        return { ...row, disabled: true }
      }
      return {
        ...row,
        config: {
          ...row.config,
          file: values.presetInstructionFile,
          maxBytes: values.presetInstructionsMaxBytes,
        },
      }
    }
    if (row.id === LSP_ROW_ID) {
      // A deployment's list REPLACES the packaged one — the same contract
      // `pagedToolPatterns` follows. The packaged `go` entry is a floor that
      // spawns everywhere; merging machine-specific entries into it would make
      // "what does this deployment actually run" unreadable from either side.
      //
      // ⚠️ The packaged list ALSO carries `${npmRoot}` placeholders, and this is
      // the branch that most deployments take (no `lspServers` override). It
      // must therefore resolve them itself: `apply()` only calls
      // `resolveLspServers` when an override exists, so returning the packaged
      // servers untouched would hand `dsh-lsp-stdio` a literal `${npmRoot}/...`
      // argument. That class of failure is silent by construction — the provider
      // resolves `command` (`node`) fine, never inspects `args[0]`, and the
      // ENOENT only appears on the first `.py`/`.ts` query. Resolving here also
      // keeps the drop-on-missing-entry semantics for a machine that installed
      // no pyright, which is the whole point of the filter.
      const children = Array.isArray(row.config) ? row.config : []
      const packaged = children.find(child => child.id === LSP_PROVIDER_ROW_ID)
      if (values.lspServers === undefined) {
        if (packaged === undefined) return row
        const servers = resolveLspServers(packaged.config?.servers ?? {}, options)
        return {
          ...row,
          config: children.map(child => {
            if (child.id !== LSP_PROVIDER_ROW_ID) return child
            return { ...child, config: { ...child.config, servers } }
          }),
        }
      }
      const servers = structuredClone(values.lspServers)
      return {
        ...row,
        config: children.map(child => {
          if (child.id !== LSP_PROVIDER_ROW_ID) return child
          return { ...child, config: { ...child.config, servers } }
        }),
      }
    }
    return row
  })
}

/**
 * Mount the plugin: declare the bundled preset, re-declare on every committed
 * settings write, and recover the declaration if the registry arrives late.
 * @param ctx - host plugin context.
 * @param config - the activation's raw config.
 */
export function apply(ctx, config) {
  /** The live registry, or undefined on a deployment that composes none. */
  const registryOf = () => {
    try {
      return ctx.get('agentPresets')
    } catch {
      return undefined
    }
  }

  /** Disposer of the live declaration; this plugin owns it. */
  let release
  /** Declaration generation: a re-arm supersedes the one it replaced. */
  let generation = 0
  /** Set once the owning fiber unloads: a late re-arm must not declare again. */
  let closed = false
  /** Serializes declaration work so a settings write cannot interleave. */
  let queue = Promise.resolve()
  /**
   * True when the last attempt found no registry. It is the ONLY state the
   * late-registry recovery acts on, so a registry present at activation is
   * never needlessly re-declared.
   */
  let registryMissing = false

  const warn = message => {
    try {
      ctx.logger?.warn?.(`dsh-agent-preset-${PRESET_ID}: ${message}`)
    } catch {
      // Unavailable logger.
    }
  }

  /** Release the live declaration, waiting for the registry to unmount its rows. */
  const undeclare = async () => {
    const dispose = release
    release = undefined
    if (dispose === undefined) return
    try {
      await dispose()
    } catch (error) {
      warn(`releasing the preset declaration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Declare the preset with the settings committed right now. Queued behind any
   * in-flight activation and skipped when a newer re-arm superseded it, so a
   * burst of settings writes settles on the last one.
   */
  const declare = () => {
    const target = ++generation
    queue = queue.then(async () => {
      if (closed || target !== generation) return
      await undeclare()
      const values = resolveConfig(config)
      // Warn sink available to the override pass: the packaged server list goes
      // through the same filter as an override, so a machine missing pyright
      // must log the drop once, not silently lose a language.
      const lspWarn = message => warn(message)
      if (values.lspServers !== undefined) {
        // A server whose command or entry module is missing must not reach the
        // provider: it resolves every command at load and publishes NOTHING on
        // the first failure, which would take the preset mount down with it.
        const usable = resolveLspServers(values.lspServers, { warn })
        if (Object.keys(usable).length === 0) {
          warn('no configured LSP server resolves on this deployment; the lsp realm is not mounted')
          values.lsp = false
        }
        values.lspServers = usable
      }
      if (!values.enabled) {
        registryMissing = false
        return
      }
      const registry = registryOf()
      if (registry === undefined) {
        registryMissing = true
        warn('the agent-preset registry is unavailable; the preset is not declared')
        return
      }
      try {
        const definition = readPresetDefinition(PRESET_ID, bundledPresetDir())
        const hostComposes = hostComposesInstructions(ctx)
        release = await registry.register({
          ...definition,
          plugins: applyPresetOverrides(definition.plugins, values, { hostComposesInstructions: hostComposes, warn: lspWarn }),
        })
        registryMissing = false
        ctx.logger?.info?.(`dsh-agent-preset-${PRESET_ID}: preset "${PRESET_ID}" declared`)
      } catch (error) {
        warn(`declaring the preset failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      }
    }).catch(error => {
      warn(`preset declaration failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * Apply the committed settings: re-declare the preset. This is the edge a
   * settings surface writes through, since a volatile reference is updated in
   * place rather than remounting this row.
   */
  const rearm = () => {
    declare()
  }

  ctx.on('loader/volatile-update', () => {
    rearm()
  })

  /**
   * Recover the declaration when the registry appears after this row. The
   * registry's own publication is decided by its dependency chain, so this
   * row's single activation can land before the service exists. Without this
   * edge the one attempt was simply lost until an unrelated settings write
   * happened to re-arm.
   */
  ctx.inject(['agentPresets'], () => {
    if (registryMissing) rearm()
  })

  ctx.effect(() => {
    rearm()
    return async () => {
      closed = true
      generation += 1
      await queue
      await undeclare()
    }
  }, `dsh-agent-preset-${PRESET_ID}: preset declaration`)
}

/**
 * Plugin config schema.
 *
 * Declared as a standalone Standard Schema rather than through a validation
 * library: cordis resolves a plugin's `Config` by calling its
 * `["~standard"].validate`, so a plain object implementing that interface is
 * exactly as valid as a schemastery schema and costs this package no runtime
 * dependency. A preset package that pulled a validator in would defeat its own
 * portability goal — the profile would have to resolve it, and a `file:`
 * install resolves only what the profile happens to hoist.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-agent-preset-qingyu',
    /**
     * Validate and normalize one activation's config.
     * @param value - the raw config the Host passed.
     * @returns the resolved config, or the issues that reject it.
     */
    validate(value) {
      try {
        return { value: resolveConfig(value ?? {}) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}
