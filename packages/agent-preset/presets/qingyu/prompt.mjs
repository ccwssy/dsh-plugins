/**
 * prompt — keep this preset's system prompt on the persona row's text, plus the
 * session's workspace directory.
 *
 * The harness assembles a system prompt from many contributing sections: the
 * harness identity, the deployment persona, the web-surface blurb, file
 * reference guidance, structured-output rules, tool guidance, the transport's
 * generated SDK, and so on. Most of that is either irrelevant to a preset that
 * already declares its own tools or is redundancy the model pays for on every
 * single request.
 *
 * The filter here is deliberately an ALLOWLIST, not a denylist: a section
 * reaches the model only when it is named below. A new harness section
 * therefore arrives excluded, which is the safe direction — a preset that grew
 * silently would defeat the point of having one.
 *
 * KEPT:
 * - the persona section (`deployment:persona-prefix`), which is the whole
 *   point: this preset's identity and working discipline;
 * - plan mode's `plan:policy` while `keepPlanPolicy` is on, because that
 *   section is the ONLY thing enforcing plan mode — no tool restriction backs
 *   it, and the exit tool stays registered in every mode. This is also why the
 *   persona row does NOT use `complete: true`: complete mode restores the
 *   prefix as the sole section and would delete plan mode's only rule;
 * - the transport's own `tools:ptc-only` and `tools:sdk` sections, but only
 *   when the assembled wire actually carries `run_code`. They are the generated
 *   tool signatures the model needs to call anything under the `ptc`
 *   presentation; under a native wire they would describe a transport the
 *   request does not carry.
 *
 * WORKSPACE LINE: a bare persona says nothing about where the session operates,
 * so the session's workspace directory is appended at assembly time. It comes
 * from the session header, so it stays correct after a workspace switch, and a
 * session with no readable directory keeps the bare persona rather than failing.
 *
 * The append is plain text, not a template: a persona section is prompt text an
 * assembler emits, not section text the renderer interpolates, so a literal
 * `{{name}}` inside the persona reaches the model as written instead of throwing
 * on an unknown variable.
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'qingyu-prompt'

/** Prompt assembly must exist before the section filter can register. */
export const inject = ['systemPrompt']

/**
 * Section names carrying the preset persona. `deployment:persona-prefix` is
 * what `@deepseek-ai/dsh-persona` registers; the others are older spellings
 * that cost nothing to accept.
 */
export const PERSONA_SECTION_NAMES = ['deployment:persona-prefix', 'deployment:persona', 'persona']

/** Plan-mode policy section, owned by `@deepseek-ai/dsh-plan-mode`. */
export const PLAN_POLICY_SECTION_NAME = 'plan:policy'

/**
 * Programmatic tool calling sections owned by the PTC executor. Keeping them
 * exactly when the wire carries the transport is what gives a model-written
 * `run_code` program its complete generated SDK types and argument docs.
 *
 * With `presentation: native` (the default since 0.5.0) the wire carries no
 * `run_code`, so this branch selects nothing — which is the intended reading,
 * not dead code to delete: switching a deployment back to `ptc` must not also
 * require editing the prompt filter, and a section list that silently gained
 * SDK text on a native wire would describe a transport the request does not
 * carry.
 */
export const PTC_SECTION_NAMES = ['tools:ptc-only', 'tools:sdk']

/**
 * Section owned by `@deepseek-ai/dsh-tool-lsp`: the English usage guidance for
 * the `lsp` tool (definitions, references, implementations, hover).
 *
 * It MUST be on this allowlist. The filter is a whitelist, so a section the
 * preset does not name is dropped — CHANGELOG v1.0.0 promised the tool "brings
 * its own guidance paragraph", and until v1.0.1 that paragraph never reached the
 * model: the tool was usable but undocumented beyond its short description.
 * Naming it is inert when `lsp: false` removes the realm, because a section that
 * was never registered is never filtered in.
 */
export const LSP_SECTION_NAME = 'tool:lsp'

/**
 * Section owned by `@deepseek-ai/dsh-timeline` (host scope): the planning
 * guidance that tells the model when to update the task tree (meaningful
 * checkpoints, save progress before delegating, `timeline_pull` before a final
 * answer).
 *
 * It MUST be on this allowlist for the same reason `tool:lsp` is: the filter is
 * a whitelist, so a web session carrying the timeline tools never saw the
 * paragraph that says when to use them — the tool descriptions alone leave
 * "meaningful checkpoints" open, and the progress bar stalls. Timeline's other
 * two contributions (`timeline:state`, `timeline:maintenance`) arrive as
 * runtime CONTEXTS, which this filter never touches; only this one is a section.
 * Naming it is inert on a profile without the timeline plugin.
 */
export const TIMELINE_SECTION_NAME = 'timeline:planning'

/**
 * Section owned by `@deepseek-ai/dsh-tool-terminal`: the English usage guidance
 * for the six `terminal_*` tools. The name is `tool:pty`, NOT `tool:terminal` —
 * it is what the package registers its section under
 * (`dsh-tool-terminal/src/index.ts`, `name: 'tool:pty'`).
 *
 * It MUST be on this allowlist for the same reason `tool:lsp` is: the filter is
 * a whitelist, so a missing name ships the tools with their guidance paragraph
 * silently dropped. Naming it is inert when the preset does not mount that row,
 * because a section that was never registered is never filtered in.
 */
export const PTY_SECTION_NAME = 'tool:pty'

/**
 * Prepended to the rendered workspace directory line.
 *
 * English, like every other string that reaches the model. A mixed-language
 * prompt costs MORE than a single-language one: each Chinese character is
 * roughly one token against roughly four characters per token for English, so a
 * Chinese sentence appended to an English persona buys nothing and pays the
 * density difference. The directory itself is a filesystem path, not prose.
 */
const WORKSPACE_LINE_PREFIX = '\n\nYour working directory is '

function booleanOption(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new TypeError(`${name}: ${field} must be a boolean`)
  return value
}

/**
 * Append the workspace line to the persona section, if there is one and the
 * session reports a directory. Idempotent: a persona that already carries the
 * line is left alone, and the section array keeps its identity when there is
 * nothing to append.
 * @param sections - the assembled prompt sections.
 * @param agent - the agent whose session supplies the directory.
 * @param enabled - whether the line is wanted at all.
 * @returns the sections, with the persona text extended.
 */
export function withWorkspaceLine(sections, agent, enabled) {
  if (!enabled) return sections
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return sections
  const line = `${WORKSPACE_LINE_PREFIX}${cwd}.`
  const persona = sections.find(section =>
    PERSONA_SECTION_NAMES.includes(section?.name) && typeof section?.text === 'string')
  if (persona === undefined || persona.text.includes(line)) return sections
  return sections.map(section => section === persona ? { ...section, text: `${section.text}${line}` } : section)
}

/**
 * Narrow one assembled prompt to the keep-list.
 * @param assembled - the assembly produced by the harness.
 * @param agent - the agent the assembly is for.
 * @param options - resolved filter options.
 * @returns the narrowed sections, or undefined when nothing matched.
 */
export function narrowSections(assembled, agent, options) {
  if (!Array.isArray(assembled.sections)) return undefined
  // An unreadable wire keeps the transport sections, matching the harness's own
  // behaviour of dropping an empty section at render time.
  const wire = Array.isArray(assembled.tools) ? assembled.tools : undefined
  const carriesRunCode = wire === undefined ? true : wire.some(tool => tool?.name === 'run_code')
  const keep = new Set([
    ...PERSONA_SECTION_NAMES,
    ...(options.keepPlanPolicy ? [PLAN_POLICY_SECTION_NAME] : []),
    ...(carriesRunCode ? PTC_SECTION_NAMES : []),
    LSP_SECTION_NAME,
    TIMELINE_SECTION_NAME,
    PTY_SECTION_NAME,
  ])
  const sections = assembled.sections.filter(section => keep.has(section?.name))
  if (sections.length === 0) return undefined
  return withWorkspaceLine(sections, agent, options.includeWorkspaceLine)
}

/** Diagnostics tag for messages raised at runtime. */
const PLUGIN = 'qingyu-prompt'

/** Register the prompt filter. */
export function apply(ctx, config) {
  const options = {
    keepPlanPolicy: booleanOption(config?.keepPlanPolicy, 'keepPlanPolicy', true),
    includeWorkspaceLine: booleanOption(config?.includeWorkspaceLine, 'includeWorkspaceLine', true),
  }

  let warned = false
  const warnOnce = message => {
    if (warned) return
    warned = true
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // A deployment without a logger must not fail over a diagnostic.
    }
  }

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const assembled = await next()
    const sections = narrowSections(assembled, context?.agent, options)
    if (sections === undefined) {
      // Sending an empty prompt would be worse than sending the assembled one:
      // the persona row is missing, which means this composition is not what
      // the preset declared. Keep the harness's prompt and say so once.
      warnOnce(`${PLUGIN}: the assembled prompt carried no persona section — keeping the full prompt instead of sending an empty one`)
      return assembled
    }
    return { ...assembled, sections }
  }, { prepend: true })
}